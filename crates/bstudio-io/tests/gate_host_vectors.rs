//! 게이트 호스트 뼈대(`bstudio_io::gate_host`, H6c-1a, ADR-310)의 차등 시험.
//! 기대값은 진짜 TS `VerificationGate.check()`가 낸 콜백 대본이다(`vectors/gate-host-vectors.json`, 생성기 `vectors/gen-gate-host-vectors.ts`).
//!
//! `e2e`: 같은 프로젝트·같은 작업 공간으로 Rust 호스트의 `check()`를 돌리고, 순서 기계가 부른 op의 열·요청·응답과 결과·게이트 필드·이벤트가 TS와 같아야 한다.
//! `reviewDeclared`·`requirementRecords`는 c-1b가 옮길 것이라 TS 응답을 그대로 되돌려 주는 효과로 답한다.
//! `probe`: 훅에 요청을 직접 넣어 응답을 견준다. `rustFatal`은 Node와 일부러 다르다(TS는 선언한 검사의 계획을 답하고 이 엔진은 fatal로 닫는다).
//! 임시 폴더만 쓴다. docker·git·모델·네트워크를 쓰지 않는다.
#![cfg(unix)]
#![allow(non_snake_case)]

use std::fs;
use std::sync::{Arc, Mutex};

use bstudio_guard::js::well_formed_from_encoded;
use bstudio_guard::js_json::{self, JsValue};
use bstudio_io::gate_host::{DeclaredReview, EffectFuture, GateEffects, GateHost, GateHostOptions, GateOutcome, GateSignals};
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

/// 경계 인코딩을 푼 값(TS 처리기가 보던 값)
fn decoded(value: &Value) -> JsValue {
    fn walk(value: &JsValue) -> JsValue {
        match value {
            JsValue::Str(text) => JsValue::Str(well_formed_from_encoded(text)),
            JsValue::Arr(items) => JsValue::Arr(items.iter().map(walk).collect()),
            JsValue::Obj(object) => {
                let mut out = js_json::JsObject::new();
                for (key, item) in object.entries() {
                    out.set(key, walk(item));
                }
                JsValue::Obj(out)
            }
            other => other.clone(),
        }
    }
    walk(&from_value(value))
}

struct Replay {
    events: Mutex<Vec<JsValue>>,
    review_checks: Vec<JsValue>,
    unadopted: Option<String>,
    records: Vec<JsValue>,
}

impl GateEffects for Replay {
    fn emit(&self, event: &JsValue) -> Result<(), String> {
        self.events.lock().unwrap().push(event.clone());
        Ok(())
    }
    fn review_declared(&self) -> EffectFuture<DeclaredReview> {
        let review = DeclaredReview { checks: self.review_checks.clone(), unadopted_change: self.unadopted.clone() };
        Box::pin(async move { Ok(review) })
    }
    fn requirement_records(&self) -> EffectFuture<Vec<JsValue>> {
        let records = self.records.clone();
        Box::pin(async move { Ok(records) })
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

async fn build(case: &Value, review: &Value, records: Vec<JsValue>) -> Built {
    let tmp = tempfile::tempdir().unwrap();
    let root = fs::canonicalize(tmp.path()).unwrap();
    let mut spec = json!({});
    if let Some(workflow) = case.get("workflow") {
        spec = json!({ "workflow": workflow });
    }
    let project = from_value(&json!({ "root": root.to_string_lossy(), "spec": spec, "managed": [] }));
    let workspace = Arc::new(Workspace::new(&root));
    let max = case.get("maxAttempts").and_then(Value::as_u64).unwrap_or(3) as u32;
    let gate = Arc::new(Gate::create(GateOptions { project, workspace, allow_breaking: false, max_verify_attempts: max, allow_check_changes: false, light: false, recheck: false }).await.unwrap());
    if let Some(tracked) = case.get("tracked").and_then(Value::as_array) {
        let files: Vec<String> = tracked.iter().map(|file| file.as_str().unwrap().to_owned()).collect();
        gate.workspace().track_external_changes(&files).unwrap();
    }
    let replay = Arc::new(Replay {
        events: Mutex::new(Vec::new()),
        review_checks: match review.get("checks") {
            Some(checks) => match decoded(checks) {
                JsValue::Arr(items) => items,
                _ => panic!("checks는 목록"),
            },
            None => Vec::new(),
        },
        unadopted: review.get("unadoptedChange").and_then(Value::as_str).map(str::to_owned),
        records,
    });
    let signals = GateSignals::default();
    let trace = Arc::new(Mutex::new(Vec::new()));
    let host = GateHost::new(gate.clone(), replay.clone(), GateHostOptions { retry_delay_ms: 1.0, signals: signals.clone(), trace: Some(trace.clone()) });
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

fn op_of(op: &Value) -> &str {
    op["op"].as_str().unwrap()
}

#[tokio::test]
async fn e2e는_TS와_같은_콜백_열과_결과를_낸다() {
    let cases: Vec<Value> = serde_json::from_str(VECTORS).unwrap();
    let mut count = 0;
    for case in cases.iter().filter(|case| case["kind"] == "e2e") {
        let name = case["name"].as_str().unwrap();
        let ops = case["ops"].as_array().unwrap();
        let find = |wanted: &str| ops.iter().find(|op| op_of(op) == wanted).unwrap_or_else(|| panic!("{name}: {wanted} 없음"));
        let review = &find("reviewDeclared")["response"];
        let records = match decoded(&find("requirementRecords")["response"]["checks"]) {
            JsValue::Arr(items) => items,
            _ => panic!("{name}"),
        };
        let built = build(case, review, records.clone()).await;
        // 앞서 센 시도 횟수는 같은 실패 검사를 그만큼 먼저 돌려 만든다(공개 쓰기 자리가 없다)
        let before = case.get("attempts").and_then(Value::as_u64).unwrap_or(0);
        for _ in 0..before {
            let first = built.host.check().await.unwrap();
            assert!(matches!(first, GateOutcome::Retry { .. }), "{name}: 앞 시도가 재시도가 아니다");
        }
        built.replay.events.lock().unwrap().clear();
        built.trace.lock().unwrap().clear();
        let outcome = built.host.check().await;
        let outcome = match &outcome {
            Ok(value) => json!({ "value": outcome_value(value) }),
            Err(error) => json!({ "threw": format!("{error:?}") }),
        };
        assert_eq!(outcome, case["outcome"], "{name}: 결과");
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
    assert!(count >= 8, "{count}");
}

#[tokio::test]
async fn probe는_TS와_같은_응답과_필드를_낸다() {
    let cases: Vec<Value> = serde_json::from_str(VECTORS).unwrap();
    let mut count = 0;
    for case in cases.iter().filter(|case| case["kind"] == "probe") {
        let name = case["name"].as_str().unwrap();
        let variants: Vec<usize> = if case["abort"] == true { vec![0, 1, 2] } else { vec![0] };
        for variant in variants {
            let built = build(case, &json!({}), Vec::new()).await;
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
    assert!(count >= 10, "{count}");
}
