//! 체크포인트 변경 크기 세기(`jangseung_io::change_size`·`checkpoint_changes::change_numstat`, H6d-3a, ADR-321)의 차등 시험.
//! 진짜 TS(`measureChangeSize`·`changeSizeView`·`changeSizeNotice`·`stripEscapes`·`cleanDraftText`·`CheckpointStore.changeNumstat`)가 낸 값
//! (`vectors/change-size-vectors.json`, 생성기 `vectors/gen-change-size-vectors.ts`)과 Rust의 값을 견준다.
//! 제어·방향 문자 정리는 규칙 목록을 베끼지 않고 **모든 코드 포인트**에 돌려 본 결과(지워지는 구간 목록)와 견준다.
//!
//! 임시 폴더만 쓴다. HOME·git 전역 설정은 임시 폴더로 바꾼다. 원격·docker·실제 CLI·3000번 포트를 쓰지 않는다. 기계에 달린 값(임시 경로·sha·시각)은 견주지 않는다.
#![cfg(unix)]

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Once;

use base64::Engine;
use jangseung_io::change_size::{change_size_notice, change_size_view, clean_draft_text, measure_change_size, strip_escapes, ChangeSize, ChangeSizeView};
use jangseung_io::checkpoint_changes::change_numstat;
use jangseung_io::checkpoint_remote::Repo;
use serde_json::{json, Value};

const VECTORS: &str = include_str!("vectors/change-size-vectors.json");

static WORLD: Once = Once::new();
static WORLD_HOME: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

/// 이 시험 프로세스의 세계를 임시 폴더로 바꾼다: HOME과 git 전역 설정을 임시 폴더로, `GIT_*`는 모두 지운다
fn world_home() -> &'static Path {
    WORLD.call_once(|| {
        let home = tempfile::Builder::new().prefix("cstest-home-").tempdir().expect("임시 HOME").keep();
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

fn repo_at(root: &Path) -> Repo {
    Repo { root: root.to_str().unwrap().to_owned(), git_bin: "git".to_owned(), git_dir: None, start: None, subdir: None, hook: None, author_email: None, author_name: None, has_excluded_files: false }
}

fn size_json(size: &Option<ChangeSize>) -> Value {
    match size {
        None => Value::Null,
        Some(size) => {
            let mut out = serde_json::Map::new();
            out.insert("files".into(), json!(size.files));
            out.insert("lines".into(), json!(size.lines));
            if let Some(top) = &size.top {
                out.insert("top".into(), json!(top));
            }
            Value::Object(out)
        }
    }
}

fn view_json(view: &Option<ChangeSizeView>) -> Value {
    match view {
        None => Value::Null,
        Some(view) => {
            let mut out = serde_json::Map::new();
            out.insert("sha".into(), json!(view.sha));
            out.insert("files".into(), json!(view.files));
            out.insert("lines".into(), json!(view.lines));
            if let Some(top) = &view.top {
                out.insert("top".into(), json!(top));
            }
            Value::Object(out)
        }
    }
}

fn size_of(value: &Value) -> ChangeSize {
    ChangeSize { files: value["files"].as_u64().unwrap(), lines: value["lines"].as_u64().unwrap(), top: value.get("top").and_then(Value::as_str).map(str::to_owned) }
}

fn vectors() -> Value {
    serde_json::from_str(VECTORS).unwrap()
}

#[test]
fn 크기_세기가_진짜_ts와_같다() {
    let vectors = vectors();
    let cases = vectors["measure"].as_array().unwrap();
    assert!(cases.len() >= 40, "벡터가 비었습니다");
    for case in cases {
        let name = case["name"].as_str().unwrap();
        let got = size_json(&measure_change_size(case["numstat"].as_str().unwrap()));
        assert_eq!(got, case["expected"], "사례 {name}");
    }
}

#[test]
fn 알릴_크기와_알림_글이_진짜_ts와_같다() {
    let vectors = vectors();
    let cases = vectors["notice"].as_array().unwrap();
    assert!(cases.len() >= 40, "벡터가 비었습니다");
    for case in cases {
        let name = case["name"].as_str().unwrap();
        let size = size_of(&case["size"]);
        let sha = case["sha"].as_str().unwrap();
        let view = change_size_view(Some(&size), sha);
        assert_eq!(view_json(&view), case["view"], "보일 값, 사례 {name}");
        match (&view, case["text"].as_str()) {
            (Some(view), Some(text)) => assert_eq!(change_size_notice(view), text, "알림 글, 사례 {name}"),
            (None, None) => {}
            other => panic!("알림 글의 있고 없음이 다릅니다, 사례 {name}: {other:?}"),
        }
        if let Some(raw) = case.get("rawText").and_then(Value::as_str) {
            // 거르지 않은 top을 그대로 알림에 넣어도 같은 글이 나와야 한다(알림이 top을 한 번 더 거른다)
            let raw_view = ChangeSizeView { sha: sha.to_owned(), files: size.files, lines: size.lines, top: size.top.clone() };
            assert_eq!(change_size_notice(&raw_view), raw, "원본 top으로 낸 알림 글, 사례 {name}");
        }
    }
}

#[test]
fn 이스케이프_지우기가_진짜_ts와_같다() {
    let vectors = vectors();
    let cases = vectors["strip"].as_array().unwrap();
    assert!(cases.len() >= 20, "벡터가 비었습니다");
    for case in cases {
        let input = case["input"].as_str().unwrap();
        assert_eq!(strip_escapes(input), case["expected"].as_str().unwrap(), "입력 {input:?}");
    }
}

#[test]
fn 제어_문자_정리가_모든_코드_포인트에서_진짜_ts와_같다() {
    let vectors = vectors();
    let expected: Vec<(u32, u32)> = vectors["cleanRanges"].as_array().unwrap().iter().map(|range| (range[0].as_u64().unwrap() as u32, range[1].as_u64().unwrap() as u32)).collect();
    assert!(!expected.is_empty());
    let mut got: Vec<(u32, u32)> = Vec::new();
    let mut open: Option<u32> = None;
    let mut last = 0u32;
    for cp in 0..=0x10FFFFu32 {
        let Some(c) = char::from_u32(cp) else {
            if let Some(start) = open.take() {
                got.push((start, last));
            }
            continue;
        };
        let removed = clean_draft_text(&c.to_string()).is_empty();
        match (removed, open) {
            (true, None) => open = Some(cp),
            (false, Some(start)) => {
                got.push((start, cp - 1));
                open = None;
            }
            _ => {}
        }
        last = cp;
    }
    if let Some(start) = open {
        got.push((start, last));
    }
    assert_eq!(got, expected);
}

/// 사례의 `steps`로 저장소를 만든다(생성기와 같은 순서·같은 명령)
fn build_repo(root: &Path, steps: &[Value]) {
    for step in steps {
        let at = |key: &str| root.join(step[key].as_str().unwrap());
        match step["op"].as_str().unwrap() {
            "write" => {
                let path = at("path");
                std::fs::create_dir_all(path.parent().unwrap()).unwrap();
                let bytes = match step.get("base64").and_then(Value::as_str) {
                    Some(text) => base64::engine::general_purpose::STANDARD.decode(text).unwrap(),
                    None => step.get("content").and_then(Value::as_str).unwrap_or("").as_bytes().to_vec(),
                };
                std::fs::write(&path, bytes).unwrap();
            }
            "rm" => {
                let _ = std::fs::remove_dir_all(at("path")).or_else(|_| std::fs::remove_file(at("path")));
            }
            "rename" => {
                std::fs::create_dir_all(at("to").parent().unwrap()).unwrap();
                std::fs::rename(at("from"), at("to")).unwrap();
            }
            "git" => {
                let args: Vec<&str> = step["args"].as_array().unwrap().iter().map(|a| a.as_str().unwrap()).collect();
                git(root, &args).unwrap_or_else(|error| panic!("git {args:?} 실패: {error}"));
            }
            other => panic!("모르는 단계 {other}"),
        }
    }
}

#[tokio::test]
async fn 진짜_저장소의_numstat과_크기가_진짜_ts와_같다() {
    let vectors = vectors();
    let cases = vectors["repo"].as_array().unwrap();
    assert!(cases.len() >= 15, "벡터가 비었습니다");
    for case in cases {
        let name = case["name"].as_str().unwrap();
        let temp = tempfile::Builder::new().prefix("cs-repo-").tempdir().unwrap();
        let root = std::fs::canonicalize(temp.path()).unwrap();
        world_home();
        build_repo(&root, case["steps"].as_array().unwrap());
        let sha = match case["ref"].as_str().unwrap() {
            "head" => git(&root, &["rev-parse", "HEAD"]).unwrap().trim().to_owned(),
            "first" => git(&root, &["rev-list", "--max-parents=0", "HEAD"]).unwrap().trim().lines().next().unwrap().to_owned(),
            _ => "0123456789abcdef0123456789abcdef01234567".to_owned(),
        };
        let expected = &case["expected"];
        let mut repo = repo_at(&root);
        let result = change_numstat(&mut repo, &sha).await;
        if expected["failed"].as_bool().unwrap() {
            assert!(result.is_err(), "사례 {name}: git이 실패해야 한다 {result:?}");
            continue;
        }
        let numstat = result.unwrap_or_else(|error| panic!("사례 {name}: {error:?}"));
        assert_eq!(numstat.as_deref(), expected["numstat"].as_str(), "numstat, 사례 {name}");
        let size = numstat.as_deref().and_then(measure_change_size);
        assert_eq!(size_json(&size), expected["size"], "크기, 사례 {name}");
        let view = size.as_ref().and_then(|size| change_size_view(Some(size), "sha-v"));
        assert_eq!(view_json(&view), expected["view"], "보일 값, 사례 {name}");
        assert_eq!(view.as_ref().map(change_size_notice).as_deref(), expected["text"].as_str(), "알림 글, 사례 {name}");
    }
}
