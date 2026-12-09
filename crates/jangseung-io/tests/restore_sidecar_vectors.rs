//! 되돌리기 합성(`jangseung_io::checkpoint_local::restore_remembered_head_with_sidecar`, H6a-1, ADR-297)의 시험.
//! - 벡터 차등: 진짜 TS(`CheckpointStore.restoreRememberedHead`)가 같은 저장소 상태에서 낸 `{files, patch, backup}`와 그 뒤의 상태(백업 폴더의 파일, 작업 폴더, 브랜치, HEAD)를
//!   Rust의 값과 견준다(`vectors/restore-sidecar-vectors.json`, 생성기 `vectors/gen-restore-sidecar-vectors.ts`). 상태는 벡터의 `steps`를 같은 순서로 돌려 만든다.
//! - Node에 없는 것(백업이 실패하면 되돌리지 않기, 링크 너머가 지워지지 않기, 위험한 저장소 설정)은 이 파일의 시험이 따로 고정한다.
//!
//! 임시 폴더만 쓴다. HOME·git 전역 설정은 임시 폴더로 바꾼다. 원격·docker·실제 CLI·3000번 포트를 쓰지 않는다. 기계에 달린 값(임시 경로·sha·시각)은 견주지 않는다.
#![cfg(unix)]

use std::collections::BTreeMap;
use std::os::unix::fs::{symlink, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, Once};

use base64::Engine;
use jangseung_guard::checkpoint_git::encode_reserved;
use jangseung_io::checkpoint_clone::{init_checkpoint, Author};
use jangseung_io::checkpoint_local::restore_remembered_head_with_sidecar;
use jangseung_io::checkpoint_remote::{Fail, Hook, Remembered, Repo};
use serde_json::{json, Value};

const VECTORS: &str = include_str!("vectors/restore-sidecar-vectors.json");

static WORLD: Once = Once::new();
static WORLD_HOME: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

/// 이 시험 프로세스의 세계를 임시 폴더로 바꾼다: HOME과 git 전역 설정을 임시 폴더로, `GIT_*`는 모두 지운다
fn world_home() -> &'static Path {
    WORLD.call_once(|| {
        let home = tempfile::Builder::new().prefix("rstest-home-").tempdir().expect("임시 HOME").keep();
        std::fs::write(home.join(".gitconfig"), "[user]\n\tname = Fixture User\n\temail = fixture@example.invalid\n[init]\n\tdefaultBranch = main\n").unwrap();
        for (key, _) in std::env::vars() {
            if key.starts_with("GIT_") {
                std::env::remove_var(key);
            }
        }
        std::env::set_var("HOME", &home);
        std::env::set_var("XDG_CONFIG_HOME", home.join(".config"));
        WORLD_HOME.set(home).unwrap();
    });
    WORLD_HOME.get().unwrap()
}

fn git(dir: &Path, args: &[&str]) -> Result<String, String> {
    let out = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .env_clear()
        .env("PATH", std::env::var("PATH").unwrap_or_default())
        .env("HOME", world_home())
        .env("LC_ALL", "C")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_AUTHOR_DATE", "2020-01-01T00:00:00Z")
        .env("GIT_COMMITTER_DATE", "2020-01-01T00:00:00Z")
        .output()
        .map_err(|error| error.to_string())?;
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).into_owned())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).into_owned())
    }
}

/// 훅 세트의 Rust 쪽: `excludedFiles`는 사례가 정한 목록, `backupIdentity`는 차례 번호 id. 받은 `op`를 `seen`에 적는다. 그 밖의 `op`는 답하지 않는다
fn hook_with(files: Option<Vec<String>>, seen: Arc<Mutex<Vec<String>>>) -> Hook {
    let counter = Arc::new(AtomicUsize::new(0));
    Arc::new(move |request: String| {
        let (files, seen, counter) = (files.clone(), seen.clone(), counter.clone());
        Box::pin(async move {
            let parsed: Value = serde_json::from_str(&request).ok()?;
            let op = parsed.get("op").and_then(Value::as_str)?.to_owned();
            seen.lock().unwrap().push(op.clone());
            match op.as_str() {
                "excludedFiles" => Some(json!({ "ok": true, "files": files? }).to_string()),
                "backupIdentity" => {
                    let n = counter.fetch_add(1, Ordering::SeqCst) + 1;
                    Some(json!({ "ok": true, "id": format!("rs-id-{n:04}"), "createdAt": "2026-12-05T00:00:00.000Z" }).to_string())
                }
                _ => None,
            }
        })
    })
}

fn repo_at(root: &Path, excluded: Option<Vec<String>>, hook: Option<Hook>, git_bin: &str) -> Repo {
    let author = Author::default_author();
    Repo {
        root: root.to_str().unwrap().to_owned(),
        git_bin: git_bin.to_owned(),
        git_dir: None,
        start: None,
        subdir: None,
        hook,
        author_email: Some(encode_reserved(&author.email)),
        author_name: Some(encode_reserved(&author.name)),
        has_excluded_files: excluded.is_some(),
    }
}

fn remove_any(path: &Path) {
    match path.symlink_metadata() {
        Ok(meta) if meta.is_dir() => std::fs::remove_dir_all(path).unwrap(),
        Ok(_) => std::fs::remove_file(path).unwrap(),
        Err(_) => {}
    }
}

async fn apply(root: &Path, excluded: &Option<Vec<String>>, marks: &mut BTreeMap<String, String>, step: &Value) {
    let at = |key: &str| root.join(step[key].as_str().unwrap());
    match step["op"].as_str().unwrap() {
        "write" => {
            let path = at("path");
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            remove_any(&path);
            let bytes = match step.get("base64").and_then(Value::as_str) {
                Some(text) => base64::engine::general_purpose::STANDARD.decode(text).unwrap(),
                None => step.get("content").and_then(Value::as_str).unwrap_or("").as_bytes().to_vec(),
            };
            std::fs::write(&path, bytes).unwrap();
            if let Some(mode) = step.get("mode").and_then(Value::as_str) {
                std::fs::set_permissions(&path, std::fs::Permissions::from_mode(u32::from_str_radix(mode, 8).unwrap())).unwrap();
            }
        }
        "link" => {
            let path = at("path");
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            symlink(step["target"].as_str().unwrap(), path).unwrap();
        }
        "rm" => remove_any(&at("path")),
        "chmod" => std::fs::set_permissions(at("path"), std::fs::Permissions::from_mode(u32::from_str_radix(step["mode"].as_str().unwrap(), 8).unwrap())).unwrap(),
        "git" => {
            let args: Vec<&str> = step["args"].as_array().unwrap().iter().map(|a| a.as_str().unwrap()).collect();
            git(root, &args).unwrap_or_else(|error| panic!("git {args:?} 실패: {error}"));
        }
        "init" => {
            let hook = excluded.clone().map(|files| hook_with(Some(files), Arc::default()));
            init_checkpoint("git", root.to_str().unwrap(), None, &Author::default_author(), excluded.is_some(), "세션 시작", hook).await.unwrap();
        }
        "mark" => {
            marks.insert(step["name"].as_str().unwrap().to_owned(), git(root, &["rev-parse", "HEAD"]).unwrap().trim().to_owned());
        }
        other => panic!("모르는 단계 {other}"),
    }
}

/// 폴더 안의 모든 항목(상대 경로 → 내용 base64 | `link:<대상>`, 실행 비트). 생성기의 `walk`와 같은 꼴이다
fn walk(root: &Path, skip: &[&str]) -> Value {
    fn visit(root: &Path, relative: &str, skip: &[&str], out: &mut serde_json::Map<String, Value>) {
        let mut names: Vec<String> = std::fs::read_dir(root.join(relative)).unwrap().map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned()).collect();
        names.sort();
        for name in names {
            let child = if relative.is_empty() { name.clone() } else { format!("{relative}/{name}") };
            if relative.is_empty() && skip.contains(&name.as_str()) {
                continue;
            }
            let full = root.join(&child);
            let meta = std::fs::symlink_metadata(&full).unwrap();
            if meta.file_type().is_symlink() {
                out.insert(child, json!({ "content": format!("link:{}", std::fs::read_link(&full).unwrap().display()), "exec": false }));
            } else if meta.is_dir() {
                visit(root, &child, skip, out);
            } else {
                out.insert(child, json!({ "content": base64::engine::general_purpose::STANDARD.encode(std::fs::read(&full).unwrap()), "exec": meta.permissions().mode() & 0o111 != 0 }));
            }
        }
    }
    let mut out = serde_json::Map::new();
    visit(root, "", skip, &mut out);
    Value::Object(out)
}

fn remembered(branch: &str, checkpoint: &str) -> Remembered {
    Remembered { branch: branch.to_owned(), last_checkpoint: checkpoint.to_owned(), origin_url: None }
}

#[tokio::test]
async fn 벡터_진짜_ts와_같은_파일_패치_백업_뒤_상태를_낸다() {
    world_home();
    let vectors: Value = serde_json::from_str(VECTORS).unwrap();
    let cases = vectors["cases"].as_array().unwrap();
    assert!(cases.len() >= 16, "벡터 사례가 줄었다: {}", cases.len());
    let mut failures: Vec<String> = Vec::new();
    for case in cases {
        let name = case["name"].as_str().unwrap();
        let excluded: Option<Vec<String>> = case["excluded"].as_array().map(|list| list.iter().map(|f| f.as_str().unwrap().to_owned()).collect());
        let dir = tempfile::Builder::new().prefix("rsdiff-").tempdir().unwrap();
        let root = dir.path().join(name);
        std::fs::create_dir_all(&root).unwrap();
        let mut marks = BTreeMap::new();
        for step in case["steps"].as_array().unwrap() {
            apply(&root, &excluded, &mut marks, step).await;
        }
        let mark = case["remember"]["mark"].as_str().unwrap();
        let mut repo = repo_at(&root, excluded.clone(), Some(hook_with(excluded.clone(), Arc::default())), "git");
        let got = restore_remembered_head_with_sidecar(&mut repo, &remembered(case["remember"]["branch"].as_str().unwrap(), &marks[mark])).await;
        let want = &case["expected"];
        let result = match got {
            Ok(value) => value,
            Err(error) => {
                failures.push(format!("[{name}] Node는 되돌렸는데 Rust는 오류: {error:?}"));
                continue;
            }
        };
        let mut check = |what: &str, actual: Value, expected: &Value| {
            if &actual != expected {
                failures.push(format!("[{name}] {what}\n  Node: {expected}\n  Rust: {actual}"));
            }
        };
        check("files", result["files"].clone(), &want["files"]);
        check("patch", result["patch"].clone(), &want["patch"]);
        let backup = result.get("backup");
        check("백업이 있는가", json!(backup.is_some()), &want["hasBackup"]);
        if let Some(backup) = backup {
            let id = backup["id"].as_str().unwrap();
            let backup_dir = root.join(".git/b-studio/discarded").join(id);
            let mut meta: Value = serde_json::from_str(&std::fs::read_to_string(backup_dir.join("meta.json")).unwrap()).unwrap();
            let meta_object = meta.as_object_mut().unwrap();
            assert_eq!(meta_object.remove("id").as_ref().and_then(Value::as_str), Some(id), "[{name}] 결과의 백업과 meta.json의 id가 같아야 한다");
            assert!(meta_object.remove("createdAt").is_some());
            // 결과의 `backup`은 meta.json과 같은 값이다
            let mut from_result = backup.clone();
            from_result.as_object_mut().unwrap().remove("id");
            from_result.as_object_mut().unwrap().remove("createdAt");
            check("결과 backup과 meta.json", from_result, &meta);
            check("backup meta", meta, &want["backupMeta"]);
            check("backup 파일", walk(&backup_dir, &["meta.json"]), &want["backupTree"]);
        } else {
            check("백업 폴더가 비어 있다", json!(!root.join(".git/b-studio/discarded").exists()), &json!(true));
        }
        check("작업 폴더", walk(&root, &[".git"]), &want["worktree"]);
        let branch = git(&root, &["symbolic-ref", "--short", "HEAD"]).ok().map(|text| text.trim().to_owned());
        check("브랜치", json!(branch), &want["branch"]);
        let mut branches: Vec<String> = git(&root, &["for-each-ref", "--format=%(refname:short)", "refs/heads"]).unwrap().lines().map(str::to_owned).collect();
        branches.sort();
        check("브랜치 목록", json!(branches), &want["branches"]);
        let head = git(&root, &["rev-parse", "HEAD"]).unwrap().trim().to_owned();
        check("HEAD가 기억한 체크포인트", json!(head == marks[mark]), &want["headIsMark"]);
        check("git status", json!(git(&root, &["status", "--porcelain=v1", "-uall"]).unwrap()), &want["status"]);
    }
    assert!(failures.is_empty(), "Node와 다른 사례 {}개:\n{}", failures.len(), failures.join("\n"));
}

// ───────────────────────── Node에 없는 시험 ─────────────────────────

/// 인자를 로그에 적고 실제 git을 부르는 껍데기. 저장소 밖에 둔다(`clean`이 저장소 안의 추적되지 않은 파일을 지운다)
fn spy() -> (String, PathBuf) {
    let dir = tempfile::Builder::new().prefix("rsspy-").tempdir().unwrap().keep();
    let log = dir.join("calls.log");
    let file = dir.join("git-spy.sh");
    // 확인 인자는 로그에 적기 전에 끝낸다(지우는 명령 검사에 섞이지 않게)
    std::fs::write(&file, format!("#!/bin/sh\n[ \"${{1-}}\" = {SPY_PROBE_ARG} ] && exit 0\nprintf '%s\\n' \"$*\" >> '{}'\nexec git \"$@\"\n", log.display())).unwrap();
    std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).unwrap();
    wait_until_executable(&file);
    (file.to_string_lossy().into_owned(), log)
}

const SPY_PROBE_ARG: &str = "__b_studio_exec_probe__";

/// 방금 쓴 실행 파일을 다른 시험 스레드가 fork한 자식이 쓰기 fd로 쥐고 있으면 리눅스는 실행을 ETXTBSY(26)로 거절한다.
/// 제품 코드에 넘기기 전에 실행될 때까지 기다린다(jangseung-server `tests/common`의 `wait_until_executable`과 같다, 트러블슈팅 414·433)
fn wait_until_executable(path: &Path) {
    for _ in 0..500 {
        match Command::new(path).arg(SPY_PROBE_ARG).env_clear().stdin(std::process::Stdio::null()).output() {
            Err(error) if error.raw_os_error() == Some(26) => std::thread::sleep(std::time::Duration::from_millis(10)),
            Err(error) => panic!("방금 쓴 실행 파일을 실행하지 못했습니다({}): {error}", path.display()),
            Ok(_) => return,
        }
    }
    panic!("방금 쓴 실행 파일이 500번을 기다려도 ETXTBSY가 사라지지 않았습니다: {}", path.display());
}

/// 부른 git의 하위 명령 중 지우는 것(`checkout`·`reset`·`clean`)이 있는가
fn destructive_calls(log: &Path) -> Vec<String> {
    std::fs::read_to_string(log)
        .unwrap_or_default()
        .lines()
        .filter(|line| line.split_whitespace().any(|word| matches!(word, "checkout" | "reset" | "clean")))
        .map(str::to_owned)
        .collect()
}

/// 변경이 있는 저장소(추적 변경 하나, 추적 안 된 파일 하나)와 기억한 체크포인트
async fn dirty_repo(dir: &Path) -> String {
    git(dir, &["init", "-q", "-b", "main"]).unwrap();
    git(dir, &["config", "core.ignorecase", "false"]).unwrap();
    git(dir, &["config", "core.precomposeunicode", "false"]).unwrap();
    std::fs::write(dir.join("a.txt"), "a\n").unwrap();
    init_checkpoint("git", dir.to_str().unwrap(), None, &Author::default_author(), false, "세션 시작", None).await.unwrap();
    let checkpoint = git(dir, &["rev-parse", "HEAD"]).unwrap().trim().to_owned();
    std::fs::write(dir.join("a.txt"), "dirty\n").unwrap();
    std::fs::write(dir.join("stray.txt"), "stray\n").unwrap();
    checkpoint
}

fn assert_untouched(dir: &Path, label: &str) {
    assert_eq!(std::fs::read_to_string(dir.join("a.txt")).unwrap(), "dirty\n", "{label}: 되돌리지 않아야 하는데 추적 파일이 바뀌었다");
    assert_eq!(std::fs::read_to_string(dir.join("stray.txt")).unwrap(), "stray\n", "{label}: 되돌리지 않아야 하는데 추적 안 된 파일이 지워졌다");
}

/// 백업이 먼저다: 백업을 쓰지 못하면 `checkout`·`reset`·`clean`을 한 번도 부르지 않고 작업 폴더도 그대로이며, 오류는 백업이 낸 실제 오류다(콜백 실패로 뭉개지 않는다)
#[tokio::test]
async fn 백업을_쓰지_못하면_되돌리지_않고_그_오류를_돌려준다() {
    world_home();
    let dir = tempfile::Builder::new().prefix("rsbackup-").tempdir().unwrap();
    let checkpoint = dirty_repo(dir.path()).await;
    // 백업 폴더(`.git/b-studio/discarded/<id>`)를 만들 자리에 파일을 둔다
    std::fs::create_dir_all(dir.path().join(".git")).unwrap();
    std::fs::write(dir.path().join(".git/b-studio"), "막는 파일").unwrap();
    let (bin, log) = spy();
    let mut repo = repo_at(dir.path(), None, Some(hook_with(None, Arc::default())), &bin);
    let outcome = restore_remembered_head_with_sidecar(&mut repo, &remembered("main", &checkpoint)).await;
    assert!(matches!(outcome, Err(Fail::Io(_))), "백업이 낸 입출력 오류가 그대로 와야 한다: {outcome:?}");
    assert_eq!(destructive_calls(&log), Vec::<String>::new(), "백업이 실패했는데 지우는 git 명령이 불렸다");
    assert_untouched(dir.path(), "백업 쓰기 실패");
    assert!(std::fs::read_to_string(&log).unwrap().contains("add"), "작업 폴더를 인덱스에 올리는 단계까지는 가야 이 시험이 의미가 있다");
}

/// 백업 id를 받지 못해도(훅이 답하지 않음) 같다
#[tokio::test]
async fn 백업_id를_받지_못하면_되돌리지_않는다() {
    world_home();
    let dir = tempfile::Builder::new().prefix("rsnoid-").tempdir().unwrap();
    let checkpoint = dirty_repo(dir.path()).await;
    let (bin, log) = spy();
    // 훅이 아예 없다: `backupIdentity`를 물을 수 없다
    let mut repo = repo_at(dir.path(), None, None, &bin);
    let outcome = restore_remembered_head_with_sidecar(&mut repo, &remembered("main", &checkpoint)).await;
    assert_eq!(outcome, Err(Fail::Hook));
    assert_eq!(destructive_calls(&log), Vec::<String>::new());
    assert_untouched(dir.path(), "훅 없음");
    // 훅이 있어도 `backupIdentity`에 답하지 않으면 같다
    let silent: Hook = Arc::new(|_| Box::pin(async { None }));
    let mut repo = repo_at(dir.path(), None, Some(silent), &bin);
    let outcome = restore_remembered_head_with_sidecar(&mut repo, &remembered("main", &checkpoint)).await;
    assert_eq!(outcome, Err(Fail::Hook));
    assert_eq!(destructive_calls(&log), Vec::<String>::new());
    assert_untouched(dir.path(), "훅이 답하지 않음");
}

/// 버릴 것이 없으면 백업 id를 묻지 않는다(옛 코드와 같다): 훅이 없어도 되돌릴 것이 없으면 성공한다
#[tokio::test]
async fn 버릴_것이_없으면_백업_id를_묻지_않는다() {
    world_home();
    let dir = tempfile::Builder::new().prefix("rsclean-").tempdir().unwrap();
    let checkpoint = dirty_repo(dir.path()).await;
    git(dir.path(), &["checkout", "--", "a.txt"]).unwrap();
    std::fs::remove_file(dir.path().join("stray.txt")).unwrap();
    let seen: Arc<Mutex<Vec<String>>> = Arc::default();
    let mut repo = repo_at(dir.path(), None, Some(hook_with(None, seen.clone())), "git");
    let result = restore_remembered_head_with_sidecar(&mut repo, &remembered("main", &checkpoint)).await.expect("되돌린다");
    assert_eq!(result, json!({ "files": [], "patch": "" }));
    assert_eq!(*seen.lock().unwrap(), Vec::<String>::new(), "합성 단계의 요청이 원래 훅으로 새거나 백업 id를 물었다");
}

/// 원래 훅은 `excludedFiles`·`backupIdentity`만 받는다. 합성 단계(`beforeRestore`·`backup`·`afterRestore`)의 요청은 그쪽으로 새지 않는다
#[tokio::test]
async fn 합성_단계의_요청은_원래_훅으로_새지_않는다() {
    world_home();
    let dir = tempfile::Builder::new().prefix("rsleak-").tempdir().unwrap();
    let checkpoint = dirty_repo(dir.path()).await;
    let seen: Arc<Mutex<Vec<String>>> = Arc::default();
    let mut repo = repo_at(dir.path(), Some(Vec::new()), Some(hook_with(Some(Vec::new()), seen.clone())), "git");
    restore_remembered_head_with_sidecar(&mut repo, &remembered("main", &checkpoint)).await.expect("되돌린다");
    let ops = seen.lock().unwrap().clone();
    assert!(ops.iter().all(|op| op == "excludedFiles" || op == "backupIdentity"), "원래 훅이 받은 요청: {ops:?}");
    assert!(ops.iter().any(|op| op == "backupIdentity"), "{ops:?}");
}

/// 지우는 코드: 작업 복사본 안의 링크는 링크 자리만 바뀌고 링크 너머(폴더 밖의 미끼)는 그대로다
#[tokio::test]
async fn 작업_복사본의_폴더_링크와_파일_링크_너머는_지워지지_않는다() {
    world_home();
    let base = tempfile::Builder::new().prefix("rsdecoy-").tempdir().unwrap();
    let project = base.path().join("order");
    let outside = base.path().join("outside");
    std::fs::create_dir_all(&project).unwrap();
    std::fs::create_dir_all(outside.join("inner")).unwrap();
    std::fs::write(outside.join("decoy.txt"), "미끼\n").unwrap();
    std::fs::write(outside.join("inner/deep.txt"), "깊은 미끼\n").unwrap();
    std::fs::write(base.path().join("file-decoy.txt"), "파일 미끼\n").unwrap();
    git(&project, &["init", "-q", "-b", "main"]).unwrap_or_else(|_| {
        std::fs::create_dir_all(&project).unwrap();
        String::new()
    });
    git(&project, &["init", "-q", "-b", "main"]).unwrap();
    git(&project, &["config", "core.ignorecase", "false"]).unwrap();
    std::fs::write(project.join("a.txt"), "a\n").unwrap();
    std::fs::create_dir_all(project.join("sub")).unwrap();
    std::fs::write(project.join("sub/keep.txt"), "keep\n").unwrap();
    init_checkpoint("git", project.to_str().unwrap(), None, &Author::default_author(), false, "세션 시작", None).await.unwrap();
    let checkpoint = git(&project, &["rev-parse", "HEAD"]).unwrap().trim().to_owned();
    // 추적 안 된 폴더 링크(`clean -fd`가 따라가면 outside가 지워진다), 추적 안 된 파일 링크,
    // 추적하는 파일 자리를 파일 링크로 바꾸기(되돌리기가 링크 너머에 쓰면 미끼가 바뀐다), 추적하는 폴더 자리를 폴더 링크로 바꾸기
    symlink(&outside, project.join("untracked-dir-link")).unwrap();
    symlink(base.path().join("file-decoy.txt"), project.join("untracked-file-link")).unwrap();
    std::fs::remove_file(project.join("a.txt")).unwrap();
    symlink(base.path().join("file-decoy.txt"), project.join("a.txt")).unwrap();
    std::fs::remove_dir_all(project.join("sub")).unwrap();
    symlink(&outside, project.join("sub")).unwrap();
    // 프로젝트 루트 자체를 링크로 부른다
    let link_root = base.path().join("root-link");
    symlink(&project, &link_root).unwrap();
    let before_git = std::fs::read(project.join(".git/config")).unwrap();

    let mut repo = repo_at(&link_root, None, Some(hook_with(None, Arc::default())), "git");
    let result = restore_remembered_head_with_sidecar(&mut repo, &remembered("main", &checkpoint)).await;
    result.unwrap_or_else(|error| panic!("되돌리지 못했다: {error:?}"));

    // 되돌린 결과
    assert_eq!(std::fs::read_to_string(project.join("a.txt")).unwrap(), "a\n");
    assert!(std::fs::symlink_metadata(project.join("a.txt")).unwrap().is_file(), "링크 자리가 파일로 돌아와야 한다");
    assert_eq!(std::fs::read_to_string(project.join("sub/keep.txt")).unwrap(), "keep\n");
    assert!(std::fs::symlink_metadata(project.join("sub")).unwrap().is_dir(), "폴더 링크 자리가 폴더로 돌아와야 한다");
    assert!(std::fs::symlink_metadata(project.join("untracked-dir-link")).is_err(), "추적 안 된 폴더 링크는 링크만 지운다");
    assert!(std::fs::symlink_metadata(project.join("untracked-file-link")).is_err(), "추적 안 된 파일 링크는 링크만 지운다");
    // 링크 너머는 그대로
    assert_eq!(std::fs::read_to_string(outside.join("decoy.txt")).unwrap(), "미끼\n", "폴더 링크 너머의 미끼가 바뀌었다");
    assert_eq!(std::fs::read_to_string(outside.join("inner/deep.txt")).unwrap(), "깊은 미끼\n", "폴더 링크 너머의 깊은 미끼가 바뀌었다");
    assert_eq!(std::fs::read_to_string(base.path().join("file-decoy.txt")).unwrap(), "파일 미끼\n", "파일 링크 너머의 미끼가 바뀌었다");
    assert_eq!(std::fs::read(project.join(".git/config")).unwrap().len() >= before_git.len(), true);
}

/// 생성 파일(사이드카)의 자리가 링크일 때: 링크 너머에 쓰지 않고, 중간 폴더가 링크면 따라가지 않고 오류이며 그 뒤에도 너머는 그대로다
#[tokio::test]
async fn 생성_파일_자리의_링크_너머는_바뀌지_않는다() {
    world_home();
    let base = tempfile::Builder::new().prefix("rssidecar-").tempdir().unwrap();
    let project = base.path().join("order");
    let outside = base.path().join("outside");
    std::fs::create_dir_all(project.join("gen")).unwrap();
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::write(outside.join("studio.yaml"), "미끼\n").unwrap();
    std::fs::write(base.path().join("file-decoy.yaml"), "파일 미끼\n").unwrap();
    git(&project, &["init", "-q", "-b", "main"]).unwrap();
    git(&project, &["config", "core.ignorecase", "false"]).unwrap();
    std::fs::write(project.join("a.txt"), "a\n").unwrap();
    std::fs::write(project.join("studio.yaml"), "name: demo\n").unwrap();
    std::fs::write(project.join("gen/studio.yaml"), "gen\n").unwrap();
    std::fs::write(project.join(".git/info/exclude"), "/studio.yaml\n/gen/studio.yaml\n").unwrap();
    let files = Some(vec!["studio.yaml".to_owned(), "gen/studio.yaml".to_owned()]);
    let hook = hook_with(files.clone(), Arc::default());
    init_checkpoint("git", project.to_str().unwrap(), None, &Author::default_author(), true, "세션 시작", Some(hook.clone())).await.unwrap();
    let checkpoint = git(&project, &["rev-parse", "HEAD"]).unwrap().trim().to_owned();

    // 1) 생성 파일 자리를 파일 링크로 바꾼다: 되돌리기가 링크를 지우고 파일을 다시 만들며 너머는 그대로다
    std::fs::remove_file(project.join("studio.yaml")).unwrap();
    symlink(base.path().join("file-decoy.yaml"), project.join("studio.yaml")).unwrap();
    let mut repo = repo_at(&project, files.clone(), Some(hook.clone()), "git");
    restore_remembered_head_with_sidecar(&mut repo, &remembered("main", &checkpoint)).await.expect("파일 링크는 링크 자리만 바꾼다");
    assert_eq!(std::fs::read_to_string(project.join("studio.yaml")).unwrap(), "name: demo\n");
    assert!(std::fs::symlink_metadata(project.join("studio.yaml")).unwrap().is_file());
    assert_eq!(std::fs::read_to_string(base.path().join("file-decoy.yaml")).unwrap(), "파일 미끼\n", "파일 링크 너머가 바뀌었다");

    // 2) 중간 폴더를 폴더 링크로 바꾼다: 따라가지 않고 오류이며(되돌리기 앞 단계에서 멈춘다) 너머의 파일은 그대로다
    std::fs::remove_dir_all(project.join("gen")).unwrap();
    symlink(&outside, project.join("gen")).unwrap();
    std::fs::write(outside.join("studio.yaml"), "미끼\n").unwrap();
    let (bin, log) = spy();
    let mut repo = repo_at(&project, files, Some(hook), &bin);
    let outcome = restore_remembered_head_with_sidecar(&mut repo, &remembered("main", &checkpoint)).await;
    assert!(outcome.is_err(), "중간 폴더 링크를 따라가면 안 된다: {outcome:?}");
    assert_eq!(std::fs::read_to_string(outside.join("studio.yaml")).unwrap(), "미끼\n", "폴더 링크 너머가 바뀌었다");
    assert_eq!(destructive_calls(&log), Vec::<String>::new(), "생성 파일을 읽지 못했는데 지우는 git 명령이 불렸다");
}

/// 위험한 저장소 설정(`filter.*.clean`)이 있으면 `add -A`가 프로그램을 부르기 전에 멈추고 아무것도 지우지 않는다(트러블슈팅 195)
#[tokio::test]
async fn 위험한_저장소_설정이면_멈추고_아무것도_지우지_않는다() {
    world_home();
    let dir = tempfile::Builder::new().prefix("rsdanger-").tempdir().unwrap();
    let checkpoint = dirty_repo(dir.path()).await;
    git(dir.path(), &["config", "filter.evil.clean", "sh -c 'touch /nonexistent-never'"]).unwrap();
    let (bin, log) = spy();
    let mut repo = repo_at(dir.path(), None, Some(hook_with(None, Arc::default())), &bin);
    let outcome = restore_remembered_head_with_sidecar(&mut repo, &remembered("main", &checkpoint)).await;
    assert!(matches!(&outcome, Err(Fail::Checkpoint(message)) if message.contains("Git 설정")), "{outcome:?}");
    assert_eq!(destructive_calls(&log), Vec::<String>::new());
    assert_untouched(dir.path(), "위험한 설정");
}
