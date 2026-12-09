//! 게이트 호스트(`bstudio_io::gate_host`, H6c-1a 뼈대 ADR-310, H6c-1b 판정 읽기 ADR-311)의 차등 시험.
//! 기대값은 진짜 TS `VerificationGate.check()`가 낸 콜백 대본이다(`vectors/gate-host-vectors.json`, 생성기 `vectors/gen-gate-host-vectors.ts`).
//!
//! `e2e`: 같은 프로젝트·같은 파일·같은 작업 공간으로 Rust 호스트의 `check()`를 돌리고, 순서 기계가 부른 op의 열·요청·응답과 결과·게이트 필드·이벤트가 TS와 같아야 한다.
//! Rust는 모든 op를 **자기 값으로** 답한다(TS 응답을 돌려주지 않는다). `stopAt`이 있는 사례는 바뀐 파일이 있는 경로로, 서비스 확인 콜백(c-1c의 몫)에서 TS도 끊고 Rust는 그 자리를 모름으로 닫는다.
//! `probe`: 훅에 요청을 직접 넣어 응답을 견준다. `rustFatal`은 Node와 일부러 다르다(TS는 답하지만 이 엔진은 끝까지 확인하지 못해 fatal로 닫는다).
//! 임시 폴더만 쓴다. docker·git·모델·네트워크를 쓰지 않는다.
#![cfg(unix)]
#![allow(non_snake_case)]

use std::fs;
use std::sync::{Arc, Mutex};

use bstudio_guard::js_json::{self, JsValue};
use bstudio_guard::test_weakening::Change;
use bstudio_io::gate_host::{EffectFuture, GateEffects, GateHost, GateHostOptions, GateOutcome, GateRunError, GateSignals};
use bstudio_io::gate_state::{Gate, GateOptions, Outcome};
use bstudio_io::workspace_state::Workspace;
use serde_json::{json, Value};

const VECTORS: &str = include_str!("vectors/gate-host-vectors.json");

fn to_value(value: &JsValue) -> Value {
    serde_json::from_str(&js_json::to_native(value)).unwrap()
}

fn from_value(value: &Value) -> JsValue {
    js_json::parse_native(&value.to_string()).unwrap()
}

struct Replay {
    events: Mutex<Vec<JsValue>>,
    changes: Result<Vec<Change>, String>,
}

impl GateEffects for Replay {
    fn emit(&self, event: &JsValue) -> Result<(), String> {
        self.events.lock().unwrap().push(event.clone());
        Ok(())
    }
    fn redact(&self, text: &str) -> String {
        text.to_owned()
    }
    fn test_changes(&self) -> EffectFuture<Vec<Change>> {
        let result = self.changes.clone();
        Box::pin(async move { result })
    }
}

/// TS `TestChangeEntry`(JSON) → `Change`
fn change_of(entry: &Value) -> Change {
    let text = |key: &str| entry.get(key).and_then(Value::as_str).map(str::to_owned);
    Change {
        status: entry["status"].as_str().unwrap().chars().next().unwrap(),
        path: entry["path"].as_str().unwrap().to_owned(),
        from: text("from"),
        added: entry.get("added").and_then(Value::as_array).map(|lines| lines.iter().map(|line| line.as_str().unwrap().to_owned()).collect()),
        added_at: entry.get("addedAt").and_then(Value::as_array).map(|at| at.iter().map(|n| n.as_u64().unwrap() as usize).collect()),
        assertions: entry.get("assertions").map(|counts| (counts["added"].as_u64().unwrap() as usize, counts["removed"].as_u64().unwrap() as usize)),
        after: text("after"),
        before: text("before"),
    }
}

struct Built {
    _tmp: tempfile::TempDir,
    gate: Arc<Gate>,
    replay: Arc<Replay>,
    signals: GateSignals,
    trace: Arc<Mutex<Vec<(String, String)>>>,
    host: GateHost,
}

fn put(root: &std::path::Path, file: &str, text: Option<&str>) {
    let path = root.join(file);
    match text {
        None => {
            let _ = fs::remove_file(&path);
        }
        Some(text) => {
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, text).unwrap();
        }
    }
}

fn files_of(case: &Value, key: &str) -> Vec<(String, Option<String>)> {
    case.get(key).and_then(Value::as_object).map(|files| files.iter().map(|(file, text)| (file.clone(), text.as_str().map(str::to_owned))).collect()).unwrap_or_default()
}

async fn build(case: &Value) -> Built {
    let tmp = tempfile::tempdir().unwrap();
    let root = fs::canonicalize(tmp.path()).unwrap();
    for (file, text) in files_of(case, "before") {
        put(&root, &file, text.as_deref());
    }
    let mut spec = json!({});
    if let Some(workflow) = case.get("workflow") {
        spec = json!({ "workflow": workflow });
    }
    let managed = case.get("managed").cloned().unwrap_or_else(|| json!([]));
    let project = from_value(&json!({ "root": root.to_string_lossy(), "spec": spec, "managed": managed }));
    let workspace = Arc::new(Workspace::new(&root));
    let max = case.get("maxAttempts").and_then(Value::as_u64).unwrap_or(3) as u32;
    let options = GateOptions {
        project,
        workspace,
        allow_breaking: false,
        max_verify_attempts: max,
        allow_check_changes: case["allow"] == true,
        light: false,
        recheck: case["recheck"] == true,
    };
    let gate = Arc::new(Gate::create(options).await.unwrap());
    for file in case.get("pin").and_then(Value::as_array).into_iter().flatten() {
        gate.workspace().pin_before_write(file.as_str().unwrap()).await;
    }
    for (file, text) in files_of(case, "after") {
        put(&root, &file, text.as_deref());
    }
    if let Some(tracked) = case.get("tracked").and_then(Value::as_array) {
        let files: Vec<String> = tracked.iter().map(|file| file.as_str().unwrap().to_owned()).collect();
        gate.workspace().track_external_changes(&files).unwrap();
    }
    let changes = match (case.get("testChangesError").and_then(Value::as_str), case.get("testChanges").and_then(Value::as_array)) {
        (Some(reason), _) => Err(reason.to_owned()),
        (None, Some(entries)) => Ok(entries.iter().map(change_of).collect()),
        // TS는 읽는 곳이 없으면 검사를 건너뛴다. 이 엔진은 건너뛰지 않으므로 벡터에서는 "변경 없음"을 읽은 것으로 답한다
        (None, None) => Ok(Vec::new()),
    };
    let replay = Arc::new(Replay { events: Mutex::new(Vec::new()), changes });
    let signals = GateSignals::default();
    let trace = Arc::new(Mutex::new(Vec::new()));
    let host = GateHost::new(gate.clone(), replay.clone(), GateHostOptions { retry_delay_ms: 1.0, signals: signals.clone(), trace: Some(trace.clone()), ..GateHostOptions::default() });
    Built { _tmp: tmp, gate, replay, signals, trace, host }
}

fn fields(gate: &Gate) -> Value {
    let snapshot = gate.snapshot();
    json!({
        "attempts": snapshot.attempts,
        "platformFailure": snapshot.platform_failure,
        "report": snapshot.report.as_ref().map(to_value),
        "checks": snapshot.checks.iter().map(to_value).collect::<Vec<_>>(),
        "passedStages": snapshot.passed_stages,
        "skippedStages": snapshot.skipped_stages,
        "verified": snapshot.verified,
        "lastOutcome": snapshot.last_outcome.map(|outcome| match outcome { Outcome::Pass => "pass", Outcome::Retry => "retry", Outcome::Exhausted => "exhausted" }),
        "canRetry": gate.can_retry(),
    })
}

fn outcome_value(outcome: &GateOutcome) -> Value {
    match outcome {
        GateOutcome::Pass => json!({ "kind": "pass" }),
        GateOutcome::Retry { feedback } => json!({ "kind": "retry", "feedback": feedback }),
        GateOutcome::Exhausted { summary } => json!({ "kind": "exhausted", "summary": summary }),
    }
}

#[tokio::test]
async fn e2e는_TS와_같은_콜백_열과_결과를_낸다() {
    let cases: Vec<Value> = serde_json::from_str(VECTORS).unwrap();
    let mut count = 0;
    for case in cases.iter().filter(|case| case["kind"] == "e2e") {
        let name = case["name"].as_str().unwrap();
        let ops = case["ops"].as_array().unwrap();
        let built = build(case).await;
        // 앞서 센 시도 횟수는 같은 실패 검사를 그만큼 먼저 돌려 만든다(공개 쓰기 자리가 없다)
        let before = case.get("attempts").and_then(Value::as_u64).unwrap_or(0);
        for _ in 0..before {
            let first = built.host.check().await.unwrap();
            assert!(matches!(first, GateOutcome::Retry { .. }), "{name}: 앞 시도가 재시도가 아니다");
        }
        built.replay.events.lock().unwrap().clear();
        built.trace.lock().unwrap().clear();
        let outcome = built.host.check().await;
        if let Some(stop) = case.get("stopAt").and_then(Value::as_array) {
            // TS와 Rust가 같은 자리에서 끊긴다: Rust는 그 콜백이 모름이라 `Err`이고 통과가 아니다
            match &outcome {
                Err(GateRunError::Hook(message)) => assert!(stop.iter().any(|op| message.contains(op.as_str().unwrap())), "{name}: {message}"),
                other => panic!("{name}: 모름으로 닫혀야 한다 {other:?}"),
            }
            assert_eq!(case["outcome"], json!({ "threw": "게이트 콜백이 실패했습니다" }), "{name}");
            assert_eq!(built.gate.last_outcome(), None, "{name}");
        } else {
            let outcome = match &outcome {
                Ok(value) => json!({ "value": outcome_value(value) }),
                Err(error) => json!({ "threw": format!("{error:?}") }),
            };
            assert_eq!(outcome, case["outcome"], "{name}: 결과");
        }
        let trace: Vec<(Value, Value)> = built.trace.lock().unwrap().iter().map(|(request, response)| (serde_json::from_str(request).unwrap(), serde_json::from_str(response).unwrap())).collect();
        let ts_ops: Vec<(&Value, &Value)> = ops.iter().map(|op| (&op["request"], &op["response"])).collect();
        assert_eq!(trace.iter().map(|(request, _)| request["op"].clone()).collect::<Vec<_>>(), ts_ops.iter().map(|(request, _)| request["op"].clone()).collect::<Vec<_>>(), "{name}: op 열");
        for (index, ((request, response), (ts_request, ts_response))) in trace.iter().zip(&ts_ops).enumerate() {
            assert_eq!(request, *ts_request, "{name}: #{index} 요청");
            assert_eq!(response, *ts_response, "{name}: #{index} {} 응답", request["op"]);
        }
        // 앞 시도에서 센 횟수는 TS 사례의 시작 값이고, 끝 필드는 둘 다 같아야 한다
        assert_eq!(fields(&built.gate), case["fields"], "{name}: 게이트 필드");
        let events: Vec<Value> = built.replay.events.lock().unwrap().iter().map(to_value).collect();
        assert_eq!(Value::Array(events), case["events"], "{name}: 이벤트");
        count += 1;
    }
    assert_eq!(count, 17, "e2e 사례 수");
}

#[tokio::test]
async fn probe는_TS와_같은_응답과_필드를_낸다() {
    let cases: Vec<Value> = serde_json::from_str(VECTORS).unwrap();
    let mut count = 0;
    for case in cases.iter().filter(|case| case["kind"] == "probe") {
        let name = case["name"].as_str().unwrap();
        let variants: Vec<usize> = if case["abort"] == true { vec![0, 1, 2] } else { vec![0] };
        for variant in variants {
            let built = build(case).await;
            if case["abort"] == true {
                match variant {
                    0 => built.signals.session_stop.cancel(),
                    1 => built.signals.run_cancel.cancel(),
                    _ => built.signals.turn_deadline.cancel(),
                }
            }
            let run = built.host.hook_run();
            let hook = run.hook();
            for (index, probe) in case["probes"].as_array().unwrap().iter().enumerate() {
                let answer: Value = serde_json::from_str(&hook(probe["wire"].as_str().unwrap().to_owned()).await.unwrap()).unwrap();
                if case["rustFatal"] == true {
                    assert_eq!(answer, json!({ "fatal": true }), "{name}: Rust는 닫아야 한다");
                    assert_eq!(probe["response"]["ok"], true, "{name}: TS는 답한다(일부러 다른 자리)");
                } else {
                    assert_eq!(answer, probe["response"], "{name}: #{index} {}", probe["wire"]);
                }
            }
            if case["rustFatal"] != true {
                let mut expected = case["fields"].clone();
                expected["lastOutcome"] = Value::Null;
                assert_eq!(fields(&built.gate), expected, "{name}: 게이트 필드");
                let events: Vec<Value> = built.replay.events.lock().unwrap().iter().map(to_value).collect();
                assert_eq!(Value::Array(events), case["events"], "{name}: 이벤트");
            }
        }
        count += 1;
    }
    assert!(count >= 52, "{count}");
}
