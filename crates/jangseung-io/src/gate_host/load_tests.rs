//! 게이트 호스트의 부하 확인 콜백(H6c-3c, ADR-319)의 단위·경계 시험. TS와 견주는 차등 시험은 `tests/gate_host_vectors.rs`다.
//! 훅에 요청을 직접 넣거나(`ask`) 호스트의 `check()`를 끝까지 돌려 응답·게이트 상태·효과 호출을 본다. 임시 폴더만 쓴다. docker·git·모델·네트워크를 쓰지 않는다.

use std::fs;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use jangseung_guard::js_json::{self, JsValue};
use jangseung_guard::load_check::load_request_for;

use super::load::LoadRequest;
use crate::gate_declared::enc_value;
use crate::gate_host::{AbortKind, GateEffects, GateHost, GateHostOptions, GateOutcome, GateRunError, GateSignals, SandboxFailure, SandboxFuture};
use crate::gate_state::{Gate, GateOptions};
use crate::readiness_io::StrayReport;
use crate::workspace_state::Workspace;

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// 러너를 돌리는 Future가 버려졌는지 알리는 표시
struct DropFlag(Arc<AtomicBool>);

impl Drop for DropFlag {
    fn drop(&mut self) {
        self.0.store(true, Ordering::SeqCst);
    }
}

type Runner = Box<dyn Fn(&LoadRequest) -> Result<JsValue, SandboxFailure> + Send + Sync>;

struct Fx {
    supported: Mutex<Result<bool, SandboxFailure>>,
    supported_calls: Mutex<u32>,
    runs: Mutex<Vec<LoadRequest>>,
    runner: Mutex<Runner>,
    hang: AtomicBool,
    dropped: Arc<AtomicBool>,
}

impl Fx {
    fn new() -> Self {
        Self {
            supported: Mutex::new(Ok(true)),
            supported_calls: Mutex::new(0),
            runs: Mutex::new(Vec::new()),
            runner: Mutex::new(Box::new(|_| Ok(parse(&result_json(20, 10, 150.0))))),
            hang: AtomicBool::new(false),
            dropped: Arc::new(AtomicBool::new(false)),
        }
    }
}

impl GateEffects for Fx {
    fn emit(&self, _event: &JsValue) -> Result<(), String> {
        Ok(())
    }
    fn redact(&self, text: &str) -> String {
        text.replace("SECRET", "***")
    }
    fn test_changes(&self) -> crate::gate_host::EffectFuture<Vec<jangseung_guard::test_weakening::Change>> {
        Box::pin(async { Ok(Vec::new()) })
    }
    fn stray_processes(&self, _services: Vec<String>) -> SandboxFuture<Vec<StrayReport>> {
        Box::pin(async { Ok(Vec::new()) })
    }
    fn sync(&self, _files: Vec<String>) -> SandboxFuture<f64> {
        Box::pin(async { Ok(1.0) })
    }
    fn restart(&self, _service: String) -> SandboxFuture<()> {
        Box::pin(async { Ok(()) })
    }
    fn stats(&self) -> SandboxFuture<Vec<crate::gate_host::ServiceUsage>> {
        Box::pin(async { Ok(Vec::new()) })
    }
    fn load_supported(&self) -> Result<bool, SandboxFailure> {
        *lock(&self.supported_calls) += 1;
        lock(&self.supported).clone()
    }
    fn run_load(&self, request: LoadRequest) -> SandboxFuture<JsValue> {
        let result = (lock(&self.runner))(&request);
        lock(&self.runs).push(request);
        let hang = self.hang.load(Ordering::SeqCst);
        let flag = DropFlag(self.dropped.clone());
        Box::pin(async move {
            let _flag = flag;
            if hang {
                std::future::pending::<()>().await;
            }
            result
        })
    }
}

struct W {
    _tmp: tempfile::TempDir,
    gate: Arc<Gate>,
    fx: Arc<Fx>,
    host: GateHost,
    signals: GateSignals,
}

const MANAGED: &str = r#"[["api",{"path":"api","template":"fastapi"}],["web",{"path":"web","template":"nextjs"}]]"#;
const LOAD: &str = r#"{"name":"orders-p95","service":"api","method":"POST","path":"/orders","concurrent":10,"requests":20,"expect":{"p95Ms":200}}"#;

fn parse(text: &str) -> JsValue {
    js_json::parse_native(text).unwrap()
}

/// 러너가 잰 값(요청 `requests`건·동시 `concurrent`개, 모두 200으로 응답). `p95`는 응답 시간 p95(ms)다
fn result_json(requests: u32, concurrent: u32, p95: f64) -> String {
    format!(
        r#"{{"requests":{requests},"concurrent":{concurrent},"threads":1,"completed":{requests},"elapsedMs":100,"statuses":{{"200":{requests}}},"errors":{{}},"latency":{{"count":{requests},"p50":10,"p95":{p95},"p99":160,"max":170}},"connect":{{"count":{concurrent},"p50":1,"p95":2,"p99":3,"max":4,"errors":0}},"loopDelay":{{"p99":1,"max":2}},"warmup":{{"requests":0,"errors":0}}}}"#
    )
}

async fn world_with(loads: &str, load_ms: f64) -> W {
    let tmp = tempfile::tempdir().unwrap();
    let root = fs::canonicalize(tmp.path()).unwrap();
    let project = parse(&format!(r#"{{"root":{:?},"composePath":"compose.yaml","spec":{{"workflow":{{"loadChecks":{loads}}}}},"managed":{MANAGED}}}"#, root.to_string_lossy()));
    let workspace = Arc::new(Workspace::new(&root));
    let gate = Arc::new(Gate::create(GateOptions { project, workspace, allow_breaking: false, max_verify_attempts: 3, allow_check_changes: false, light: false, recheck: false }).await.unwrap());
    let fx = Arc::new(Fx::new());
    let signals = GateSignals::default();
    let host = GateHost::new(gate.clone(), fx.clone(), GateHostOptions { retry_delay_ms: 1.0, signals: signals.clone(), cwd: root.to_string_lossy().into_owned(), load_timeout_ms: load_ms, ..GateHostOptions::default() });
    W { _tmp: tmp, gate, fx, host, signals }
}

async fn world(loads: &str) -> W {
    world_with(loads, 100_000.0).await
}

async fn ask(run: &Arc<crate::gate_host::HookRun>, request: &str) -> JsValue {
    parse(&run.hook()(request.to_owned()).await.expect("훅은 항상 응답한다"))
}

fn is_fatal(value: &JsValue) -> bool {
    matches!(value.prop("fatal"), Some(JsValue::Bool(true)))
}

fn is_ok(value: &JsValue) -> bool {
    matches!(value.prop("ok"), Some(JsValue::Bool(true)))
}

fn is_failed(value: &JsValue) -> bool {
    matches!(value.prop("ok"), Some(JsValue::Bool(false)))
}

fn message_of(value: &JsValue) -> String {
    value.prop("error").and_then(|error| error.prop("message")).and_then(JsValue::as_str).unwrap_or("<없음>").to_owned()
}

fn platform_of(value: &JsValue) -> bool {
    matches!(value.prop("error").and_then(|error| error.prop("platform")), Some(JsValue::Bool(true)))
}

/// 엔진(`gate_declared`)이 선언 하나에서 만들어 보내는 `declaredRunLoad` 요청 글
fn run_wire(check: &str) -> String {
    let made = load_request_for(&parse(check)).unwrap();
    format!(r#"{{"op":"declaredRunLoad","request":{}}}"#, js_json::stringify(&enc_value(&made)))
}

fn track(w: &W) {
    w.gate.workspace().track_external_changes(&["api/a.py".to_owned()]).unwrap();
}

// ── declaredBegin ───────────────────────────────────────────────────────

#[tokio::test]
async fn loadChecks만_있으면_선언한_그대로_계획에_담는다() {
    let w = world(&format!("[{LOAD}]")).await;
    let answer = ask(&w.host.hook_run(), r#"{"op":"declaredBegin"}"#).await;
    assert!(is_ok(&answer), "{answer:?}");
    assert_eq!(answer.prop("loads"), Some(&parse(&format!("[{LOAD}]"))));
    assert_eq!(answer.prop("tests"), Some(&parse("[]")));
}

#[tokio::test]
async fn 모양이_틀린_부하_선언은_빈_계획이_아니라_fatal이다() {
    let bad: Vec<String> = vec![
        r#"7"#.to_owned(),
        r#"{"name":"x"}"#.to_owned(),
        LOAD.replace(r#""concurrent":10"#, r#""concurrent":"10""#),
        LOAD.replace(r#""concurrent":10"#, r#""concurrent":0"#),
        LOAD.replace(r#""concurrent":10,"requests":20"#, r#""concurrent":1001,"requests":10000"#),
        LOAD.replace(r#""concurrent":10"#, r#""concurrent":1.5"#),
        LOAD.replace(r#""requests":20"#, r#""requests":9"#),
        LOAD.replace(r#""requests":20"#, r#""requests":10001"#),
        LOAD.replace(r#""requests":20"#, r#""requests":"20""#),
        LOAD.replace(r#""method":"POST""#, r#""method":"TRACE""#),
        LOAD.replace(r#""path":"/orders""#, r#""path":"//evil.example/x""#),
        LOAD.replace(r#""path":"/orders""#, r#""path":"orders""#),
        LOAD.replace(r#""service":"api""#, r#""service":7"#),
        LOAD.replace(r#""name":"orders-p95","#, ""),
        LOAD.replace(r#""expect":{"p95Ms":200}"#, r#""expect":null"#),
        LOAD.replace(r#""expect":{"p95Ms":200}"#, r#""expect":{}"#),
        LOAD.replace(r#""p95Ms":200"#, r#""p95Ms":0"#),
        LOAD.replace(r#""p95Ms":200"#, r#""p95Ms":-5"#),
        LOAD.replace(r#""p95Ms":200"#, r#""p95Ms":"200""#),
        LOAD.replace(r#""p95Ms":200"#, r#""p95Ms":1e999"#),
        LOAD.replace(r#""p95Ms":200"#, r#""p95Ms":200,"latencyOf":[99]"#),
        LOAD.replace(r#""p95Ms":200"#, r#""p95Ms":200,"latencyOf":[]"#),
        LOAD.replace(r#""p95Ms":200"#, r#""p95Ms":200,"allStatusIn":["200"]"#),
        LOAD.replace(r#""p95Ms":200"#, r#""p95Ms":200,"successCount":{}"#),
        LOAD.replace(r#""p95Ms":200"#, r#""p95Ms":200,"successCount":{"exactly":-1}"#),
        LOAD.replace(r#""p95Ms":200"#, r#""p95Ms":200,"successCount":{"exactly":1.5}"#),
        LOAD.replace(r#""method""#, r#""headers":{"Authorization":"x"},"method""#),
        LOAD.replace(r#""method""#, r#""headers":{"a":"1","b":"2","c":"3","d":"4","e":"5","f":"6"},"method""#),
        LOAD.replace(r#""method""#, r#""headers":{"x-a":"줄\r\n바꿈"},"method""#),
        LOAD.replace(r#""method""#, r#""headers":{"x-a":""},"method""#),
        LOAD.replace(r#""method""#, r#""headers":["x"],"method""#),
        LOAD.replace(r#""method""#, &format!(r#""body":"{}","method""#, "a".repeat(8 * 1024 + 1))),
        LOAD.replace(r#""method""#, r#""body":5,"method""#),
        LOAD.replace(r#""method""#, r#""warmup":1001,"method""#),
        LOAD.replace(r#""method""#, r#""warmup":-1,"method""#),
    ];
    for item in &bad {
        let w = world(&format!("[{item}]")).await;
        let run = w.host.hook_run();
        assert!(is_fatal(&ask(&run, r#"{"op":"declaredBegin"}"#).await), "{item}");
        assert!(matches!(run.first_error(), Some(GateRunError::Hook(_))), "{item}");
    }
    // 목록이 아니거나 6개이면 fatal이다
    for loads in [r#"{"length":0}"#.to_owned(), r#""x""#.to_owned(), format!("[{}]", vec![LOAD; 6].join(","))] {
        let w = world(&loads).await;
        assert!(is_fatal(&ask(&w.host.hook_run(), r#"{"op":"declaredBegin"}"#).await), "{loads}");
    }
    // 상한 그대로(5개, 동시 1000, 요청 10000, 준비 1000, 헤더 5개)는 받는다
    let edge = LOAD.replace(r#""concurrent":10,"requests":20"#, r#""concurrent":1000,"requests":10000,"warmup":1000,"headers":{"a":"1","b":"2","c":"3","d":"4","e":"5"}"#);
    let w = world(&format!("[{edge},{LOAD},{LOAD},{LOAD},{LOAD}]")).await;
    assert!(is_ok(&ask(&w.host.hook_run(), r#"{"op":"declaredBegin"}"#).await));
}

#[tokio::test]
async fn 다섯_선언이_함께_있어도_계획을_답한다() {
    let w = world(&format!("[{LOAD}]")).await;
    w.gate.with_state(|state| {
        let root = state.project.prop("root").cloned().unwrap();
        let spec = format!(
            r#"{{"workflow":{{"tests":[{{"name":"unit","service":"api","command":["npm","test"]}}],"pageChecks":[{{"service":"web","path":"/","mode":"http"}}],"concurrencyChecks":[{{"name":"c","service":"api","method":"GET","path":"/x","requests":2,"expectStatus":200}}],"loadChecks":[{LOAD}],"autoPageChecks":{{"service":"web","mode":"http"}}}}}}"#
        );
        state.project = parse(&format!(r#"{{"root":{},"spec":{spec},"managed":{MANAGED}}}"#, js_json::stringify(&root)));
    });
    let answer = ask(&w.host.hook_run(), r#"{"op":"declaredBegin"}"#).await;
    assert!(is_ok(&answer), "{answer:?}");
    assert_eq!(answer.prop("loads"), Some(&parse(&format!("[{LOAD}]"))));
}

// ── declaredLoadSupported ───────────────────────────────────────────────

#[tokio::test]
async fn 지원_여부는_효과가_답한_그대로이고_지원_안_함은_false다() {
    let w = world(&format!("[{LOAD}]")).await;
    let run = w.host.hook_run();
    assert_eq!(ask(&run, r#"{"op":"declaredLoadSupported"}"#).await.prop("supported"), Some(&JsValue::Bool(true)));
    *lock(&w.fx.supported) = Ok(false);
    let answer = ask(&run, r#"{"op":"declaredLoadSupported"}"#).await;
    assert!(is_ok(&answer) && answer.prop("supported") == Some(&JsValue::Bool(false)), "{answer:?}");
}

#[tokio::test]
async fn 지원_여부를_알_수_없으면_지원_안_함이_아니라_fatal이다() {
    let w = world(&format!("[{LOAD}]")).await;
    *lock(&w.fx.supported) = Err(SandboxFailure::missing("부하 확인 지원 여부 읽기"));
    let run = w.host.hook_run();
    assert!(is_fatal(&ask(&run, r#"{"op":"declaredLoadSupported"}"#).await));
    assert!(matches!(run.first_error(), Some(GateRunError::Hook(message)) if message.contains("이어져 있지 않습니다")));
}

#[tokio::test]
async fn 부하_선언이_없으면_두_콜백은_fatal이고_효과를_부르지_않는다() {
    let w = world("[]").await;
    let run = w.host.hook_run();
    assert!(is_fatal(&ask(&run, r#"{"op":"declaredLoadSupported"}"#).await));
    assert!(is_fatal(&ask(&run, &run_wire(LOAD)).await));
    assert_eq!(*lock(&w.fx.supported_calls), 0);
    assert!(lock(&w.fx.runs).is_empty());
}

// ── declaredRunLoad ─────────────────────────────────────────────────────

#[tokio::test]
async fn 선언한_요청이면_효과에_그_요청을_넘기고_읽은_결과를_답한다() {
    let w = world(&format!("[{LOAD}]")).await;
    let run = w.host.hook_run();
    let answer = ask(&run, &run_wire(LOAD)).await;
    assert!(is_ok(&answer), "{answer:?}");
    assert_eq!(answer.prop("result"), Some(&parse(&result_json(20, 10, 150.0))));
    assert_eq!(
        *lock(&w.fx.runs),
        vec![LoadRequest { service: "api".to_owned(), method: "POST".to_owned(), path: "/orders".to_owned(), headers: Vec::new(), body: None, concurrent: 10, requests: 20, warmup: 0, latency_of: Vec::new() }]
    );
}

#[tokio::test]
async fn 요청의_모든_필드가_효과로_간다() {
    let full = r#"{"name":"full","service":"web","method":"PUT","path":"/a?b={{seq}}","headers":{"x-k":"v"},"body":"{\"id\":\"{{uuid}}\"}","concurrent":4,"warmup":3,"expect":{"p99Ms":50,"latencyOf":[409,200]}}"#;
    let w = world(&format!("[{LOAD},{full}]")).await;
    *lock(&w.fx.runner) = Box::new(|request| Ok(parse(&result_json(request.requests, request.concurrent, 1.0))));
    let answer = ask(&w.host.hook_run(), &run_wire(full)).await;
    assert!(is_ok(&answer), "{answer:?}");
    let request = lock(&w.fx.runs)[0].clone();
    assert_eq!(request, LoadRequest { service: "web".to_owned(), method: "PUT".to_owned(), path: "/a?b={{seq}}".to_owned(), headers: vec![("x-k".to_owned(), "v".to_owned())], body: Some(r#"{"id":"{{uuid}}"}"#.to_owned()), concurrent: 4, requests: 4, warmup: 3, latency_of: vec![409, 200] });
    // 효과가 러너 설정을 만들 때 쓰는 값은 엔진의 `load_request_for`와 같은 필드를 담는다
    assert_eq!(request.to_value().prop("requests"), Some(&JsValue::Num(4.0)));
}

#[tokio::test]
async fn 선언과_다른_요청은_fatal이고_효과를_부르지_않는다() {
    let w = world(&format!("[{LOAD}]")).await;
    let good = js_json::stringify(&enc_value(&load_request_for(&parse(LOAD)).unwrap()));
    let wrap = |request: String| format!(r#"{{"op":"declaredRunLoad","request":{request}}}"#);
    let swap = |from: &str, to: &str| {
        assert!(good.contains(from), "{from}");
        wrap(good.replacen(from, to, 1))
    };
    let insert = |extra: &str| wrap(good.replacen('{', &format!("{{{extra},"), 1));
    let bad = [
        // 선언한 서비스 밖, 다른 경로·메서드·세기·준비 요청·헤더·본문, 선언에 없는 필드
        swap(r#""service":"api""#, r#""service":"web""#),
        swap(r#""service":"api""#, r#""service":"api.evil""#),
        swap(r#""path":"/orders""#, r#""path":"/orders/../admin""#),
        swap(r#""method":"POST""#, r#""method":"GET""#),
        swap(r#""concurrent":10"#, r#""concurrent":1000"#),
        swap(r#""requests":20"#, r#""requests":10000"#),
        insert(r#""warmup":5"#),
        insert(r#""latencyOf":[200]"#),
        insert(r#""headers":{"x-evil":"1"}"#),
        insert(r#""body":"x""#),
        insert(r#""extra":1"#),
        r#"{"op":"declaredRunLoad"}"#.to_owned(),
        r#"{"op":"declaredRunLoad","request":null}"#.to_owned(),
        r#"{"op":"declaredRunLoad","request":"api"}"#.to_owned(),
        r#"{"op":"declaredRunLoad","request":{}}"#.to_owned(),
        r#"{"op":"declaredRunLoad","request":{"service":"api"}}"#.to_owned(),
    ];
    for wire in &bad {
        let run = w.host.hook_run();
        assert!(is_fatal(&ask(&run, wire).await), "{wire}");
    }
    assert!(lock(&w.fx.runs).is_empty(), "선언과 다른 요청은 러너에 닿지 않았다");
}

#[tokio::test]
async fn 효과_오류는_가려서_ok_false로_답하고_효과를_꽂지_않았으면_fatal이다() {
    let w = world(&format!("[{LOAD}]")).await;
    let run = w.host.hook_run();
    *lock(&w.fx.runner) = Box::new(|_| Err(SandboxFailure::platform("도커 SECRET")));
    let answer = ask(&run, &run_wire(LOAD)).await;
    assert!(is_failed(&answer), "{answer:?}");
    assert_eq!(message_of(&answer), "도커 ***");
    assert!(platform_of(&answer));
    *lock(&w.fx.runner) = Box::new(|_| Err(SandboxFailure::new("'api' 서비스가 실행 중이 아닙니다")));
    let answer = ask(&run, &run_wire(LOAD)).await;
    assert!(is_failed(&answer) && !platform_of(&answer), "{answer:?}");
    *lock(&w.fx.runner) = Box::new(|_| Err(SandboxFailure::missing("부하 러너 실행")));
    assert!(is_fatal(&ask(&run, &run_wire(LOAD)).await));
}

#[tokio::test]
async fn 읽을_수_없거나_어긋난_결과는_통과가_아니라_재지_못한_것이다() {
    let w = world(&format!("[{LOAD}]")).await;
    let run = w.host.hook_run();
    let ok = result_json(20, 10, 150.0);
    let bad = [
        ok.replace(r#""p95":150"#, r#""p95":-1"#),
        ok.replace(r#""p95":150"#, r#""p95":null"#),
        ok.replace(r#""p95":150,"#, ""),
        ok.replace(r#""completed":20"#, r#""completed":19"#),
        ok.replace(r#""statuses":{"200":20}"#, r#""statuses":{"200":20,"500":1}"#),
        ok.replace(r#""errors":{}"#, r#""errors":{"timeout":1}"#),
        ok.replace(r#""elapsedMs":100"#, r#""elapsedMs":-100"#),
        ok.replace(r#""requests":20,"concurrent":10"#, r#""requests":19,"concurrent":10"#),
        ok.replace(r#""requests":20,"concurrent":10"#, r#""requests":20,"concurrent":9"#),
        ok.replace(r#""statuses":{"200":20}"#, r#""statuses":{"abc":20}"#),
        ok.replace(r#""count":20,"p50""#, r#""count":21,"p50""#),
        ok.replace(r#""loopDelay":{"p99":1,"max":2}"#, r#""loopDelay":null"#),
        "[]".to_owned(),
        "3".to_owned(),
    ];
    for text in &bad {
        *lock(&w.fx.runner) = Box::new({
            let value = parse(text);
            move |_| Ok(value.clone())
        });
        let answer = ask(&run, &run_wire(LOAD)).await;
        assert!(is_failed(&answer) && platform_of(&answer), "{text}: {answer:?}");
        assert!(message_of(&answer).contains("읽지 못했습니다"), "{text}");
    }
    // 수가 아닌 값(NaN·무한대)은 JSON으로 만들 수 없는 값이라 값으로 직접 넣는다
    for poison in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY, -0.5] {
        *lock(&w.fx.runner) = Box::new(move |_| {
            let mut value = parse(&result_json(20, 10, 150.0));
            if let Some(JsValue::Obj(latency)) = match &mut value {
                JsValue::Obj(object) => object.get_mut("latency"),
                _ => None,
            } {
                latency.set("p95", JsValue::Num(poison));
            }
            Ok(value)
        });
        let answer = ask(&run, &run_wire(LOAD)).await;
        assert!(is_failed(&answer) && platform_of(&answer), "{poison}: {answer:?}");
    }
}

#[tokio::test]
async fn 러너가_시간_안에_끝나지_않으면_플랫폼_실패이고_효과는_버려진다() {
    let w = world_with(&format!("[{LOAD}]"), 40.0).await;
    w.fx.hang.store(true, Ordering::SeqCst);
    let answer = ask(&w.host.hook_run(), &run_wire(LOAD)).await;
    assert!(is_failed(&answer) && platform_of(&answer), "{answer:?}");
    assert!(message_of(&answer).contains("제한 시간"), "{}", message_of(&answer));
    assert!(w.fx.dropped.load(Ordering::SeqCst), "버려진 Future가 곧 취소다");
    // 상한이 0이거나 유한하지 않으면 시작하지 않는다
    for ms in [0.0, -1.0, f64::NAN, f64::INFINITY] {
        let w = world_with(&format!("[{LOAD}]"), ms).await;
        assert!(is_fatal(&ask(&w.host.hook_run(), &run_wire(LOAD)).await), "{ms}");
        assert!(lock(&w.fx.runs).is_empty());
    }
}

#[tokio::test]
async fn 신호가_이미_섰으면_시작하지_않고_도는_중에_서면_버린다() {
    let cancels: [fn(&GateSignals); 3] = [|s| s.session_stop.cancel(), |s| s.run_cancel.cancel(), |s| s.turn_deadline.cancel()];
    for cancel in cancels {
        let w = world(&format!("[{LOAD}]")).await;
        cancel(&w.signals);
        let answer = ask(&w.host.hook_run(), &run_wire(LOAD)).await;
        assert!(is_failed(&answer) && !platform_of(&answer), "{answer:?}");
        assert!(message_of(&answer).contains("취소"), "{}", message_of(&answer));
        assert!(lock(&w.fx.runs).is_empty(), "신호가 선 뒤에는 러너를 시작하지 않는다");

        let w = world(&format!("[{LOAD}]")).await;
        w.fx.hang.store(true, Ordering::SeqCst);
        let wire = run_wire(LOAD);
        let run = w.host.hook_run();
        let signals = w.signals.clone();
        let (answer, ()) = tokio::join!(ask(&run, &wire), async move {
            tokio::time::sleep(Duration::from_millis(40)).await;
            cancel(&signals);
        });
        assert!(is_failed(&answer) && !platform_of(&answer), "{answer:?}");
        assert!(w.fx.dropped.load(Ordering::SeqCst));
    }
}

// ── check() 끝까지 ──────────────────────────────────────────────────────

fn feedback(outcome: &Result<GateOutcome, GateRunError>) -> String {
    match outcome {
        Ok(GateOutcome::Retry { feedback }) => feedback.clone(),
        Ok(GateOutcome::Exhausted { summary }) => summary.clone(),
        other => panic!("재시도나 소진이어야 한다: {other:?}"),
    }
}

#[tokio::test]
async fn 기준_안이면_통과하고_넘으면_통과가_아니다() {
    let w = world(&format!("[{LOAD}]")).await;
    track(&w);
    assert_eq!(w.host.check().await, Ok(GateOutcome::Pass));
    assert!(w.gate.snapshot().passed_stages.iter().any(|stage| stage == "load_check"));

    let w = world(&format!("[{LOAD}]")).await;
    *lock(&w.fx.runner) = Box::new(|_| Ok(parse(&result_json(20, 10, 450.0))));
    track(&w);
    let text = feedback(&w.host.check().await);
    assert!(text.contains("p95") && text.contains("450"), "{text}");
    assert!(!w.gate.snapshot().passed_stages.iter().any(|stage| stage == "load_check"));
}

#[tokio::test]
async fn 측정값에_NaN이나_음수가_섞여_있으면_문턱을_넘은_것으로_통과하지_않는다() {
    for poison in [f64::NAN, -5.0] {
        let w = world(&format!("[{LOAD}]")).await;
        *lock(&w.fx.runner) = Box::new(move |_| {
            let mut value = parse(&result_json(20, 10, 150.0));
            if let JsValue::Obj(object) = &mut value {
                if let Some(JsValue::Obj(latency)) = object.get_mut("latency") {
                    latency.set("p95", JsValue::Num(poison));
                }
            }
            Ok(value)
        });
        track(&w);
        let outcome = w.host.check().await;
        assert_ne!(outcome, Ok(GateOutcome::Pass), "{poison}");
        assert!(!w.gate.snapshot().passed_stages.iter().any(|stage| stage == "load_check"), "{poison}");
        assert!(w.gate.snapshot().platform_failure.is_some(), "재지 못한 것은 플랫폼 실패다 {poison}");
    }
}

#[tokio::test]
async fn 지원_안_함과_효과_오류_시간_초과는_통과가_아니다() {
    // 지원 안 함: 실패한 확인 + 플랫폼 실패(통과로 접지 않는다)
    let w = world(&format!("[{LOAD}]")).await;
    *lock(&w.fx.supported) = Ok(false);
    track(&w);
    let text = feedback(&w.host.check().await);
    assert!(text.contains("부하 확인") && text.contains("지원하지 않습니다"), "{text}");
    assert!(w.gate.snapshot().platform_failure.is_some());
    assert!(lock(&w.fx.runs).is_empty(), "지원하지 않으면 러너를 부르지 않는다");
    assert_ne!(w.gate.last_outcome(), Some(crate::gate_state::Outcome::Pass));

    // 효과 오류(플랫폼): 통과가 아니다
    let w = world(&format!("[{LOAD}]")).await;
    *lock(&w.fx.runner) = Box::new(|_| Err(SandboxFailure::platform("도커가 응답하지 않습니다")));
    track(&w);
    let text = feedback(&w.host.check().await);
    assert!(text.contains("도커가 응답하지 않습니다"), "{text}");
    assert!(w.gate.snapshot().platform_failure.is_some());

    // 효과 오류(플랫폼이 아님): 실패한 확인이다
    let w = world(&format!("[{LOAD}]")).await;
    *lock(&w.fx.runner) = Box::new(|_| Err(SandboxFailure::new("'api' 서비스가 실행 중이 아닙니다")));
    track(&w);
    let text = feedback(&w.host.check().await);
    assert!(text.contains("실행 중이 아닙니다"), "{text}");
    assert!(!w.gate.snapshot().passed_stages.iter().any(|stage| stage == "load_check"));

    // 시간 초과
    let w = world_with(&format!("[{LOAD}]"), 40.0).await;
    w.fx.hang.store(true, Ordering::SeqCst);
    track(&w);
    let text = feedback(&w.host.check().await);
    assert!(text.contains("제한 시간"), "{text}");
    assert!(w.gate.snapshot().platform_failure.is_some());
}

#[tokio::test]
async fn 효과를_꽂지_않으면_통과가_아니라_Err다() {
    let w = world(&format!("[{LOAD}]")).await;
    *lock(&w.fx.supported) = Err(SandboxFailure::missing("부하 확인 지원 여부 읽기"));
    track(&w);
    assert!(matches!(w.host.check().await, Err(GateRunError::Hook(_))));
    assert_eq!(w.gate.last_outcome(), None);

    let w = world(&format!("[{LOAD}]")).await;
    *lock(&w.fx.runner) = Box::new(|_| Err(SandboxFailure::missing("부하 러너 실행")));
    track(&w);
    assert!(matches!(w.host.check().await, Err(GateRunError::Hook(_))));
    assert_eq!(w.gate.last_outcome(), None);
}

#[tokio::test]
async fn 긴_실행_중에_신호가_서면_Aborted로_닫는다() {
    let cancels: [(AbortKind, fn(&GateSignals)); 3] = [(AbortKind::SessionStop, |s| s.session_stop.cancel()), (AbortKind::RunCancel, |s| s.run_cancel.cancel()), (AbortKind::TurnDeadline, |s| s.turn_deadline.cancel())];
    for (kind, cancel) in cancels {
        let w = world(&format!("[{LOAD}]")).await;
        w.fx.hang.store(true, Ordering::SeqCst);
        track(&w);
        let signals = w.signals.clone();
        let (outcome, ()) = tokio::join!(w.host.check(), async move {
            tokio::time::sleep(Duration::from_millis(40)).await;
            cancel(&signals);
        });
        assert_eq!(outcome, Err(GateRunError::Aborted(kind)));
        assert_eq!(w.gate.last_outcome(), None);
    }
}
