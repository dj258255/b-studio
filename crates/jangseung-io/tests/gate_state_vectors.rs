//! 게이트 상태와 만들기(`jangseung_io::gate_state`, H4d, #1618, ADR-286)의 차등 시험.
//! 기대값은 진짜 TS `VerificationGate.create`가 가짜 샌드박스로 낸 값이다(`vectors/gate-state-vectors.json`, 생성기 `vectors/gen-gate-state-vectors.ts`).
//!
//! TS가 성공하는 사례 가운데 `closedBy`가 있는 것(계약 선언·평가 자산 선언·TS가 던진 잘못된 모양)은 Rust가 `Err`로 닫아야 한다(결정 F1, ADR-286).
//! 그 판정 조건이 Node와 같은지는 `closedBy == "contract"`가 "TS가 샌드박스 `endpoint`를 불렀다"에서 나온다는 것으로 사례마다 견준다.
//! `closedBy`가 없는 사례는 Rust도 성공해야 하고 만든 직후의 공개 필드와 만든 뒤 작업 공간 단계의 결과가 모두 같아야 한다.
//! 임시 폴더만 쓴다. docker·git·모델·네트워크를 쓰지 않는다.
#![cfg(unix)]

use std::fs;
use std::path::Path;
use std::sync::Arc;

use jangseung_guard::js_json;
use jangseung_guard::requirements::REQUIREMENTS_FILE;
use jangseung_io::gate_state::{Gate, GateCreateKind, GateOptions};
use jangseung_io::workspace_state::{SnapshotRead, Workspace};
use serde_json::{json, Value};

const VECTORS: &str = include_str!("vectors/gate-state-vectors.json");

fn strings(value: &Value) -> Vec<String> {
    value.as_array().unwrap().iter().map(|v| v.as_str().unwrap().to_owned()).collect()
}

/// 생성기의 `projectFor`와 같은 모양의 프로젝트 값(`managed`는 `[이름, 선언]` 쌍, 선언에는 `port`가 들어 있다)
fn project_value(root: &Path, fixture: &Value) -> Value {
    let project = &fixture["project"];
    let managed: Value = if project["malformedManaged"].as_bool() == Some(true) {
        json!({})
    } else {
        Value::Array(
            project["managed"]
                .as_array()
                .unwrap()
                .iter()
                .map(|pair| {
                    let mut service = serde_json::Map::new();
                    service.insert("port".to_owned(), json!(8080));
                    for (key, value) in pair[1].as_object().unwrap() {
                        service.insert(key.clone(), value.clone());
                    }
                    json!([pair[0], service])
                })
                .collect(),
        )
    };
    let mut value = json!({ "root": root.to_string_lossy(), "spec": {}, "managed": managed });
    if let Some(workflow) = project.get("workflow") {
        value["spec"] = json!({ "workflow": workflow });
    }
    if let Some(off) = project.get("offServices") {
        value["offServices"] = off.clone();
    }
    value
}

fn options(fixture: &Value, root: &Path, workspace: &Arc<Workspace>) -> GateOptions {
    let project = js_json::parse_native(&project_value(root, fixture).to_string()).expect("프로젝트 값은 JSON이다");
    GateOptions {
        project,
        workspace: workspace.clone(),
        allow_breaking: false,
        max_verify_attempts: fixture.get("maxVerifyAttempts").and_then(Value::as_u64).unwrap_or(3) as u32,
        allow_check_changes: fixture.get("allowCheckChanges").and_then(Value::as_bool).unwrap_or(false),
        light: false,
        recheck: false,
    }
}

fn read_json(read: &SnapshotRead) -> Value {
    match read {
        SnapshotRead::Missing => json!({ "kind": "missing" }),
        SnapshotRead::Text(content) => json!({ "kind": "text", "content": content }),
        SnapshotRead::Irregular(reason) => json!({ "kind": "irregular", "reason": reason }),
    }
}

fn fields_json(gate: &Gate) -> Value {
    let snapshot = gate.snapshot();
    json!({
        "attempts": snapshot.attempts,
        "platformFailure": snapshot.platform_failure,
        "report": if snapshot.report.is_none() { Value::Null } else { json!("있음") },
        "checks": if snapshot.checks.is_empty() { json!([]) } else { json!(["비어 있지 않음"]) },
        "passedStages": snapshot.passed_stages,
        "skippedStages": snapshot.skipped_stages,
        "verified": snapshot.verified,
        "lastOutcome": if snapshot.last_outcome.is_none() { Value::Null } else { json!("있음") },
        "passedAtTurnLimit": snapshot.passed_at_turn_limit,
        "canRetry": gate.can_retry(),
    })
}

async fn run_steps(fixture: &Value, root: &Path, ws: &Arc<Workspace>) -> Vec<Value> {
    let mut results = Vec::new();
    for step in fixture["steps"].as_array().unwrap() {
        let mut result = json!({});
        match step["op"].as_str().unwrap() {
            "write" => {
                let abs = root.join(step["path"].as_str().unwrap());
                fs::create_dir_all(abs.parent().unwrap()).unwrap();
                fs::write(abs, step["content"].as_str().unwrap()).unwrap();
            }
            "rm" => {
                let _ = fs::remove_file(root.join(step["path"].as_str().unwrap()));
            }
            "snapshotReq" => match ws.snapshot_read(REQUIREMENTS_FILE) {
                Ok(read) => result = json!({ "read": read_json(&read) }),
                Err(error) => result = json!({ "error": error.to_string() }),
            },
            "pin" => ws.pin_before_write(step["file"].as_str().unwrap()).await,
            "restored" => result = json!({ "restored": ws.restored_protected_files(&strings(&step["files"])) }),
            "track" => {
                if let Err(error) = ws.track_external_changes(&strings(&step["files"])) {
                    result = json!({ "error": error.to_string() });
                }
            }
            "observe" => result = json!({ "files": ws.changed_files(), "version": ws.version() }),
            other => panic!("모르는 단계: {other}"),
        }
        result.as_object_mut().unwrap().insert("changed".to_owned(), json!(ws.changed_files()));
        results.push(result);
    }
    results
}

#[tokio::test(flavor = "multi_thread")]
async fn 진짜_ts_게이트_만들기와_같거나_일부러_닫는다() {
    let vectors: Value = serde_json::from_str(VECTORS).expect("벡터는 올바른 JSON이다");
    let fixtures = vectors.as_array().unwrap();
    assert!(fixtures.len() >= 35, "사례가 빠졌다: {}", fixtures.len());
    let (mut open, mut closed_contract, mut closed_assets, mut closed_error) = (0, 0, 0, 0);
    for fixture in fixtures {
        let name = fixture["name"].as_str().unwrap();
        let tmp = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(tmp.path()).unwrap().join("project");
        fs::create_dir_all(&root).unwrap();
        for (file, content) in fixture["files"].as_object().unwrap() {
            let abs = root.join(file);
            fs::create_dir_all(abs.parent().unwrap()).unwrap();
            fs::write(abs, content.as_str().unwrap()).unwrap();
        }
        let ws = Arc::new(Workspace::new(&root));
        let created = Gate::create(options(fixture, &root, &ws)).await;
        match fixture["closedBy"].as_str() {
            Some(by) => {
                let error = created.err().unwrap_or_else(|| panic!("{name}: Err여야 한다(닫는 사례 {by})"));
                match by {
                    "contract" => {
                        assert_eq!(error.kind, GateCreateKind::Contract, "{name}: {}", error.message);
                        closed_contract += 1;
                    }
                    "assets" => {
                        assert_eq!(error.kind, GateCreateKind::EvaluationAssets, "{name}: {}", error.message);
                        closed_assets += 1;
                    }
                    "ts-error" => {
                        assert_eq!(error.kind, GateCreateKind::Project, "{name}: {}", error.message);
                        closed_error += 1;
                    }
                    other => panic!("{name}: 모르는 closedBy {other}"),
                }
                // 닫은 사례는 호출자가 작업 공간을 버리지만, 그래도 아무것도 적지 않고 닫는다
                assert_eq!(ws.version(), 0, "{name}");
                assert!(ws.changed_files().is_empty(), "{name}");
            }
            None => {
                let gate = created.unwrap_or_else(|error| panic!("{name}: 성공해야 한다: {}", error.message));
                assert_eq!(fields_json(&gate), fixture["fields"], "{name}: 만든 직후의 공개 필드");
                let got = run_steps(fixture, &root, gate.workspace()).await;
                let want = fixture["results"].as_array().unwrap();
                assert_eq!(got.len(), want.len(), "{name}: 단계 수");
                for (index, (got, want)) in got.iter().zip(want).enumerate() {
                    assert_eq!(got, want, "{name} 단계 {index}: {}", fixture["steps"][index]);
                }
                open += 1;
            }
        }
    }
    assert!(open >= 18, "열린 사례가 빠졌다: {open}");
    assert!(closed_contract >= 10 && closed_assets >= 3 && closed_error >= 1, "닫는 사례가 빠졌다: {closed_contract} {closed_assets} {closed_error}");
}
