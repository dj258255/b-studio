//! 체크포인트 변경 읽기 셋(`jangseung_io::checkpoint_changes`, H4f, ADR-289)의 시험.
//! - 벡터 차등: 진짜 TS(`CheckpointStore.pendingTestChanges`·`pendingChanges`·`baselineFromCheckpoints(...).load()`)가 같은 저장소 상태에서 낸 값
//!   (`vectors/checkpoint-changes-vectors.json`, 생성기 `vectors/gen-checkpoint-changes-vectors.ts`)과 Rust의 값을 견준다. 상태는 벡터의 `steps`를 같은 순서로 돌려 만든다.
//! - Node와 일부러 다른 것(위험한 설정에서 목록·기준 읽기가 멈춤, 시험 변경 읽기의 `lstat` 오류, 정렬 순서)과 Node에 없는 시험은 이 파일의 시험이 따로 고정한다.
//!
//! 임시 폴더만 쓴다. HOME·git 전역 설정은 임시 폴더로 바꾼다. 원격·docker·실제 CLI·3000번 포트를 쓰지 않는다. 기계에 달린 값(임시 경로·sha·시각)은 견주지 않는다.
#![cfg(unix)]

use std::os::unix::fs::{symlink, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Once};

use base64::Engine;
use jangseung_guard::checkpoint_git::encode_reserved;
use jangseung_guard::js;
use jangseung_guard::test_weakening::Change;
use jangseung_io::checkpoint_changes::{baseline_from_checkpoints, pending_changes, pending_test_changes, BaselineSnapshot, PendingChange};
use jangseung_io::checkpoint_clone::{init_checkpoint, Author};
use jangseung_io::checkpoint_remote::{Fail, Hook, Repo};
use serde_json::{json, Value};

/// 임시 폴더(`b-studio-test-diff-*`, `b-studio-index-flag-*`)가 남았는지 세는 시험이 다른 시험의 임시 폴더를 남은 것으로 세지 않게 모든 시험이 차례로 돈다
static SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

const VECTORS: &str = include_str!("vectors/checkpoint-changes-vectors.json");

fn is_root() -> bool {
    // SAFETY: geteuid는 인자도 부작용도 없다
    unsafe { libc::geteuid() == 0 }
}

static WORLD: Once = Once::new();
static WORLD_HOME: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

/// 이 시험 프로세스의 세계를 임시 폴더로 바꾼다: HOME과 git 전역 설정을 임시 폴더로, `GIT_*`는 모두 지운다
fn world_home() -> &'static Path {
    WORLD.call_once(|| {
        let home = tempfile::Builder::new().prefix("cctest-home-").tempdir().expect("임시 HOME").keep();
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

/// 생성 파일 제공자(`excludedFiles`)의 Rust 쪽: 사례가 정한 목록을 그대로 돌려준다
fn excluded_hook(files: Vec<String>) -> Hook {
    Arc::new(move |request: String| {
        let files = files.clone();
        Box::pin(async move {
            let parsed: Value = serde_json::from_str(&request).ok()?;
            if parsed.get("op").and_then(Value::as_str) != Some("excludedFiles") {
                return None;
            }
            Some(json!({ "ok": true, "files": files }).to_string())
        })
    })
}

fn repo_at(root: &Path, excluded: Option<Vec<String>>) -> Repo {
    let author = Author::default_author();
    Repo {
        root: root.to_str().unwrap().to_owned(),
        git_bin: "git".to_owned(),
        git_dir: None,
        start: None,
        subdir: None,
        hook: excluded.clone().map(excluded_hook),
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

async fn apply(root: &Path, excluded: &Option<Vec<String>>, step: &Value) {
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
        "rename" => std::fs::rename(at("from"), at("to")).unwrap(),
        "chmod" => std::fs::set_permissions(at("path"), std::fs::Permissions::from_mode(u32::from_str_radix(step["mode"].as_str().unwrap(), 8).unwrap())).unwrap(),
        "git" => {
            let args: Vec<&str> = step["args"].as_array().unwrap().iter().map(|a| a.as_str().unwrap()).collect();
            git(root, &args).unwrap_or_else(|error| panic!("git {args:?} 실패: {error}"));
        }
        "init" => {
            let hook = excluded.clone().map(excluded_hook);
            init_checkpoint("git", root.to_str().unwrap(), None, &Author::default_author(), excluded.is_some(), "세션 시작", hook).await.unwrap();
        }
        other => panic!("모르는 단계 {other}"),
    }
}

// ── Rust의 결과를 벡터의 꼴로 ──────────────────────────────────────────

fn message_of(error: &Fail) -> String {
    match error {
        Fail::Checkpoint(message) => js::well_formed_from_encoded(message),
        other => format!("뜻밖의 실패 종류: {other:?}"),
    }
}

/// TS `TestChangeEntry`의 JSON 꼴. `before`가 없음(`null`)인 것은 키를 두지 않는다(벡터도 같게 고른다)
fn entry_value(change: &Change) -> Value {
    let mut entry = serde_json::Map::new();
    entry.insert("status".into(), json!(change.status.to_string()));
    entry.insert("path".into(), json!(change.path));
    if let Some(from) = &change.from {
        entry.insert("from".into(), json!(from));
    }
    if let Some(added) = &change.added {
        entry.insert("added".into(), json!(added));
    }
    if let Some(at) = &change.added_at {
        entry.insert("addedAt".into(), json!(at));
    }
    if let Some((added, removed)) = change.assertions {
        entry.insert("assertions".into(), json!({ "added": added, "removed": removed }));
    }
    if let Some(after) = &change.after {
        entry.insert("after".into(), json!(after));
    }
    if let Some(before) = &change.before {
        entry.insert("before".into(), json!(before));
    }
    Value::Object(entry)
}

/// 벡터의 항목에서 `before: null`을 뺀다(Rust의 `Change.before`는 `None`이 "없음"과 `null`을 함께 뜻한다)
fn drop_null_before(entries: &Value) -> Value {
    Value::Array(
        entries
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| {
                let mut entry = entry.clone();
                if entry.get("before") == Some(&Value::Null) {
                    entry.as_object_mut().unwrap().remove("before");
                }
                entry
            })
            .collect(),
    )
}

fn sorted_changes(list: Vec<PendingChange>) -> Value {
    let mut pairs: Vec<(String, &'static str)> = list.into_iter().map(|change| (change.file, change.change.as_str())).collect();
    pairs.sort_by(|a, b| js::cmp_utf16(&a.0, &b.0));
    Value::Array(pairs.into_iter().map(|(file, change)| json!({ "file": file, "change": change })).collect())
}

fn sorted_expected_changes(value: &Value) -> Value {
    let mut items: Vec<Value> = value.as_array().unwrap().clone();
    items.sort_by(|a, b| js::cmp_utf16(a["file"].as_str().unwrap(), b["file"].as_str().unwrap()));
    Value::Array(items)
}

fn baseline_value(snapshot: BaselineSnapshot) -> Value {
    match snapshot {
        BaselineSnapshot::Ok(mut files) => {
            files.sort_by(|a, b| js::cmp_utf16(&a.path, &b.path));
            json!({
                "kind": "ok",
                "files": files.into_iter().map(|file| json!({
                    "path": file.path,
                    "content": file.content.map(|bytes| base64::engine::general_purpose::STANDARD.encode(bytes)),
                    "executable": file.executable,
                })).collect::<Vec<_>>(),
            })
        }
        BaselineSnapshot::Unknown(reason) => json!({ "kind": "unknown", "reason": reason.as_str() }),
    }
}

fn sorted_expected_baseline(value: &Value) -> Value {
    if value["kind"] != "ok" {
        return value.clone();
    }
    let mut files: Vec<Value> = value["files"].as_array().unwrap().clone();
    files.sort_by(|a, b| js::cmp_utf16(a["path"].as_str().unwrap(), b["path"].as_str().unwrap()));
    json!({ "kind": "ok", "files": files })
}

/// 사례의 `baselineRef`가 가리키는 체크포인트 sha(없으면 `None`). 값은 기계에 달려 벡터에 없고 여기서 같은 규칙으로 구한다
fn baseline_sha(root: &Path, reference: &str) -> Option<String> {
    match reference {
        "head" => git(root, &["rev-parse", "HEAD"]).ok().map(|text| text.trim().to_owned()),
        "first" => git(root, &["rev-list", "--max-parents=0", "HEAD"]).ok().and_then(|text| text.trim().split('\n').next().map(str::to_owned)),
        "bogus" => Some("0123456789abcdef0123456789abcdef01234567".to_owned()),
        _ => None,
    }
}

/// 이 프로세스가 만든 임시 폴더만 센다(이름에 pid가 든다). 같은 기계의 다른 시험 프로세스가 같은 임시 폴더 위치를 써도 흔들리지 않는다
fn leftover(prefix: &str) -> Vec<String> {
    let prefix = format!("{prefix}{}-", std::process::id());
    let prefix = prefix.as_str();
    let mut names: Vec<String> = std::fs::read_dir(std::env::temp_dir()).unwrap().filter_map(|e| e.ok()).map(|e| e.file_name().to_string_lossy().into_owned()).filter(|n| n.starts_with(prefix)).collect();
    names.sort();
    names
}

#[tokio::test]
async fn 벡터_진짜_ts와_같은_시험_변경_목록_변경_전_기준을_낸다() {
    let _serial = SERIAL.lock().await;
    world_home();
    let vectors: Value = serde_json::from_str(VECTORS).unwrap();
    let cases = vectors["cases"].as_array().unwrap();
    assert!(cases.len() >= 55, "벡터 사례가 줄었다: {}", cases.len());
    let before_test_diff = leftover("b-studio-test-diff-");
    let before_index_flag = leftover("b-studio-index-flag-");
    let mut failures: Vec<String> = Vec::new();
    for case in cases {
        let name = case["name"].as_str().unwrap();
        if name.starts_with("unreadable") && is_root() {
            continue;
        }
        let excluded: Option<Vec<String>> = case["hasExcluded"].as_bool().unwrap().then(|| case["excluded"].as_array().unwrap().iter().map(|f| f.as_str().unwrap().to_owned()).collect());
        let dir = tempfile::Builder::new().prefix("ccdiff-").tempdir().unwrap();
        let root = dir.path().join(name);
        std::fs::create_dir_all(&root).unwrap();
        for step in case["steps"].as_array().unwrap() {
            apply(&root, &excluded, step).await;
        }
        let mut repo = repo_at(&root, excluded);
        let sha = baseline_sha(&root, case["baselineRef"].as_str().unwrap());
        let expected = &case["expected"];
        let message_has = case["messageHas"].as_str();
        let dangerous = name.starts_with("dangerous-");

        // 시험 변경
        let got = pending_test_changes(&mut repo).await;
        match (&expected["testChanges"]["ok"].as_bool().unwrap(), got) {
            (true, Ok(entries)) => {
                let actual = Value::Array(entries.iter().map(entry_value).collect());
                let want = drop_null_before(&expected["testChanges"]["value"]);
                if actual != want {
                    failures.push(format!("[{name}] 시험 변경\n  Node: {want}\n  Rust: {actual}"));
                }
            }
            (true, Err(error)) => failures.push(format!("[{name}] 시험 변경: Node는 읽었는데 Rust는 오류: {}", message_of(&error))),
            (false, Ok(entries)) => failures.push(format!("[{name}] 시험 변경: Node는 오류인데 Rust는 읽었다: {} 항목", entries.len())),
            (false, Err(error)) => {
                let message = message_of(&error);
                if let Some(needle) = message_has {
                    if !message.contains(needle) {
                        failures.push(format!("[{name}] 시험 변경 오류 글에 `{needle}`가 없다: {message}"));
                    }
                }
            }
        }

        // 바뀐 파일 목록. 위험한 설정에서는 Node가 설정을 보지 않고 읽지만 Rust는 멈춘다(Node와 일부러 다르다)
        let got = pending_changes(&mut repo).await;
        if dangerous {
            match got {
                Err(error) if message_of(&error).contains("Git 설정") => {}
                other => failures.push(format!("[{name}] 목록: 위험한 설정은 오류여야 한다: {other:?}")),
            }
        } else {
            match (&expected["pendingChanges"]["ok"].as_bool().unwrap(), got) {
                (true, Ok(list)) => {
                    let (actual, want) = (sorted_changes(list), sorted_expected_changes(&expected["pendingChanges"]["value"]));
                    if actual != want {
                        failures.push(format!("[{name}] 목록\n  Node: {want}\n  Rust: {actual}"));
                    }
                }
                (true, Err(error)) => failures.push(format!("[{name}] 목록: Node는 읽었는데 Rust는 오류: {}", message_of(&error))),
                (false, Ok(list)) => failures.push(format!("[{name}] 목록: Node는 오류인데 Rust는 읽었다: {} 항목", list.len())),
                (false, Err(error)) => {
                    let message = message_of(&error);
                    if let Some(needle) = message_has {
                        if !message.contains(needle) {
                            failures.push(format!("[{name}] 목록 오류 글에 `{needle}`가 없다: {message}"));
                        }
                    }
                }
            }
        }

        // 변경 전 기준
        let snapshot = baseline_value(baseline_from_checkpoints(&mut repo, sha.as_deref()).await);
        let want = if dangerous { json!({ "kind": "unknown", "reason": "setup-failed" }) } else { sorted_expected_baseline(&expected["baseline"]) };
        if snapshot != want {
            failures.push(format!("[{name}] 변경 전 기준\n  Node: {want}\n  Rust: {snapshot}"));
        }
        let _ = Command::new("chmod").args(["-R", "u+rwX"]).arg(&root).status();
    }
    assert_eq!(leftover("b-studio-test-diff-"), before_test_diff, "시험 변경 읽기의 임시 폴더가 남았다");
    assert_eq!(leftover("b-studio-index-flag-"), before_index_flag, "숨은 인덱스 확인의 임시 폴더가 남았다");
    assert!(failures.is_empty(), "{}개 어긋남:\n{}", failures.len(), failures.join("\n"));
}

// ── Node와 일부러 다른 것, Node에 없는 시험 ───────────────────────────────

async fn plain_repo(name: &str) -> (tempfile::TempDir, PathBuf, Repo) {
    world_home();
    let dir = tempfile::Builder::new().prefix(name).tempdir().unwrap();
    let root = dir.path().join("p");
    std::fs::create_dir_all(&root).unwrap();
    git(&root, &["init", "-q", "-b", "main"]).unwrap();
    git(&root, &["config", "core.ignorecase", "false"]).unwrap();
    git(&root, &["config", "core.precomposeunicode", "false"]).unwrap();
    std::fs::write(root.join("README.md"), "# demo\n").unwrap();
    std::fs::write(root.join("a.test.ts"), "it('a', () => { expect(1).toBe(1); });\n").unwrap();
    init_checkpoint("git", root.to_str().unwrap(), None, &Author::default_author(), false, "세션 시작", None).await.unwrap();
    let repo = repo_at(&root, None);
    (dir, root, repo)
}

#[tokio::test]
async fn 읽지_못하면_빈_목록이_아니라_오류다() {
    let _serial = SERIAL.lock().await;
    world_home();
    // HEAD가 없는 저장소(커밋 없음)와 저장소가 아닌 폴더
    let broken = tempfile::Builder::new().prefix("ccbroken-").tempdir().unwrap();
    let mut repo = repo_at(broken.path(), None);
    assert!(pending_test_changes(&mut repo).await.is_err(), "저장소가 아닌 폴더에서 빈 목록을 냈다");
    assert!(pending_changes(&mut repo).await.is_err(), "저장소가 아닌 폴더에서 빈 목록을 냈다");
    assert_eq!(baseline_from_checkpoints(&mut repo, Some("0123456789abcdef0123456789abcdef01234567")).await, BaselineSnapshot::Unknown(jangseung_io::checkpoint_changes::BaselineReason::SetupFailed));
    // 중첩 저장소가 생기면 시험 변경도 목록도 오류다(변경 없음이 아니다)
    let (_dir, root, mut repo) = plain_repo("ccnested-").await;
    std::fs::create_dir_all(root.join("inner/.git")).unwrap();
    std::fs::write(root.join("inner/.git/HEAD"), "ref: refs/heads/main\n").unwrap();
    assert!(pending_test_changes(&mut repo).await.is_err());
    assert!(pending_changes(&mut repo).await.is_err());
    assert!(matches!(baseline_from_checkpoints(&mut repo, Some(&git(&root, &["rev-parse", "HEAD"]).unwrap().trim().to_owned())).await, BaselineSnapshot::Unknown(_)));
}

#[tokio::test]
async fn 위험한_저장소_설정이면_git을_부르기_전에_멈춘다() {
    let _serial = SERIAL.lock().await;
    let (dir, root, mut repo) = plain_repo("ccsafe-").await;
    let marker = dir.path().join("FILTER-RAN");
    let marker_fsmonitor = dir.path().join("FSMONITOR-RAN");
    std::fs::write(root.join(".gitattributes"), "*.ts filter=evil\n").unwrap();
    git(&root, &["config", "filter.evil.clean", &format!("touch '{}'; cat", marker.display())]).unwrap();
    git(&root, &["config", "core.fsmonitor", &format!("touch '{}'; echo", marker_fsmonitor.display())]).unwrap();
    std::fs::write(root.join("a.test.ts"), "it.skip('a', () => {});\n").unwrap();
    let sha = git(&root, &["rev-parse", "HEAD"]).unwrap().trim().to_owned();
    let before = leftover("b-studio-test-diff-");
    match pending_test_changes(&mut repo).await {
        Err(Fail::Checkpoint(message)) => assert!(js::well_formed_from_encoded(&message).contains("Git 설정"), "{message}"),
        other => panic!("시험 변경: 위험한 설정에서 멈추지 않았다: {other:?}"),
    }
    match pending_changes(&mut repo).await {
        Err(Fail::Checkpoint(message)) => assert!(js::well_formed_from_encoded(&message).contains("Git 설정"), "{message}"),
        other => panic!("목록: 위험한 설정에서 멈추지 않았다: {other:?}"),
    }
    // 목록을 못 읽으면 변경 전 기준은 `ok`가 아니라 `unknown`이다
    assert!(matches!(baseline_from_checkpoints(&mut repo, Some(&sha)).await, BaselineSnapshot::Unknown(_)));
    assert!(!marker.exists(), "필터 명령이 돌았다");
    assert!(!marker_fsmonitor.exists(), "fsmonitor 명령이 돌았다");
    assert_eq!(leftover("b-studio-test-diff-"), before, "임시 폴더가 남았다");
}

/// 진짜 인덱스에만 있고 HEAD에는 없는 경로(`git add`로 올린 새 시험 파일)가 있는 폴더가 읽히지 않으면(`lstat` 오류) 그 파일은 어떤 것도 보지 못한 채 커밋에 들어간다.
/// Node는 `lstat`이 어떤 이유로 실패하든 "없음"으로 건너뛴다. Rust는 "없음"(ENOENT·ENOTDIR)만 건너뛰고 그 밖의 오류는 읽지 못한 것으로 오류를 낸다
#[tokio::test]
async fn 스테이징만_된_경로를_확인하지_못하면_건너뛰지_않고_오류다() {
    if is_root() {
        return;
    }
    let _serial = SERIAL.lock().await;
    let (_dir, root, mut repo) = plain_repo("cclstat-").await;
    std::fs::create_dir_all(root.join("sealed")).unwrap();
    std::fs::write(root.join("sealed/new.test.ts"), "it.skip('s', () => {});\n").unwrap();
    git(&root, &["add", "sealed/new.test.ts"]).unwrap();
    std::fs::set_permissions(root.join("sealed"), std::fs::Permissions::from_mode(0)).unwrap();
    let before = leftover("b-studio-test-diff-");
    let result = pending_test_changes(&mut repo).await;
    std::fs::set_permissions(root.join("sealed"), std::fs::Permissions::from_mode(0o755)).unwrap();
    assert!(result.is_err(), "읽을 수 없는 폴더의 스테이징된 새 시험 파일을 건너뛰고 읽었다: {result:?}");
    assert_eq!(leftover("b-studio-test-diff-"), before, "오류에도 임시 폴더는 지워야 한다");
}

#[tokio::test]
async fn 읽는_도중_성공하든_실패하든_임시_폴더는_남지_않는다() {
    let _serial = SERIAL.lock().await;
    let (_dir, root, mut repo) = plain_repo("ccscratch-").await;
    let before = leftover("b-studio-test-diff-");
    std::fs::write(root.join("a.test.ts"), "it.skip('a', () => {});\n").unwrap();
    let entries = pending_test_changes(&mut repo).await.unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(leftover("b-studio-test-diff-"), before, "성공한 뒤 임시 폴더가 남았다");
    // 시험 파일이 너무 많아 끝에서 던지는 경우
    for index in 0..301 {
        std::fs::write(root.join(format!("bulk{index:03}.test.ts")), "x\n").unwrap();
    }
    assert!(matches!(pending_test_changes(&mut repo).await, Err(Fail::Checkpoint(message)) if message.contains("너무 많습니다")));
    assert_eq!(leftover("b-studio-test-diff-"), before, "상한 오류 뒤 임시 폴더가 남았다");
}

#[tokio::test]
async fn 진짜_인덱스와_작업_트리를_바꾸지_않고_진짜_저장소에_객체를_남기지_않는다() {
    let _serial = SERIAL.lock().await;
    let (_dir, root, mut repo) = plain_repo("ccreadonly-").await;
    std::fs::write(root.join("a.test.ts"), "it.skip('unique-content-1f3a9c', () => {});\n").unwrap();
    std::fs::write(root.join("new.test.ts"), "it.skip('unique-content-77b2d0', () => {});\n").unwrap();
    let objects_before = git(&root, &["count-objects", "-v"]).unwrap();
    let index_before = std::fs::read(root.join(".git/index")).unwrap();
    let status_before = git(&root, &["status", "--porcelain=v1", "-z"]).unwrap();
    assert_eq!(pending_test_changes(&mut repo).await.unwrap().len(), 2);
    assert_eq!(std::fs::read(root.join(".git/index")).unwrap(), index_before, "진짜 인덱스가 바뀌었다");
    assert_eq!(git(&root, &["status", "--porcelain=v1", "-z"]).unwrap(), status_before);
    assert_eq!(git(&root, &["count-objects", "-v"]).unwrap(), objects_before, "검증 전의 내용이 진짜 저장소에 객체로 남았다");
}

#[tokio::test]
async fn 변경_전_기준은_상한과_모르는_체크포인트를_unknown으로_돌려준다() {
    let _serial = SERIAL.lock().await;
    let (_dir, root, mut repo) = plain_repo("ccbaseline-").await;
    let sha = git(&root, &["rev-parse", "HEAD"]).unwrap().trim().to_owned();
    // 체크포인트가 없다(빈 글자도 같다)
    assert_eq!(baseline_from_checkpoints(&mut repo, None).await, BaselineSnapshot::Unknown(jangseung_io::checkpoint_changes::BaselineReason::NoBaseline));
    assert_eq!(baseline_from_checkpoints(&mut repo, Some("")).await, BaselineSnapshot::Unknown(jangseung_io::checkpoint_changes::BaselineReason::NoBaseline));
    // 16진수가 아닌 값은 git 인자(옵션·rev 식)로 읽히지 않게 닫는다
    for bad in ["--output=/tmp/x", "HEAD", "main", &format!("{sha}:README.md"), "zz"] {
        assert_eq!(baseline_from_checkpoints(&mut repo, Some(bad)).await, BaselineSnapshot::Unknown(jangseung_io::checkpoint_changes::BaselineReason::SetupFailed), "{bad}");
    }
    // 바이트 상한(256KiB): 합이 상한과 같으면 되고 하나 더하면 안 된다. 바뀐 파일이 아니라 체크포인트의 내용 크기를 센다
    std::fs::write(root.join("big1.txt"), vec![b'a'; 128 * 1024]).unwrap();
    std::fs::write(root.join("big2.txt"), vec![b'b'; 128 * 1024]).unwrap();
    git(&root, &["add", "-A"]).unwrap();
    git(&root, &["commit", "-q", "-m", "큰 파일"]).unwrap();
    let sha = git(&root, &["rev-parse", "HEAD"]).unwrap().trim().to_owned();
    std::fs::write(root.join("big1.txt"), "changed\n").unwrap();
    std::fs::write(root.join("big2.txt"), "changed\n").unwrap();
    match baseline_from_checkpoints(&mut repo, Some(&sha)).await {
        BaselineSnapshot::Ok(files) => assert_eq!(files.iter().map(|f| f.content.as_ref().unwrap().len()).sum::<usize>(), 256 * 1024),
        other => panic!("상한과 같은 합은 읽어야 한다: {other:?}"),
    }
    std::fs::write(root.join("README.md"), "x\n").unwrap();
    git(&root, &["add", "-A"]).unwrap();
    git(&root, &["commit", "-q", "-m", "한 바이트 더"]).unwrap();
    // 이전 체크포인트의 README는 7바이트다: 합이 256KiB를 넘는다
    std::fs::write(root.join("big1.txt"), "again\n").unwrap();
    std::fs::write(root.join("big2.txt"), "again\n").unwrap();
    std::fs::write(root.join("README.md"), "y\n").unwrap();
    let head = git(&root, &["rev-parse", "HEAD"]).unwrap().trim().to_owned();
    git(&root, &["commit", "-q", "--allow-empty", "-m", "빈"]).unwrap();
    let _ = head;
    match baseline_from_checkpoints(&mut repo, Some(&sha)).await {
        BaselineSnapshot::Unknown(reason) => assert_eq!(reason, jangseung_io::checkpoint_changes::BaselineReason::TooLarge),
        other => panic!("상한을 넘는 합은 too-large여야 한다: {other:?}"),
    }
}

#[tokio::test]
async fn 파일_하나가_상한을_넘으면_내용을_읽기_전에_too_large다() {
    let _serial = SERIAL.lock().await;
    let (_dir, root, mut repo) = plain_repo("ccbig-").await;
    std::fs::write(root.join("huge.bin"), vec![b'h'; 300 * 1024]).unwrap();
    git(&root, &["add", "-A"]).unwrap();
    git(&root, &["commit", "-q", "-m", "큰 파일"]).unwrap();
    let sha = git(&root, &["rev-parse", "HEAD"]).unwrap().trim().to_owned();
    std::fs::write(root.join("huge.bin"), "small\n").unwrap();
    assert_eq!(baseline_from_checkpoints(&mut repo, Some(&sha)).await, BaselineSnapshot::Unknown(jangseung_io::checkpoint_changes::BaselineReason::TooLarge));
}

#[tokio::test]
async fn 시험_설정_파일이_1mb를_넘으면_끝까지_읽지_못한_것으로_오류다() {
    let _serial = SERIAL.lock().await;
    let (_dir, root, mut repo) = plain_repo("ccconfig-").await;
    let filler = "x".repeat(1_000_100);
    std::fs::write(root.join("package.json"), format!("{{\"scripts\":{{\"test\":\"vitest\"}},\"pad\":\"{filler}\"}}\n")).unwrap();
    match pending_test_changes(&mut repo).await {
        Err(Fail::Checkpoint(message)) => assert!(message.contains("너무 커서"), "{message}"),
        other => panic!("상한을 넘는 설정 파일을 읽었다: {other:?}"),
    }
    // 상한 안이면 읽는다
    std::fs::write(root.join("package.json"), "{\"scripts\":{\"test\":\"vitest\"}}\n").unwrap();
    assert_eq!(pending_test_changes(&mut repo).await.unwrap().len(), 1);
}

// ── 커밋 보안 검토 지적(이름 바꾸기·복사 찾기가 스테이징만 된 새 경로를 가린다) ─────────────

const BIG_TEST: &str = "import { it, expect } from 'vitest';\nit('one', () => { expect(1).toBe(1); });\nit('two', () => { expect(2).toBe(2); });\nit('three', () => { expect(3).toBe(3); });\nit('four', () => { expect(4).toBe(4); });\nit('five', () => { expect(5).toBe(5); });\nit('six', () => { expect(6).toBe(6); });\nit('seven', () => { expect(7).toBe(7); });\n";

/// 추적하던 시험 파일 X를 지우고, 비슷한 내용의 무시 대상 파일 Y(`it.skip` 포함)를 `git add -f`로 올린다. 진짜 인덱스의 차이는 `R X→Y`(또는 복사 `C`)가 되어
/// `--diff-filter=A` 목록에서 Y가 빠지고, 임시 인덱스에 Y가 더해지지 않으면 시험 약화 검사는 X의 삭제만 본다. 체크포인트 커밋은 진짜 인덱스를 쓰므로 Y가 들어간다.
/// 저장소 설정 `diff.renames`가 무엇이든 Y를 읽어야 한다
async fn staged_y_is_read(setting: &str, copy_instead_of_rename: bool) {
    let (_dir, root, mut repo) = plain_repo("ccrenames-").await;
    std::fs::write(root.join("big.test.ts"), BIG_TEST).unwrap();
    git(&root, &["add", "-A"]).unwrap();
    git(&root, &["commit", "-q", "-m", "큰 시험"]).unwrap();
    git(&root, &["config", "diff.renames", setting]).unwrap();
    std::fs::write(root.join(".gitignore"), "ign.test.ts\n").unwrap();
    std::fs::write(root.join("ign.test.ts"), format!("{BIG_TEST}it.skip('weak', () => {{}});\n")).unwrap();
    if copy_instead_of_rename {
        // 복사: X는 남고 내용이 바뀐다(복사 찾기는 같은 차이에서 바뀐 파일만 원본으로 본다)
        std::fs::write(root.join("big.test.ts"), format!("{BIG_TEST}// edited\n")).unwrap();
        git(&root, &["add", "big.test.ts"]).unwrap();
    } else {
        git(&root, &["rm", "-q", "big.test.ts"]).unwrap();
    }
    git(&root, &["add", "-f", "ign.test.ts"]).unwrap();
    // 진짜 인덱스의 차이가 정말 이름 바꾸기·복사로 읽히는지 먼저 본다(시험 전제). `false`면 읽히지 않는다
    let real = git(&root, &["diff", "--cached", "--name-status", "HEAD"]).unwrap();
    let expected_letter = match (copy_instead_of_rename, setting) {
        (false, "true" | "copies") => Some('R'),
        (true, "copies") => Some('C'),
        _ => None,
    };
    if let Some(letter) = expected_letter {
        assert!(real.lines().any(|line| line.starts_with(letter)), "전제가 어긋났다({setting}): {real}");
    }
    let entries = pending_test_changes(&mut repo).await.unwrap_or_else(|error| panic!("{setting}: {error:?}"));
    let ign = entries.iter().find(|entry| entry.path == "ign.test.ts").unwrap_or_else(|| panic!("{setting}: 스테이징만 된 Y를 읽지 못했다: {:?}", entries.iter().map(|e| (e.status, e.path.clone())).collect::<Vec<_>>()));
    let added = ign.added.as_ref().expect("더해진 줄을 읽어야 한다");
    assert!(added.iter().any(|line| line.contains("it.skip")), "{setting}: Y의 건너뛰기 표시를 읽지 못했다: {added:?}");
}

#[tokio::test]
async fn 이름_바꾸기_찾기에_가려진_스테이징만_된_새_시험_파일도_읽는다() {
    let _serial = SERIAL.lock().await;
    for setting in ["true", "false", "copies"] {
        staged_y_is_read(setting, false).await;
    }
}

#[tokio::test]
async fn 복사_찾기에_가려진_스테이징만_된_새_시험_파일도_읽는다() {
    let _serial = SERIAL.lock().await;
    for setting in ["true", "false", "copies"] {
        staged_y_is_read(setting, true).await;
    }
}

// ── 커밋 보안 검토 지적(진짜 인덱스의 스테이징된 삭제를 임시 인덱스가 옮기지 않는다) ─────────

/// 추적하던 시험 파일 X를 `git rm --cached`하고 작업 폴더에는 남긴 채 무시 목록에 넣는다. 체크포인트 커밋(진짜 인덱스 + `add -A`)에서는 X가 빠지지만
/// HEAD에서 새로 만든 임시 인덱스는 X를 추적 중으로 보고 `add -A`가 작업 폴더의 내용을 그대로 읽어 "바뀐 것 없음"이 된다
#[tokio::test]
async fn 스테이징된_삭제는_무시_목록에_넣은_파일도_삭제로_읽는다() {
    let _serial = SERIAL.lock().await;
    let (_dir, root, mut repo) = plain_repo("ccstagedrm-").await;
    std::fs::write(root.join("big.test.ts"), BIG_TEST).unwrap();
    git(&root, &["add", "-A"]).unwrap();
    git(&root, &["commit", "-q", "-m", "큰 시험"]).unwrap();
    git(&root, &["rm", "-q", "--cached", "big.test.ts"]).unwrap();
    std::fs::write(root.join(".gitignore"), "big.test.ts\n").unwrap();
    assert!(root.join("big.test.ts").exists(), "전제: 작업 폴더에는 남아 있다");
    let entries = pending_test_changes(&mut repo).await.unwrap();
    let shown: Vec<(char, String)> = entries.iter().map(|e| (e.status, e.path.clone())).collect();
    assert!(entries.iter().any(|e| e.status == 'D' && e.path == "big.test.ts"), "스테이징된 삭제를 읽지 못했다: {shown:?}");
    // 지운 시험 파일을 허용 없이 지운 것으로 판정한다
    let check = jangseung_guard::test_weakening::review_test_changes(&entries, false, None);
    assert!(check.is_some_and(|check| !check.ok), "허용 없이 지운 시험 파일이 통과했다");
}

/// 무시하지 않은 경우: `git rm --cached` 뒤 파일이 작업 폴더에 남아 있으면 `add -A`가 다시 더하므로 커밋도 바뀐 것이 없다(진짜 커밋과 같다)
#[tokio::test]
async fn 스테이징된_삭제가_무시되지_않은_파일이면_변경_없음이다() {
    let _serial = SERIAL.lock().await;
    let (_dir, root, mut repo) = plain_repo("ccstagedrm2-").await;
    std::fs::write(root.join("big.test.ts"), BIG_TEST).unwrap();
    git(&root, &["add", "-A"]).unwrap();
    git(&root, &["commit", "-q", "-m", "큰 시험"]).unwrap();
    git(&root, &["rm", "-q", "--cached", "big.test.ts"]).unwrap();
    let entries = pending_test_changes(&mut repo).await.unwrap();
    assert!(entries.iter().all(|e| e.path != "big.test.ts"), "다시 더해질 파일을 바뀐 것으로 읽었다: {:?}", entries.iter().map(|e| (e.status, e.path.clone())).collect::<Vec<_>>());
    // 진짜 커밋이 같은 결과를 내는지: 인덱스 + `add -A` 뒤 HEAD와 견준다
    git(&root, &["add", "-A"]).unwrap();
    assert_eq!(git(&root, &["diff", "--cached", "--name-only", "HEAD"]).unwrap().trim(), "", "전제: 진짜 커밋도 바뀐 것이 없다");
}

/// 스테이징된 삭제와 이름 바꾸기처럼 보이는 새 무시 파일이 함께 있어도 둘 다 읽는다(`--no-renames`로 삭제 목록을 읽는다)
#[tokio::test]
async fn 스테이징된_삭제와_비슷한_새_무시_파일이_함께_있어도_둘_다_읽는다() {
    let _serial = SERIAL.lock().await;
    let (_dir, root, mut repo) = plain_repo("ccstagedrm3-").await;
    std::fs::write(root.join("big.test.ts"), BIG_TEST).unwrap();
    git(&root, &["add", "-A"]).unwrap();
    git(&root, &["commit", "-q", "-m", "큰 시험"]).unwrap();
    git(&root, &["config", "diff.renames", "true"]).unwrap();
    std::fs::write(root.join(".gitignore"), "big.test.ts\nign.test.ts\n").unwrap();
    std::fs::write(root.join("ign.test.ts"), format!("{BIG_TEST}it.skip('weak', () => {{}});\n")).unwrap();
    git(&root, &["rm", "-q", "--cached", "big.test.ts"]).unwrap();
    git(&root, &["add", "-f", "ign.test.ts"]).unwrap();
    let entries = pending_test_changes(&mut repo).await.unwrap();
    let shown: Vec<(char, String)> = entries.iter().map(|e| (e.status, e.path.clone())).collect();
    // 임시 인덱스의 최종 차이는 이름 바꾸기 짝(`R big→ign`)으로 읽힌다: 옮긴 곳의 건너뛰기 표시를 읽어야 한다
    let ign = entries.iter().find(|e| e.path == "ign.test.ts").unwrap_or_else(|| panic!("새 무시 파일을 읽지 못했다: {shown:?}"));
    assert!(ign.added.as_ref().is_some_and(|added| added.iter().any(|line| line.contains("it.skip"))), "{shown:?}");
    // 지운 X는 이름 바꾸기 짝으로 읽혀야 한다(삭제가 임시 인덱스에 옮겨졌다는 뜻이다. 옮기지 못하면 X가 남아 `A`로만 읽힌다)
    assert_eq!((ign.status, ign.from.as_deref()), ('R', Some("big.test.ts")), "{shown:?}");
}

/// 같은 꼴 점검: 약한 내용을 스테이징하고(`git add`) 숨은 인덱스 표시를 건 뒤 작업 폴더를 원래대로 되돌린다. 진짜 커밋의 `add -A`는 표시가 걸린 경로를 읽지 않아
/// 스테이징된 약한 내용을 담는다. 시험 변경은 "바뀐 것 없음"으로 접으면 안 되고 읽거나 오류여야 한다
#[tokio::test]
async fn 표시가_걸린_경로에_스테이징된_약한_내용은_변경_없음으로_접지_않는다() {
    let _serial = SERIAL.lock().await;
    for flag in ["--skip-worktree", "--assume-unchanged"] {
        let (_dir, root, mut repo) = plain_repo("ccflagstaged-").await;
        std::fs::write(root.join("big.test.ts"), BIG_TEST).unwrap();
        git(&root, &["add", "-A"]).unwrap();
        git(&root, &["commit", "-q", "-m", "큰 시험"]).unwrap();
        std::fs::write(root.join("big.test.ts"), format!("{BIG_TEST}it.skip('weak', () => {{}});\n")).unwrap();
        git(&root, &["add", "big.test.ts"]).unwrap();
        git(&root, &["update-index", flag, "big.test.ts"]).unwrap();
        std::fs::write(root.join("big.test.ts"), BIG_TEST).unwrap();
        // 전제: 진짜 커밋이 담을 내용에 건너뛰기가 있다(표시가 걸린 경로는 `add -A`가 읽지 않는다)
        git(&root, &["add", "-A"]).unwrap();
        assert!(git(&root, &["diff", "--cached", "HEAD"]).unwrap().contains("it.skip"), "전제가 어긋났다({flag})");
        match pending_test_changes(&mut repo).await {
            Err(_) => {}
            Ok(entries) => {
                let weak = entries.iter().any(|e| e.path == "big.test.ts" && e.added.as_ref().is_some_and(|a| a.iter().any(|l| l.contains("it.skip"))));
                assert!(weak, "{flag}: 스테이징된 약한 내용을 놓쳤다: {:?}", entries.iter().map(|e| (e.status, e.path.clone())).collect::<Vec<_>>());
            }
        }
    }
}
