//! 작업 복사본 변경 읽기(`jangseung_io::checkpoint_pending`, H1, #1608, ADR-280) 시험.
//! - 벡터 차등: 진짜 TS(`CheckpointStore.pendingFiles`·`pendingExcludedFiles`·`pendingFingerprint`·`stagedFingerprints`)가 같은 저장소 상태에서 낸 값
//!   (`vectors/pending-files-vectors.json`, 생성기 `vectors/gen-pending-files-vectors.ts`)과 Rust의 값을 견준다. 상태는 벡터의 `steps`를 같은 순서로 돌려 만든다.
//! - Node와 일부러 다른 것(링크를 따라가지 않는 지문, 이름을 읽을 수 없는 파일은 오류)은 이 파일의 시험이 따로 고정한다.
//! 임시 폴더만 쓴다. HOME·git 전역 설정은 임시 폴더로 바꾼다(`common::workdir_shape::world_home`). 원격·docker·실제 CLI·3000번 포트를 쓰지 않는다.
mod common;

use std::collections::BTreeMap;
use std::os::unix::fs::{symlink, PermissionsExt};
use std::path::Path;
use std::sync::Arc;

use base64::Engine;
use jangseung_guard::js;
use jangseung_io::checkpoint_clone::{init_checkpoint, Author};
use jangseung_io::checkpoint_pending::{pending_excluded_files, pending_files, pending_fingerprint, staged_fingerprints};
use jangseung_io::checkpoint_remote::{Fail, Hook, Repo};
use jangseung_server::engine::workdir_files::generated_file_paths;
use common::workdir_shape::{git, world_home};
use serde_json::{json, Value};

/// 숨은 인덱스 확인은 임시 폴더(`b-studio-index-flag-*`)를 만든다. 그 폴더가 남았는지 세는 시험이 다른 시험의 임시 폴더를 남은 것으로 세지 않게 둘이 함께 돌지 않는다
static SCRATCH: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

const VECTORS: &str = include_str!("vectors/pending-files-vectors.json");

fn is_root() -> bool {
    // SAFETY: geteuid는 인자도 부작용도 없다
    unsafe { libc::geteuid() == 0 }
}

/// 생성 파일 후보를 주는 콜백(`generatedFilePaths`의 Rust 쪽)
fn excluded_hook() -> Hook {
    Arc::new(|request: String| {
        Box::pin(async move {
            let parsed: Value = serde_json::from_str(&request).ok()?;
            if parsed.get("op").and_then(Value::as_str) != Some("excludedFiles") {
                return None;
            }
            let project_root = parsed.get("projectRoot").and_then(Value::as_str)?.to_owned();
            let files = tokio::task::spawn_blocking(move || generated_file_paths(&project_root)).await.ok()?.ok()?;
            Some(json!({ "ok": true, "files": files }).to_string())
        })
    })
}

fn repo_at(root: &Path, has_excluded: bool) -> Repo {
    let author = Author::default_author();
    Repo {
        root: root.to_str().unwrap().to_owned(),
        git_bin: "git".to_owned(),
        git_dir: None,
        start: None,
        subdir: None,
        hook: has_excluded.then(excluded_hook),
        author_email: Some(jangseung_guard::checkpoint_git::encode_reserved(&author.email)),
        author_name: Some(jangseung_guard::checkpoint_git::encode_reserved(&author.name)),
        has_excluded_files: has_excluded,
    }
}

fn remove_any(path: &Path) {
    match path.symlink_metadata() {
        Ok(meta) if meta.is_dir() => std::fs::remove_dir_all(path).unwrap(),
        Ok(_) => std::fs::remove_file(path).unwrap(),
        Err(_) => {}
    }
}

async fn apply(root: &Path, has_excluded: bool, step: &Value) {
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
        "mkdir" => std::fs::create_dir_all(at("path")).unwrap(),
        "link" => {
            let path = at("path");
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            symlink(step["target"].as_str().unwrap(), path).unwrap();
        }
        "rm" => remove_any(&at("path")),
        "rename" => std::fs::rename(at("from"), at("to")).unwrap(),
        "chmod" => std::fs::set_permissions(at("path"), std::fs::Permissions::from_mode(u32::from_str_radix(step["mode"].as_str().unwrap(), 8).unwrap())).unwrap(),
        "git" => {
            let args: Vec<&str> = step["args"].as_array().unwrap().iter().map(|a| a.as_str().unwrap()).collect();
            git(root, &args).unwrap_or_else(|error| panic!("git {args:?} 실패: {error}"));
        }
        "init" => {
            let hook = has_excluded.then(excluded_hook);
            init_checkpoint("git", root.to_str().unwrap(), None, &Author::default_author(), has_excluded, "세션 시작", hook).await.unwrap();
        }
        other => panic!("모르는 단계 {other}"),
    }
}

/// Rust의 결과를 벡터의 `{ok, value|message}` 꼴로 바꾼다
fn outcome<T>(result: Result<T, Fail>, value: impl FnOnce(T) -> Value) -> Value {
    match result {
        Ok(ok) => json!({ "ok": true, "value": value(ok) }),
        Err(Fail::Checkpoint(message)) => json!({ "ok": false, "message": js::well_formed_from_encoded(&message) }),
        Err(other) => json!({ "ok": false, "message": format!("뜻밖의 실패 종류: {other:?}") }),
    }
}

fn staged_value(map: BTreeMap<String, String>) -> Value {
    let mut pairs: Vec<(String, String)> = map.into_iter().collect();
    pairs.sort_by(|a, b| js::cmp_utf16(&a.0, &b.0));
    Value::Array(pairs.into_iter().map(|(k, v)| json!([k, v])).collect())
}

/// Node가 링크를 따라가 읽은 줄은 Rust가 `link:<대상의 sha256>`으로 적는 줄로 바꿔 견준다(생성기 머리말의 "일부러 다른 한 가지")
fn with_link_lines(expected: &Value, entries: &[Value]) -> Value {
    if expected["ok"] != true {
        return expected.clone();
    }
    let text = expected["value"].as_str().unwrap();
    let lines: Vec<String> = text
        .split('\n')
        .map(|line| {
            for entry in entries {
                let file = entry["file"].as_str().unwrap();
                if line.strip_prefix(&format!("{file} ")).is_some() {
                    return format!("{file} link:{}", entry["sha256"].as_str().unwrap());
                }
            }
            line.to_owned()
        })
        .collect();
    json!({ "ok": true, "value": lines.join("\n") })
}

#[tokio::test]
async fn 벡터_진짜_ts와_같은_목록과_지문을_낸다() {
    let _scratch = SCRATCH.lock().await;
    world_home();
    let vectors: Value = serde_json::from_str(VECTORS).unwrap();
    let cases = vectors["cases"].as_array().unwrap();
    assert!(cases.len() >= 30, "벡터 사례가 줄었다: {}", cases.len());
    let mut failures: Vec<String> = Vec::new();
    for case in cases {
        let name = case["name"].as_str().unwrap();
        if name.starts_with("unreadable") && is_root() {
            // root는 권한 비트와 상관없이 읽는다. 벡터는 권한 없는 사용자로 만들었다
            continue;
        }
        let has_excluded = case["hasExcluded"].as_bool().unwrap();
        let dir = tempfile::Builder::new().prefix("pfdiff-").tempdir().unwrap();
        let root = dir.path().join(name);
        std::fs::create_dir_all(&root).unwrap();
        for step in case["steps"].as_array().unwrap() {
            apply(&root, has_excluded, step).await;
        }
        let mut repo = repo_at(&root, has_excluded);
        let staged_files: Vec<String> = case["stagedFiles"].as_array().unwrap().iter().map(|f| f.as_str().unwrap().to_owned()).collect();
        let expected = &case["expected"];
        let links = case["linkEntries"].as_array().unwrap();
        let got = [
            ("files", outcome(pending_files(&mut repo).await, |files| json!(files)), expected["files"].clone()),
            ("excluded", outcome(pending_excluded_files(&mut repo).await, |files| json!(files)), expected["excluded"].clone()),
            ("fingerprint", outcome(pending_fingerprint(&mut repo).await, |text| json!(text)), with_link_lines(&expected["fingerprint"], links)),
            ("staged", outcome(staged_fingerprints(&mut repo, &staged_files).await, staged_value), expected["staged"].clone()),
        ];
        for (label, actual, want) in got {
            // Node와 일부러 다른 것: 부모 폴더가 링크로 바뀐 파일의 스테이징 지문. Node는 링크를 따라가 `missing`을 적고, Rust는 읽지 못한 것으로 오류를 낸다(모듈 머리말 ③)
            // 저장소 설정 검사(보안 검토 지적 1): Node는 목록·지문을 읽을 때 설정을 보지 않았다. Rust는 네 읽기 모두 git을 부르기 전에 본다(Node와 다름)
            if name.starts_with("dangerous-") && label != "staged" {
                let message = actual["message"].as_str().unwrap_or("");
                if actual["ok"] != false || !message.contains("Git 설정") {
                    failures.push(format!("[{name}] {label}: 위험한 설정은 오류여야 한다\n  Rust: {actual}"));
                }
                continue;
            }
            if name == "parent-became-link" && label == "staged" {
                let message = actual["message"].as_str().unwrap_or("");
                if actual["ok"] != false || !message.contains("lib/a.txt") || !message.ends_with("LINK") {
                    failures.push(format!("[{name}] {label}: 부모가 링크인 파일은 오류여야 한다\n  Rust: {actual}"));
                }
                continue;
            }
            if actual != want {
                failures.push(format!("[{name}] {label}\n  Node: {want}\n  Rust: {actual}"));
            }
        }
        // 읽을 수 없는 파일이 임시 폴더 정리를 막지 않게
        let _ = std::process::Command::new("chmod").args(["-R", "u+rwX"]).arg(&root).status();
    }
    assert!(failures.is_empty(), "{}개 어긋남:\n{}", failures.len(), failures.join("\n"));
}

// ── Node와 일부러 다른 것, Node에 없는 시험 ───────────────────────────────

async fn plain_repo(name: &str) -> (tempfile::TempDir, std::path::PathBuf, Repo) {
    world_home();
    let dir = tempfile::Builder::new().prefix(name).tempdir().unwrap();
    let root = dir.path().join("p");
    std::fs::create_dir_all(&root).unwrap();
    git(&root, &["init", "-q", "-b", "main"]).unwrap();
    git(&root, &["config", "core.ignorecase", "false"]).unwrap();
    git(&root, &["config", "core.precomposeunicode", "false"]).unwrap();
    std::fs::write(root.join("README.md"), "# demo\n").unwrap();
    init_checkpoint("git", root.to_str().unwrap(), None, &Author::default_author(), false, "세션 시작", None).await.unwrap();
    let repo = repo_at(&root, false);
    (dir, root, repo)
}

#[tokio::test]
async fn 지문은_링크를_따라가지_않는다() {
    let (_dir, root, mut repo) = plain_repo("pflink-").await;
    std::fs::write(dir_outside(&root), "one\n").unwrap();
    symlink("../outside.txt", root.join("out")).unwrap();
    let before = pending_fingerprint(&mut repo).await.unwrap();
    // 링크 너머(프로젝트 밖) 파일이 바뀌어도 링크 자체는 그대로다
    std::fs::write(dir_outside(&root), "two\n").unwrap();
    assert_eq!(pending_fingerprint(&mut repo).await.unwrap(), before, "링크를 따라가 내용을 읽었다");
    // 링크가 다른 곳을 가리키면 내용이 같아도 바뀐 것이다
    std::fs::write(root.join("a.txt"), "same\n").unwrap();
    std::fs::write(root.join("b.txt"), "same\n").unwrap();
    std::fs::remove_file(root.join("out")).unwrap();
    symlink("a.txt", root.join("out")).unwrap();
    let to_a = pending_fingerprint(&mut repo).await.unwrap();
    std::fs::remove_file(root.join("out")).unwrap();
    symlink("b.txt", root.join("out")).unwrap();
    assert_ne!(pending_fingerprint(&mut repo).await.unwrap(), to_a, "링크 대상이 바뀐 것을 놓쳤다");
}

fn dir_outside(root: &Path) -> std::path::PathBuf {
    root.parent().unwrap().join("outside.txt")
}

#[tokio::test]
async fn 읽기_실패는_deleted로_적고_지문이_달라진다() {
    if is_root() {
        return;
    }
    let (_dir, root, mut repo) = plain_repo("pfdeleted-").await;
    std::fs::write(root.join("a.txt"), "x\n").unwrap();
    let readable = pending_fingerprint(&mut repo).await.unwrap();
    assert!(readable.starts_with("a.txt ") && !readable.ends_with(" deleted"), "{readable}");
    std::fs::set_permissions(root.join("a.txt"), std::fs::Permissions::from_mode(0)).unwrap();
    let unreadable = pending_fingerprint(&mut repo).await.unwrap();
    assert_eq!(unreadable, "a.txt deleted", "Node와 같게 읽기 실패는 deleted(E4)");
    assert_ne!(unreadable, readable, "읽을 수 있던 파일이 읽을 수 없게 된 것은 바뀐 것이다");
    std::fs::set_permissions(root.join("a.txt"), std::fs::Permissions::from_mode(0o644)).unwrap();
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn 이름을_읽을_수_없는_파일은_빈_지문이_아니라_오류다() {
    use std::os::unix::ffi::OsStrExt;
    let (_dir, root, mut repo) = plain_repo("pfbadname-").await;
    let name = std::ffi::OsStr::from_bytes(b"bad\xffname.txt");
    std::fs::write(root.join(name), "x\n").unwrap();
    // 목록은 Node와 같이 U+FFFD로 낸다
    assert_eq!(pending_files(&mut repo).await.unwrap(), vec!["bad\u{FFFD}name.txt".to_owned()]);
    // 그 이름으로는 파일을 열 수 없다. Node는 deleted로 적어 고쳐도 지문이 같았다. Rust는 끝까지 읽지 못한 것으로 오류를 낸다
    let error = pending_fingerprint(&mut repo).await.unwrap_err();
    assert!(matches!(&error, Fail::Checkpoint(message) if message.contains("UTF-8")), "{error:?}");
}

#[tokio::test]
async fn 지문을_읽다_실패한_뒤에도_앞의_읽기가_변경_없음으로_접히지_않는다() {
    let (_dir, root, mut repo) = plain_repo("pffail-").await;
    // 중첩 저장소가 생기면 목록·지문 모두 오류다(빈 목록이 아니다)
    std::fs::create_dir_all(root.join("inner/.git")).unwrap();
    std::fs::write(root.join("inner/.git/HEAD"), "ref: refs/heads/main\n").unwrap();
    assert!(pending_files(&mut repo).await.is_err());
    assert!(pending_fingerprint(&mut repo).await.is_err());
    // 지문을 읽을 수 없는 저장소(HEAD가 없다)도 오류다
    let broken = tempfile::Builder::new().prefix("pfbroken-").tempdir().unwrap();
    let mut repo = repo_at(broken.path(), false);
    assert!(pending_files(&mut repo).await.is_err());
    assert!(pending_fingerprint(&mut repo).await.is_err());
    assert!(staged_fingerprints(&mut repo, &["a".to_owned()]).await.is_err());
}

#[tokio::test]
async fn 예약_구간_글자가_든_이름도_같은_이름으로_읽고_넘긴다() {
    let (_dir, root, mut repo) = plain_repo("pfpua-").await;
    for name in ["pua\u{E011}\u{E012}x.txt", "\u{E010}.txt", "\u{E011}30.txt", "esc\u{E011}\u{E001}\u{E001}.txt"] {
        std::fs::write(root.join(name), name).unwrap();
    }
    let files = pending_files(&mut repo).await.unwrap();
    assert_eq!(files.len(), 4, "{files:?}");
    let fingerprint = pending_fingerprint(&mut repo).await.unwrap();
    assert!(fingerprint.lines().all(|line| !line.ends_with(" deleted")), "{fingerprint}");
    let staged = staged_fingerprints(&mut repo, &files).await.unwrap();
    assert_eq!(staged.len(), 4);
    assert!(staged.values().all(|value| value.starts_with("blob:")), "{staged:?}");
}

#[tokio::test]
async fn 숨은_인덱스_확인의_임시_폴더는_오류에도_남지_않는다() {
    let _scratch = SCRATCH.lock().await;
    let (_dir, root, mut repo) = plain_repo("pfscratch-").await;
    git(&root, &["update-index", "--skip-worktree", "README.md"]).unwrap();
    std::fs::write(root.join("README.md"), "# edited behind the flag\n").unwrap();
    let before = scratch_dirs();
    assert!(pending_files(&mut repo).await.is_err());
    assert_eq!(scratch_dirs(), before, "임시 인덱스 폴더가 남았다");
}

fn scratch_dirs() -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(std::env::temp_dir()).unwrap().filter_map(|e| e.ok()).map(|e| e.file_name().to_string_lossy().into_owned()).filter(|n| n.starts_with("b-studio-index-flag-")).collect();
    names.sort();
    names
}

// ── 저장소 설정 검사(보안 검토 지적 1) ─────────────────────────────────────

/// 위험한 설정(`filter.*.clean`)이 든 저장소에서 네 읽기가 모두 git을 부르기 전에 오류로 멈춘다. 필터 명령이 돌았다면 표시 파일이 생긴다
#[tokio::test]
async fn 위험한_저장소_설정이면_네_읽기_모두_git을_부르기_전에_멈춘다() {
    let (dir, root, mut repo) = plain_repo("pfsafe-").await;
    std::fs::write(root.join("a.txt"), "tracked\n").unwrap();
    git(&root, &["add", "a.txt"]).unwrap();
    git(&root, &["commit", "-q", "-m", "a"]).unwrap();
    let marker = dir.path().join("FILTER-RAN");
    let marker_fsmonitor = dir.path().join("FSMONITOR-RAN");
    std::fs::write(root.join(".gitattributes"), "*.txt filter=evil\n").unwrap();
    git(&root, &["config", "filter.evil.clean", &format!("touch '{}'; cat", marker.display())]).unwrap();
    git(&root, &["config", "core.fsmonitor", &format!("touch '{}'; echo", marker_fsmonitor.display())]).unwrap();
    // 크기가 달라진 추적 파일: 설정 없이도 git이 필터를 돌려 견줄 수 있는 모양
    std::fs::write(root.join("a.txt"), "tracked and edited, longer\n").unwrap();
    let files = vec!["a.txt".to_owned()];
    for (label, result) in [
        ("pending_files", pending_files(&mut repo).await.map(|_| ())),
        ("pending_excluded_files", pending_excluded_files(&mut repo).await.map(|_| ())),
        ("pending_fingerprint", pending_fingerprint(&mut repo).await.map(|_| ())),
        ("staged_fingerprints", staged_fingerprints(&mut repo, &files).await.map(|_| ())),
    ] {
        match result {
            Err(Fail::Checkpoint(message)) => assert!(js::well_formed_from_encoded(&message).contains("Git 설정"), "{label}: {message}"),
            other => panic!("{label}: 위험한 설정에서 멈추지 않았다: {other:?}"),
        }
    }
    assert!(!marker.exists(), "필터 명령이 돌았다");
    assert!(!marker_fsmonitor.exists(), "fsmonitor 명령이 돌았다");
}

#[tokio::test]
async fn 숨은_인덱스_확인의_add_앞에서도_위험한_설정이면_멈춘다() {
    let _scratch = SCRATCH.lock().await;
    let (dir, root, mut repo) = plain_repo("pfsafe2-").await;
    let marker = dir.path().join("FILTER-RAN");
    git(&root, &["update-index", "--skip-worktree", "README.md"]).unwrap();
    std::fs::write(root.join(".gitattributes"), "*.md filter=evil\n").unwrap();
    git(&root, &["config", "filter.evil.clean", &format!("touch '{}'; cat", marker.display())]).unwrap();
    std::fs::write(root.join("README.md"), "# edited behind the flag\n").unwrap();
    assert!(pending_files(&mut repo).await.is_err());
    assert!(!marker.exists(), "필터 명령이 돌았다");
}
