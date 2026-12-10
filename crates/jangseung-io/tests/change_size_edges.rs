//! 체크포인트 변경 크기 세기(H6d-3a, ADR-321) 가운데 **Node와 일부러 다른 것**과 차등 벡터가 못 덮는 곳을 고정한다.
//! 임시 폴더만 쓴다. 진짜 git은 임시 저장소에만 부른다. 가짜 git(시간 초과 시험)은 임시 폴더의 스크립트다.
#![cfg(unix)]

use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::process::Command;
use std::time::{Duration, Instant};

use jangseung_io::change_size::{change_size_notice, change_size_view, describe_file, measure_change_size, ChangeSize};
use jangseung_io::checkpoint_changes::{change_numstat, change_numstat_within};
use jangseung_io::checkpoint_remote::{Fail, Repo};

fn repo_at(root: &Path, git_bin: &str) -> Repo {
    Repo { root: root.to_str().unwrap().to_owned(), git_bin: git_bin.to_owned(), git_dir: None, start: None, subdir: None, hook: None, author_email: None, author_name: None, has_excluded_files: false }
}

fn run(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .env_clear()
        .env("PATH", std::env::var("PATH").unwrap_or_default())
        .env("HOME", dir)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_AUTHOR_NAME", "t")
        .env("GIT_AUTHOR_EMAIL", "t@example.invalid")
        .env("GIT_COMMITTER_NAME", "t")
        .env("GIT_COMMITTER_EMAIL", "t@example.invalid")
        .output()
        .unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).into_owned()
}

/// 커밋 둘짜리 임시 저장소. 마지막 커밋의 sha를 돌려준다
fn two_commits() -> (tempfile::TempDir, String) {
    let temp = tempfile::Builder::new().prefix("cs-edge-").tempdir().unwrap();
    let root = std::fs::canonicalize(temp.path()).unwrap();
    run(&root, &["init", "-q", "-b", "main"]);
    std::fs::write(root.join("a.txt"), "1\n").unwrap();
    run(&root, &["add", "-A"]);
    run(&root, &["commit", "-q", "-m", "one"]);
    std::fs::write(root.join("a.txt"), "1\n2\n3\n").unwrap();
    run(&root, &["add", "-A"]);
    run(&root, &["commit", "-q", "-m", "two"]);
    let sha = run(&root, &["rev-parse", "HEAD"]).trim().to_owned();
    (temp, sha)
}

#[tokio::test]
async fn 체크포인트_sha가_16진수가_아니면_git을_부르지_않고_오류다() {
    let (temp, sha) = two_commits();
    let root = std::fs::canonicalize(temp.path()).unwrap();
    let mut repo = repo_at(&root, "git");
    // 정상은 읽힌다
    assert_eq!(change_numstat(&mut repo, &sha).await.unwrap().as_deref(), Some("2\t0\ta.txt\0"));
    for bad in ["", "abc", "HEAD", "main", "-h", "--output=pwn", "--help", &format!("{sha}\n"), &format!("{sha}x"), &"a".repeat(65), "012345 67"] {
        match change_numstat(&mut repo, bad).await {
            Err(Fail::Checkpoint(_)) => {}
            other => panic!("{bad:?}는 오류여야 한다: {other:?}"),
        }
    }
    // 끝까지 읽기 전용: 저장소 상태가 그대로다
    assert_eq!(run(&root, &["rev-parse", "HEAD"]).trim(), sha);
    assert_eq!(run(&root, &["status", "--porcelain"]), "");
    assert!(!root.join("pwn").exists());
}

#[tokio::test]
async fn 없는_커밋이면_모름이_아니라_오류다() {
    let (temp, _) = two_commits();
    let root = std::fs::canonicalize(temp.path()).unwrap();
    let mut repo = repo_at(&root, "git");
    assert!(matches!(change_numstat(&mut repo, "0123456789abcdef0123456789abcdef01234567").await, Err(Fail::Checkpoint(_))));
}

#[tokio::test]
async fn 첫_커밋은_앞이_없어_모름이다() {
    let (temp, _) = two_commits();
    let root = std::fs::canonicalize(temp.path()).unwrap();
    let first = run(&root, &["rev-list", "--max-parents=0", "HEAD"]).trim().to_owned();
    let mut repo = repo_at(&root, "git");
    assert_eq!(change_numstat(&mut repo, &first).await.unwrap(), None);
}

#[tokio::test]
async fn diff가_제한_시간을_넘기면_오류로_끝나고_자식이_남지_않는다() {
    let temp = tempfile::Builder::new().prefix("cs-edge-fake-").tempdir().unwrap();
    let root = std::fs::canonicalize(temp.path()).unwrap();
    let marker = root.join("diff-pid");
    let script = root.join("fake-git");
    // rev-list는 부모를 답하고, config는 비어 있고, diff는 잠들어 자기 PID를 적는다(`exec`라 이 PID가 곧 잠든 프로세스다)
    std::fs::write(
        &script,
        format!("#!/bin/sh\ncase \"$*\" in\n  *rev-list*) echo \"aaaa1111 bbbb2222\" ;;\n  *config*) exit 1 ;;\n  *diff*) echo $$ > '{}'; exec sleep 30 ;;\nesac\n", marker.display()),
    )
    .unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
    // 막 쓴 실행 파일이 ETXTBSY로 막히는 짧은 틈을 넘긴다
    for _ in 0..200 {
        match Command::new(&script).arg("rev-list").output() {
            Err(error) if error.raw_os_error() == Some(26) => std::thread::sleep(Duration::from_millis(10)),
            _ => break,
        }
    }
    let mut repo = repo_at(&root, script.to_str().unwrap());
    let started = Instant::now();
    let result = change_numstat_within(&mut repo, "aaaa1111", 300).await;
    let took = started.elapsed();
    match &result {
        Err(Fail::Checkpoint(message)) => assert!(message.contains("시간 초과"), "{message}"),
        other => panic!("시간 초과 오류여야 한다: {other:?}"),
    }
    assert!(took < Duration::from_secs(10), "제한 시간이 지켜지지 않았다: {took:?}");
    // 잠든 자식이 끝났는지 PID로 본다
    let pid: i32 = std::fs::read_to_string(&marker).unwrap().trim().parse().unwrap();
    let mut gone = false;
    for _ in 0..100 {
        // SAFETY: 신호 0은 프로세스가 있는지만 묻는다
        if unsafe { libc::kill(pid, 0) } != 0 {
            gone = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    if !gone {
        // SAFETY: 이 시험이 띄운 잠든 프로세스를 PID로 끝낸다
        unsafe { libc::kill(pid, libc::SIGKILL) };
    }
    assert!(gone, "시간이 지난 git 자식이 남았다(PID {pid})");
}

#[test]
fn 쌍_가운데를_자르면_짝_없는_서로게이트_자리가_대체_문자가_된다() {
    // 'x' + 😀 30개 + 'y' = 62 코드 단위. 끝 60개는 첫 😀의 낮은 절반으로 시작한다(옛 TS는 짝 없는 서로게이트를 남긴다)
    let name = format!("x{}y", "😀".repeat(30));
    let shown = describe_file(&name);
    let mut chars = shown.chars();
    assert_eq!(chars.next(), Some('…'));
    assert_eq!(chars.next(), Some('\u{FFFD}'));
    assert_eq!(chars.as_str(), format!("{}y", "😀".repeat(29)));
}

#[test]
fn 쌍_경계에_맞게_자르면_온전한_글자가_남는다() {
    let name = format!("x{}", "😀".repeat(31));
    assert_eq!(describe_file(&name), format!("…{}", "😀".repeat(30)));
}

#[test]
fn 코드_단위_길이로_세어_60_이하는_그대로이고_61부터_자른다() {
    assert_eq!(describe_file(&"a".repeat(60)), "a".repeat(60));
    assert_eq!(describe_file(&"a".repeat(61)), format!("…{}", "a".repeat(60)));
    // 한글은 한 글자가 한 코드 단위다
    assert_eq!(describe_file(&"가".repeat(60)), "가".repeat(60));
    // 이모지는 두 코드 단위라 30개가 60이다
    assert_eq!(describe_file(&"😀".repeat(30)), "😀".repeat(30));
}

#[test]
fn 읽을_수_없는_출력은_일부만_더하지_않고_모름이다() {
    // 앞의 정상 행이 아무리 커도 뒤 행이 깨졌으면 모름이다
    let big = format!("{}\t0\ta.ts\0", 100_000);
    assert_eq!(measure_change_size(&big), Some(ChangeSize { files: 1, lines: 100_000, top: Some("a.ts".to_owned()) }));
    assert_eq!(measure_change_size(&format!("{big}깨짐\0")), None);
    // 모름은 알림이 없다(0이 아니라 모름)
    assert_eq!(change_size_view(measure_change_size("깨짐").as_ref(), "s"), None);
}

#[test]
fn 알림_글에_내부_문서_번호가_없다() {
    let view = change_size_view(Some(&ChangeSize { files: 30, lines: 10, top: Some("a.ts".to_owned()) }), "s").unwrap();
    let text = change_size_notice(&view);
    assert!(!text.contains("ADR"), "{text}");
    assert!(text.contains("가장 많이 바뀐 파일: a.ts"));
}

#[test]
fn 이름_거르기는_제어_문자를_지우고_공백을_접는다() {
    assert_eq!(describe_file("  a\u{1b}[31m\u{202e}  b\n\tc  "), "a b c");
    assert_eq!(describe_file("\u{1b}[31m\u{200b}"), "");
}
