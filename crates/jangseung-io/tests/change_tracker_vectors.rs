//! 변경 추적기(`jangseung_io::change_tracker`, H4b, #1615, ADR-284)의 차등 시험.
//! 기대값은 진짜 TS `ChangeTracker`와 진짜 TS `Workspace`가 같은 단계에서 낸 값이다(`vectors/change-tracker-vectors.json`, 생성기 `vectors/gen-change-tracker-vectors.ts`).
//! `pendingFiles`와 `fingerprint`는 대본이다. 단계마다 `sync`의 `changed`·`rejected`(또는 던진 글), `tracked`, 작업 공간의 바뀐 표와 버전, 두 대본을 부른 횟수가 같아야 한다.
//! 사례마다 `tolerate_existing`을 참과 거짓으로 돈다. 임시 폴더만 쓴다. docker·git·모델·네트워크를 쓰지 않는다.
#![cfg(unix)]

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::sync::{Arc, Mutex};

use jangseung_guard::js;
use jangseung_io::change_tracker::{ChangeTracker, Fingerprinter, PendingFiles, TrackerOptions};
use jangseung_io::workspace_state::{OutsideSyncSource, Workspace};
use serde_json::{json, Value};

const VECTORS: &str = include_str!("vectors/change-tracker-vectors.json");

struct Scripts {
    pending: Result<Vec<String>, String>,
    prints: Result<BTreeMap<String, String>, String>,
    pending_calls: u64,
    fingerprint_calls: u64,
    last_fingerprint_args: Option<Vec<String>>,
}

fn strings(value: &Value) -> Vec<String> {
    value.as_array().unwrap().iter().map(|v| v.as_str().unwrap().to_owned()).collect()
}

fn pending_from(value: &Value) -> Result<Vec<String>, String> {
    match value.get("throws") {
        Some(message) => Err(message.as_str().unwrap().to_owned()),
        None => Ok(strings(value)),
    }
}

fn prints_from(value: &Value) -> Result<BTreeMap<String, String>, String> {
    match value.get("throws") {
        Some(message) => Err(message.as_str().unwrap().to_owned()),
        None => Ok(value.as_object().unwrap().iter().map(|(k, v)| (k.clone(), v.as_str().unwrap().to_owned())).collect()),
    }
}

fn set_script(scripts: &Mutex<Scripts>, step: &Value) {
    let mut scripts = scripts.lock().unwrap();
    if let Some(pending) = step.get("pending") {
        scripts.pending = pending_from(pending);
    }
    if let Some(prints) = step.get("prints") {
        scripts.prints = prints_from(prints);
    }
}

fn utf16_sorted(mut items: Vec<(String, String)>) -> Vec<(String, String)> {
    items.sort_by(|a, b| js::cmp_utf16(&a.0, &b.0));
    items
}

async fn run_fixture(fixture: &Value, tmp: &Path) -> Vec<Value> {
    let root = tmp.join("project");
    fs::create_dir_all(&root).unwrap();
    let root = fs::canonicalize(&root).unwrap();
    let ws = Arc::new(Workspace::new(&root));
    let scripts = Arc::new(Mutex::new(Scripts { pending: Ok(vec![]), prints: Ok(BTreeMap::new()), pending_calls: 0, fingerprint_calls: 0, last_fingerprint_args: None }));
    let pending: PendingFiles = {
        let scripts = scripts.clone();
        Arc::new(move || {
            let result = {
                let mut scripts = scripts.lock().unwrap();
                scripts.pending_calls += 1;
                scripts.pending.clone()
            };
            Box::pin(async move { result })
        })
    };
    let fingerprint: Fingerprinter = {
        let scripts = scripts.clone();
        Arc::new(move |files: Vec<String>| {
            let result = {
                let mut scripts = scripts.lock().unwrap();
                scripts.fingerprint_calls += 1;
                scripts.last_fingerprint_args = Some(files);
                scripts.prints.clone()
            };
            Box::pin(async move { result })
        })
    };
    let tracker = Arc::new(ChangeTracker::new(ws.clone(), pending, TrackerOptions { tolerate_existing: fixture["tolerateExisting"].as_bool().unwrap(), fingerprint }));
    let mut results = Vec::new();
    for step in fixture["steps"].as_array().unwrap() {
        let mut result = json!({});
        match step["op"].as_str().unwrap() {
            "script" => set_script(&scripts, step),
            "sync" => {
                set_script(&scripts, step);
                result = match tracker.sync().await {
                    Ok(outcome) => json!({ "changed": outcome.changed, "rejected": outcome.rejected }),
                    Err(message) => json!({ "error": message }),
                };
            }
            "wire" => {
                let source: Arc<dyn OutsideSyncSource> = tracker.clone();
                ws.use_outside_sync(Arc::downgrade(&source));
            }
            "watch" => ws.watch_protected_paths(strings(&step["rules"])),
            "write" => {
                let abs = root.join(step["path"].as_str().unwrap());
                fs::create_dir_all(abs.parent().unwrap()).unwrap();
                fs::write(abs, step["content"].as_str().unwrap()).unwrap();
            }
            "pin" => ws.pin_before_write(step["file"].as_str().unwrap()).await,
            "restored" => result = json!({ "restored": ws.restored_protected_files(&strings(&step["files"])) }),
            "track" => {
                if let Err(error) = ws.track_external_changes(&strings(&step["files"])) {
                    result = json!({ "error": error.to_string() });
                }
            }
            "tracked" => {}
            other => panic!("모르는 단계: {other}"),
        }
        let tracked = utf16_sorted(tracker.tracked().into_iter().collect());
        let object = result.as_object_mut().unwrap();
        object.insert("tracked".to_owned(), json!(tracked.iter().map(|(file, print)| json!([file, print])).collect::<Vec<_>>()));
        object.insert("wsChanged".to_owned(), json!(ws.changed_files()));
        object.insert("version".to_owned(), json!(ws.version()));
        let scripts = scripts.lock().unwrap();
        object.insert("pendingCalls".to_owned(), json!(scripts.pending_calls));
        object.insert("fingerprintCalls".to_owned(), json!(scripts.fingerprint_calls));
        object.insert("lastFingerprintArgs".to_owned(), json!(scripts.last_fingerprint_args));
        results.push(result);
    }
    results
}

#[tokio::test(flavor = "multi_thread")]
async fn 진짜_ts_추적기와_단계마다_같다() {
    let vectors: Value = serde_json::from_str(VECTORS).expect("벡터는 올바른 JSON이다");
    let fixtures = vectors.as_array().unwrap();
    assert!(fixtures.len() >= 40, "사례가 빠졌다: {}", fixtures.len());
    let mut steps_total = 0;
    let mut modes = (0, 0);
    for fixture in fixtures {
        let tmp = tempfile::tempdir().unwrap();
        let name = fixture["name"].as_str().unwrap();
        if fixture["tolerateExisting"].as_bool().unwrap() {
            modes.0 += 1;
        } else {
            modes.1 += 1;
        }
        let got = run_fixture(fixture, tmp.path()).await;
        let want = fixture["results"].as_array().unwrap();
        assert_eq!(got.len(), want.len(), "{name}: 단계 수");
        for (index, (got, want)) in got.iter().zip(want).enumerate() {
            assert_eq!(got, want, "{name} 단계 {index}: {}", fixture["steps"][index]);
        }
        steps_total += got.len();
    }
    assert_eq!(modes.0, modes.1, "봐주기 참/거짓을 같은 사례로 둘 다 돌아야 한다");
    assert!(steps_total >= 200, "단계가 빠졌다: {steps_total}");
}
