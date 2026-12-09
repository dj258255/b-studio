//! 작업 공간 상태(`jangseung_io::workspace_state`, H4a, #1613, ADR-283)의 차등 시험.
//! 기대값은 진짜 TS `Workspace`가 같은 단계에서 낸 값이다(`vectors/workspace-state-vectors.json`, 생성기 `vectors/gen-workspace-state-vectors.ts`).
//! 단계마다 결과(읽기 값·오류 글·바뀐 표·버전·바깥 동기화를 부른 횟수)가 같아야 한다. 임시 폴더만 쓴다. docker·git·모델·네트워크를 쓰지 않는다.
#![cfg(unix)]

use std::fs;
use std::os::unix::fs::symlink;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use jangseung_io::workspace_state::{BoxFuture, OutsideSyncSource, SnapshotRead, Workspace};
use serde_json::{json, Value};

const VECTORS: &str = include_str!("vectors/workspace-state-vectors.json");

/// 벡터의 `useOutsideSync` 대본. 부를 때마다 횟수를 올리고 대본대로 파일을 쓰거나 바뀐 표에 알리거나 던진다
struct Script {
    ws: Arc<Workspace>,
    root: PathBuf,
    script: Value,
    calls: Arc<AtomicUsize>,
}

impl OutsideSyncSource for Script {
    fn sync(&self) -> BoxFuture<Result<(), String>> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        let ws = self.ws.clone();
        let root = self.root.clone();
        let script = self.script.clone();
        Box::pin(async move {
            let kind = script["kind"].as_str().unwrap_or("");
            if kind == "throws" {
                return Err("동기화 실패".to_owned());
            }
            if kind == "change" {
                let file = script["file"].as_str().unwrap();
                fs::write(root.join(file), script["content"].as_str().unwrap()).unwrap();
                ws.track_external_changes(&[file.to_owned()]).map_err(|e| e.to_string())?;
            }
            if kind == "track" || kind == "trackThenThrow" {
                let files: Vec<String> = script["files"].as_array().unwrap().iter().map(|f| f.as_str().unwrap().to_owned()).collect();
                ws.track_external_changes(&files).map_err(|e| e.to_string())?;
            }
            if kind == "trackThenThrow" {
                return Err("동기화 실패".to_owned());
            }
            Ok(())
        })
    }
}

fn strings(value: &Value) -> Vec<String> {
    value.as_array().unwrap().iter().map(|v| v.as_str().unwrap().to_owned()).collect()
}

fn write_step(root: &Path, step: &Value) {
    let abs = root.join(step["path"].as_str().unwrap());
    fs::create_dir_all(abs.parent().unwrap()).unwrap();
    if let Some(hex) = step.get("hex").and_then(Value::as_str) {
        let bytes: Vec<u8> = (0..hex.len()).step_by(2).map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap()).collect();
        fs::write(abs, bytes).unwrap();
    } else if let Some(repeat) = step.get("repeat") {
        let count = repeat[1].as_u64().unwrap() as usize;
        fs::write(abs, repeat[0].as_str().unwrap().repeat(count)).unwrap();
    } else {
        fs::write(abs, step.get("content").and_then(Value::as_str).unwrap_or("")).unwrap();
    }
}

fn read_json(read: &SnapshotRead) -> Value {
    match read {
        SnapshotRead::Missing => json!({ "kind": "missing" }),
        SnapshotRead::Text(content) => json!({ "kind": "text", "content": content }),
        SnapshotRead::Irregular(reason) => json!({ "kind": "irregular", "reason": reason }),
    }
}

async fn run_fixture(fixture: &Value, tmp: &Path) -> Vec<Value> {
    let root = tmp.join("project");
    fs::create_dir_all(&root).unwrap();
    let root = fs::canonicalize(&root).unwrap();
    let ws = Arc::new(Workspace::new(&root));
    let calls = Arc::new(AtomicUsize::new(0));
    let mut keep: Option<Arc<Script>> = None;
    let mut results = Vec::new();
    for step in fixture["steps"].as_array().unwrap() {
        let mut result = json!({});
        match step["op"].as_str().unwrap() {
            "write" => write_step(&root, step),
            "mkdir" => fs::create_dir_all(root.join(step["path"].as_str().unwrap())).unwrap(),
            "rm" => {
                let abs = root.join(step["path"].as_str().unwrap());
                match fs::symlink_metadata(&abs) {
                    Ok(meta) if meta.is_dir() => fs::remove_dir_all(&abs).unwrap(),
                    Ok(_) => fs::remove_file(&abs).unwrap(),
                    Err(_) => {}
                }
            }
            "link" => {
                let abs = root.join(step["path"].as_str().unwrap());
                fs::create_dir_all(abs.parent().unwrap()).unwrap();
                symlink(step["target"].as_str().unwrap(), abs).unwrap();
            }
            "beginRun" => {
                let baseline = match step.get("baseline") {
                    None => None,
                    Some(Value::Null) => Some(None),
                    Some(text) => Some(Some(text.as_str().unwrap().to_owned())),
                };
                if let Err(error) = ws.begin_run(baseline) {
                    result = json!({ "error": error.to_string() });
                }
            }
            "snapshot" => match ws.snapshot_read(step["file"].as_str().unwrap()) {
                Ok(read) => result = json!({ "read": read_json(&read) }),
                Err(error) => result = json!({ "error": error.to_string() }),
            },
            "watch" => ws.watch_protected_paths(strings(&step["rules"])),
            "useOutsideSync" => {
                let script = Arc::new(Script { ws: ws.clone(), root: root.clone(), script: step["sync"].clone(), calls: calls.clone() });
                let source: Arc<dyn OutsideSyncSource> = script.clone();
                ws.use_outside_sync(Arc::downgrade(&source));
                keep = Some(script);
            }
            "pin" => ws.pin_before_write(step["file"].as_str().unwrap()).await,
            "restored" => result = json!({ "restored": ws.restored_protected_files(&strings(&step["files"])) }),
            "track" => {
                if let Err(error) = ws.track_external_changes(&strings(&step["files"])) {
                    result = json!({ "error": error.to_string() });
                }
            }
            "observe" => {
                let since: Vec<Vec<String>> = step["since"].as_array().unwrap().iter().map(|v| ws.changed_since(v.as_u64().unwrap())).collect();
                result = json!({ "files": ws.changed_files(), "version": ws.version(), "since": since });
            }
            other => panic!("모르는 단계: {other}"),
        }
        let object = result.as_object_mut().unwrap();
        object.insert("syncCalls".to_owned(), json!(calls.load(Ordering::SeqCst)));
        object.insert("version".to_owned(), json!(ws.version()));
        object.insert("changed".to_owned(), json!(ws.changed_files()));
        results.push(result);
    }
    drop(keep);
    results
}

#[tokio::test(flavor = "multi_thread")]
async fn 진짜_ts_작업_공간과_단계마다_같다() {
    let vectors: Value = serde_json::from_str(VECTORS).expect("벡터는 올바른 JSON이다");
    let fixtures = vectors.as_array().unwrap();
    assert!(fixtures.len() >= 20, "사례가 빠졌다: {}", fixtures.len());
    let mut steps_total = 0;
    for fixture in fixtures {
        let tmp = tempfile::tempdir().unwrap();
        let name = fixture["name"].as_str().unwrap();
        let got = run_fixture(fixture, tmp.path()).await;
        let want = fixture["results"].as_array().unwrap();
        assert_eq!(got.len(), want.len(), "{name}: 단계 수");
        for (index, (got, want)) in got.iter().zip(want).enumerate() {
            assert_eq!(got, want, "{name} 단계 {index}: {}", fixture["steps"][index]);
        }
        steps_total += got.len();
    }
    assert!(steps_total >= 300, "단계가 빠졌다: {steps_total}");
}
