//! 게이트 호스트의 동시 요청 확인 콜백(H6c-2c, ADR-314)의 단위·경계 시험. TS와 견주는 차등 시험은 `tests/gate_host_vectors.rs`다.
//! 훅에 요청을 직접 넣거나(`ask`) 호스트의 `check()`를 끝까지 돌려 응답·게이트 상태·효과 호출을 본다. 임시 폴더만 쓴다. docker·git·모델·네트워크를 쓰지 않는다.

use std::fs;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use jangseung_guard::js_json::{self, JsValue};

use super::service_http::{resolve_url, ServiceRequest, ServiceResponse, SERVICE_BODY_CAP};
use crate::gate_host::{AbortKind, GateEffects, GateHost, GateHostOptions, GateOutcome, GateRunError, GateSignals, SandboxFailure, SandboxFuture};
use crate::gate_state::{Gate, GateOptions};
use crate::readiness_io::StrayReport;
use crate::workspace_state::Workspace;

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

type Responder = Box<dyn Fn(&ServiceRequest, usize) -> Result<ServiceResponse, SandboxFailure> + Send + Sync>;

/// 대본대로 답하는 가짜 샌드박스. 요청마다 `responder(요청, 몇 번째 요청인지)`가 답한다
struct Fx {
    endpoint: Mutex<Result<String, SandboxFailure>>,
    endpoint_calls: Mutex<Vec<String>>,
    endpoint_hang: AtomicBool,
    requests: Mutex<Vec<ServiceRequest>>,
    responder: Mutex<Responder>,
    /// 이 번호(0부터)의 요청은 끝나지 않는다
    hang_at: Mutex<Option<usize>>,
    hang_all: AtomicBool,
    request_missing: AtomicBool,
    endpoint_missing: AtomicBool,
    started: AtomicUsize,
}

fn response(status: u16, text: &str) -> Result<ServiceResponse, SandboxFailure> {
    Ok(ServiceResponse { status, text: text.to_owned() })
}

impl Fx {
    fn new() -> Self {
        Self {
            endpoint: Mutex::new(Ok("http://127.0.0.1:1".to_owned())),
            endpoint_calls: Mutex::new(Vec::new()),
            endpoint_hang: AtomicBool::new(false),
            requests: Mutex::new(Vec::new()),
            responder: Mutex::new(Box::new(|_, _| response(200, "{}"))),
            hang_at: Mutex::new(None),
            hang_all: AtomicBool::new(false),
            request_missing: AtomicBool::new(false),
            endpoint_missing: AtomicBool::new(false),
            started: AtomicUsize::new(0),
        }
    }

    fn respond(&self, responder: impl Fn(&ServiceRequest, usize) -> Result<ServiceResponse, SandboxFailure> + Send + Sync + 'static) {
        *lock(&self.responder) = Box::new(responder);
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
    fn exec(&self, _service: String, _command: Vec<String>) -> SandboxFuture<crate::gate_host::ExecOutput> {
        Box::pin(async { Ok(crate::gate_host::ExecOutput { exit_code: Some(0), stdout: String::new(), stderr: String::new() }) })
    }
    fn endpoint(&self, service: String) -> SandboxFuture<String> {
        lock(&self.endpoint_calls).push(service);
        if self.endpoint_missing.load(Ordering::SeqCst) {
            return Box::pin(async { Err(SandboxFailure::missing("서비스 주소 풀기")) });
        }
        let result = lock(&self.endpoint).clone();
        let hang = self.endpoint_hang.load(Ordering::SeqCst);
        Box::pin(async move {
            if hang {
                std::future::pending::<()>().await;
            }
            result
        })
    }
    fn request_service(&self, request: ServiceRequest) -> SandboxFuture<ServiceResponse> {
        let index = self.started.fetch_add(1, Ordering::SeqCst);
        lock(&self.requests).push(request.clone());
        if self.request_missing.load(Ordering::SeqCst) {
            return Box::pin(async { Err(SandboxFailure::missing("서비스 HTTP 요청")) });
        }
        let result = (lock(&self.responder))(&request, index);
        let hang = self.hang_all.load(Ordering::SeqCst) || *lock(&self.hang_at) == Some(index);
        Box::pin(async move {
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

const API: &str = r#"[["api",{"path":"api","template":"fastapi"}],["web",{"path":"web","template":"nextjs"}]]"#;
/// 한 번만 성공해야 하는 구매 요청 세 개
const BUY: &str = r#"{"name":"buy","service":"api","method":"POST","path":"/buy","concurrent":3,"headers":{"x-test":"1"},"body":"{\"id\":1}","expect":{"successCount":{"exactly":1},"allStatusIn":[201,409]}}"#;
const UNIT: &str = r#"{"name":"unit","service":"api","command":["npm","test"]}"#;

fn parse(text: &str) -> JsValue {
    js_json::parse_native(text).unwrap()
}

async fn world_with(workflow: &str, request_timeout_ms: f64) -> W {
    let tmp = tempfile::tempdir().unwrap();
    let root = fs::canonicalize(tmp.path()).unwrap();
    let project = parse(&format!(r#"{{"root":{:?},"composePath":"compose.yaml","spec":{{"workflow":{workflow}}},"managed":{API}}}"#, root.to_string_lossy()));
    let workspace = Arc::new(Workspace::new(&root));
    let gate = Arc::new(Gate::create(GateOptions { project, workspace, allow_breaking: false, max_verify_attempts: 3, allow_check_changes: false, light: false, recheck: false }).await.unwrap());
    let fx = Arc::new(Fx::new());
    let signals = GateSignals::default();
    let host = GateHost::new(gate.clone(), fx.clone(), GateHostOptions { retry_delay_ms: 1.0, signals: signals.clone(), cwd: root.to_string_lossy().into_owned(), request_timeout_ms, ..GateHostOptions::default() });
    W { _tmp: tmp, gate, fx, host, signals }
}

async fn world(checks: &str) -> W {
    world_with(&format!(r#"{{"concurrencyChecks":{checks}}}"#), 15_000.0).await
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

fn track(w: &W) {
    w.gate.workspace().track_external_changes(&["api/a.py".to_owned()]).unwrap();
}

/// 주소를 발급받고(`declaredEndpoint`) 경로를 푼다(`declaredResolveUrl`). 승인한 href를 돌려준다
async fn approved(run: &Arc<crate::gate_host::HookRun>, path: &str) -> String {
    assert!(is_ok(&ask(run, r#"{"op":"declaredEndpoint","service":"api"}"#).await));
    let answer = ask(run, &format!(r#"{{"op":"declaredResolveUrl","base":"http://127.0.0.1:1","path":{path:?}}}"#)).await;
    assert_eq!(answer.prop("sameOrigin"), Some(&JsValue::Bool(true)), "{answer:?}");
    answer.prop("href").and_then(JsValue::as_str).unwrap().to_owned()
}

fn request_for(href: &str, extra: &str) -> String {
    format!(r#"{{"op":"declaredRequest","href":{href:?},"method":"POST"{extra}}}"#)
}

// ── declaredBegin ───────────────────────────────────────────────────────

#[tokio::test]
async fn 동시_요청_확인은_계획에_선언_그대로_담긴다() {
    let w = world_with(&format!(r#"{{"tests":[{UNIT}],"concurrencyChecks":[{BUY}]}}"#), 15_000.0).await;
    let answer = ask(&w.host.hook_run(), r#"{"op":"declaredBegin"}"#).await;
    let expected = format!(r#"{{"ok":true,"pages":[],"pageChecks":[],"auto":null,"tests":[{UNIT}],"concurrency":[{BUY}],"loads":[],"property":[]}}"#);
    assert_eq!(answer, parse(&expected));
    let w = world("[]").await;
    assert_eq!(ask(&w.host.hook_run(), r#"{"op":"declaredBegin"}"#).await, parse(r#"{"ok":true,"pages":[],"pageChecks":[],"auto":null,"tests":[],"concurrency":[],"loads":[],"property":[]}"#));
}

#[tokio::test]
async fn 화면_부하_자동_선언이_섞이면_여전히_fatal이다() {
    for other in [r#""pageChecks":[{"service":"web","path":"/","mode":"http"}]"#, r#""loadChecks":[{"name":"l"}]"#, r#""autoPageChecks":{"service":"web","mode":"http"}"#] {
        let w = world_with(&format!(r#"{{"concurrencyChecks":[{BUY}],{other}}}"#), 15_000.0).await;
        let run = w.host.hook_run();
        assert!(is_fatal(&ask(&run, r#"{"op":"declaredBegin"}"#).await), "{other}");
        assert!(matches!(run.first_error(), Some(GateRunError::Hook(_))), "{other}");
        // 다른 선언이 섞이면 동시 요청 콜백도 열지 않는다(부를 때의 선언에서 읽는다)
        assert!(is_fatal(&ask(&w.host.hook_run(), r#"{"op":"declaredEndpoint","service":"api"}"#).await), "{other}");
        assert!(lock(&w.fx.endpoint_calls).is_empty(), "{other}");
    }
}

#[tokio::test]
async fn 모르는_모양의_동시_요청_선언은_빈_계획이_아니라_fatal이다() {
    for checks in [r#"{}"#, r#""buy""#, r#"[5]"#, r#"[{"service":"api"}]"#, r#"[{"name":"b"}]"#, r#"[{"name":"b","service":7}]"#, r#"[{"name":7,"service":"api"}]"#, r#"[null]"#] {
        let w = world("[]").await;
        w.gate.with_state(|state| state.project = parse(&format!(r#"{{"root":"/x","spec":{{"workflow":{{"concurrencyChecks":{checks}}}}},"managed":[]}}"#)));
        assert!(is_fatal(&ask(&w.host.hook_run(), r#"{"op":"declaredBegin"}"#).await), "{checks}");
    }
}

#[tokio::test]
async fn 선언은_부를_때의_프로젝트에서_읽는다() {
    let w = world(&format!("[{BUY}]")).await;
    let run = w.host.hook_run();
    assert!(is_ok(&ask(&run, r#"{"op":"declaredEndpoint","service":"api"}"#).await));
    w.gate.with_state(|state| state.project = parse(r#"{"root":"/x","spec":{"workflow":{"concurrencyChecks":[{"name":"o","service":"web"}]}},"managed":[]}"#));
    assert!(is_fatal(&ask(&run, r#"{"op":"declaredEndpoint","service":"api"}"#).await), "옛 선언의 서비스를 열었다");
    assert_eq!(lock(&w.fx.endpoint_calls).len(), 1);
}

// ── declaredEndpoint ────────────────────────────────────────────────────

#[tokio::test]
async fn 서비스_주소는_선언한_서비스만_효과로_푼다() {
    let w = world(&format!("[{BUY}]")).await;
    let run = w.host.hook_run();
    assert_eq!(ask(&run, r#"{"op":"declaredEndpoint","service":"api"}"#).await, parse(r#"{"ok":true,"url":"http://127.0.0.1:1"}"#));
    for request in [r#"{"op":"declaredEndpoint","service":"web"}"#, r#"{"op":"declaredEndpoint","service":"ghost"}"#, r#"{"op":"declaredEndpoint","service":7}"#, r#"{"op":"declaredEndpoint"}"#] {
        assert!(is_fatal(&ask(&w.host.hook_run(), request).await), "{request}");
    }
    assert_eq!(*lock(&w.fx.endpoint_calls), vec!["api".to_owned()], "선언하지 않은 서비스가 효과까지 갔다");
}

#[tokio::test]
async fn 주소_효과_오류는_값이고_가려서_내보내며_이어져_있지_않으면_fatal이다() {
    let w = world(&format!("[{BUY}]")).await;
    *lock(&w.fx.endpoint) = Err(SandboxFailure::platform("도커 SECRET 끊김"));
    let answer = ask(&w.host.hook_run(), r#"{"op":"declaredEndpoint","service":"api"}"#).await;
    assert!(is_failed(&answer));
    assert_eq!(message_of(&answer), "도커 *** 끊김");
    w.fx.endpoint_missing.store(true, Ordering::SeqCst);
    let run = w.host.hook_run();
    assert!(is_fatal(&ask(&run, r#"{"op":"declaredEndpoint","service":"api"}"#).await));
    assert!(matches!(run.first_error(), Some(GateRunError::Hook(message)) if message.contains("이어져 있지 않습니다")));
}

#[tokio::test]
async fn http_주소가_아니거나_호스트가_없거나_사용자_정보가_있으면_발급하지_않는다() {
    for url in ["file:///etc/passwd", "ftp://127.0.0.1/", "javascript:1", "data:text/plain,x", "not a url", "", "http://", "http://user:pw@127.0.0.1:1", "http://user@127.0.0.1:1"] {
        let w = world(&format!("[{BUY}]")).await;
        *lock(&w.fx.endpoint) = Ok(url.to_owned());
        let run = w.host.hook_run();
        assert!(is_failed(&ask(&run, r#"{"op":"declaredEndpoint","service":"api"}"#).await), "{url}");
        // 발급하지 않았으므로 그 주소를 기준으로 풀 수 없다
        assert!(is_fatal(&ask(&run, &format!(r#"{{"op":"declaredResolveUrl","base":{url:?},"path":"/x"}}"#)).await), "{url}");
    }
}

/// 한 `check()`가 기억하는 발급·승인 주소에는 상한이 있다(넘으면 값이 아니라 fatal). 같은 주소를 다시 받는 것은 세지 않는다
#[tokio::test]
async fn 발급과_승인_주소는_상한을_넘으면_fatal이다() {
    let w = world(&format!("[{BUY}]")).await;
    let run = w.host.hook_run();
    for port in 1..=1024 {
        *lock(&w.fx.endpoint) = Ok(format!("http://127.0.0.1:{port}"));
        assert!(is_ok(&ask(&run, r#"{"op":"declaredEndpoint","service":"api"}"#).await), "{port}");
    }
    // 이미 발급한 주소는 다시 받아도 세지 않는다
    *lock(&w.fx.endpoint) = Ok("http://127.0.0.1:1".to_owned());
    assert!(is_ok(&ask(&run, r#"{"op":"declaredEndpoint","service":"api"}"#).await));
    *lock(&w.fx.endpoint) = Ok("http://127.0.0.1:1025".to_owned());
    assert!(is_fatal(&ask(&run, r#"{"op":"declaredEndpoint","service":"api"}"#).await));

    let run = w.host.hook_run();
    *lock(&w.fx.endpoint) = Ok("http://127.0.0.1:1".to_owned());
    assert!(is_ok(&ask(&run, r#"{"op":"declaredEndpoint","service":"api"}"#).await));
    for n in 0..1024 {
        assert!(is_ok(&ask(&run, &format!(r#"{{"op":"declaredResolveUrl","base":"http://127.0.0.1:1","path":"/p{n}"}}"#)).await), "{n}");
    }
    assert!(is_ok(&ask(&run, r#"{"op":"declaredResolveUrl","base":"http://127.0.0.1:1","path":"/p0"}"#).await));
    assert!(is_fatal(&ask(&run, r#"{"op":"declaredResolveUrl","base":"http://127.0.0.1:1","path":"/p1024"}"#).await));
}

#[tokio::test]
async fn 주소_풀기도_세_신호가_먹힌다() {
    let cancels: [fn(&GateSignals); 3] = [|s| s.session_stop.cancel(), |s| s.run_cancel.cancel(), |s| s.turn_deadline.cancel()];
    for cancel in cancels {
        let w = world(&format!("[{BUY}]")).await;
        cancel(&w.signals);
        assert!(is_failed(&ask(&w.host.hook_run(), r#"{"op":"declaredEndpoint","service":"api"}"#).await));
        assert!(lock(&w.fx.endpoint_calls).is_empty(), "이미 선 신호인데 효과를 시작했다");
        let w = world(&format!("[{BUY}]")).await;
        w.fx.endpoint_hang.store(true, Ordering::SeqCst);
        let run = w.host.hook_run();
        let signals = w.signals.clone();
        let (answer, ()) = tokio::join!(ask(&run, r#"{"op":"declaredEndpoint","service":"api"}"#), async move {
            tokio::time::sleep(Duration::from_millis(30)).await;
            cancel(&signals);
        });
        assert!(is_failed(&answer), "{answer:?}");
    }
}

// ── declaredResolveUrl ──────────────────────────────────────────────────

#[tokio::test]
async fn 주소_풀기는_발급한_주소를_기준으로만_한다() {
    let w = world(&format!("[{BUY}]")).await;
    let run = w.host.hook_run();
    // 발급하기 전에는 어떤 기준도 받지 않는다
    assert!(is_fatal(&ask(&run, r#"{"op":"declaredResolveUrl","base":"http://127.0.0.1:1","path":"/x"}"#).await));
    assert!(is_ok(&ask(&run, r#"{"op":"declaredEndpoint","service":"api"}"#).await));
    assert_eq!(ask(&run, r#"{"op":"declaredResolveUrl","base":"http://127.0.0.1:1","path":"/buy"}"#).await, parse(r#"{"ok":true,"href":"http://127.0.0.1:1/buy","sameOrigin":true}"#));
    for request in [
        r#"{"op":"declaredResolveUrl","base":"http://evil.example","path":"/x"}"#,
        r#"{"op":"declaredResolveUrl","base":"http://127.0.0.1:2","path":"/x"}"#,
        r#"{"op":"declaredResolveUrl","base":"http://127.0.0.1:1/","path":"/x"}"#,
        r#"{"op":"declaredResolveUrl","path":"/x"}"#,
        r#"{"op":"declaredResolveUrl","base":"http://127.0.0.1:1"}"#,
        r#"{"op":"declaredResolveUrl","base":"http://127.0.0.1:1","path":7}"#,
    ] {
        assert!(is_fatal(&ask(&run, request).await), "{request}");
    }
    // 새 `check()`의 훅은 앞 훅이 발급한 주소를 모른다
    assert!(is_fatal(&ask(&w.host.hook_run(), r#"{"op":"declaredResolveUrl","base":"http://127.0.0.1:1","path":"/x"}"#).await));
}

#[test]
fn 출처가_다르거나_알아볼_수_없으면_같은_출처가_아니다() {
    let base = "http://127.0.0.1:1";
    for (path, same) in [
        ("/buy", true),
        ("buy", true),
        ("../x?y=1#z", true),
        ("", true),
        ("http://127.0.0.1:1/ok", true),
        ("http://127.0.0.1:1/@x", true),
        ("//evil.example/x", false),
        ("http://evil.example/x", false),
        ("http://127.0.0.1:2/x", false),
        ("http://127.0.0.1/x", false),
        ("https://127.0.0.1:1/x", false),
        ("http://localhost:1/x", false),
        ("http://127.0.0.1:1@evil.example/x", false),
        ("http://user:pw@127.0.0.1:1/x", false),
        ("http://user@127.0.0.1:1/x", false),
        ("\\\\evil.example\\x", false),
        ("/\\evil.example/x", false),
        ("file:///etc/passwd", false),
        ("data:text/plain,x", false),
        ("javascript:alert(1)", false),
        ("blob:http://127.0.0.1:1/uuid", false),
        ("ftp://127.0.0.1:1/x", false),
    ] {
        match resolve_url(base, path) {
            Ok((href, got)) => assert_eq!(got, same, "{path:?} -> {href}"),
            Err(_) => assert!(!same, "{path:?}"),
        }
    }
    // 기준이 불투명 출처이거나 풀 수 없으면 같다고 하지 않는다(JS는 둘 다 `"null"`이라 같다고 읽는다)
    for base in ["data:text/plain,x", "file:///a", "blob:http://127.0.0.1:1/u"] {
        match resolve_url(base, "") {
            Ok((_, same)) => assert!(!same, "{base}"),
            Err(_) => {}
        }
        match resolve_url(base, base) {
            Ok((_, same)) => assert!(!same, "{base}"),
            Err(_) => {}
        }
    }
    // 출처가 같아도 http(s)가 아니면 열지 않는다(`ws:`·`ftp:`도 튜플 출처다)
    for base in ["ws://127.0.0.1:1", "wss://127.0.0.1:1", "ftp://127.0.0.1:1"] {
        assert_eq!(resolve_url(base, "/x").map(|(_, same)| same), Ok(false), "{base}");
    }
    assert!(resolve_url("not a url", "/x").is_err());
    assert!(resolve_url(base, "http://").is_err());
}

#[tokio::test]
async fn 풀지_못하는_경로는_값이고_다른_출처는_승인하지_않는다() {
    let w = world(&format!("[{BUY}]")).await;
    let run = w.host.hook_run();
    assert!(is_ok(&ask(&run, r#"{"op":"declaredEndpoint","service":"api"}"#).await));
    let answer = ask(&run, r#"{"op":"declaredResolveUrl","base":"http://127.0.0.1:1","path":"http://"}"#).await;
    assert!(is_failed(&answer), "{answer:?}");
    let outside = ask(&run, r#"{"op":"declaredResolveUrl","base":"http://127.0.0.1:1","path":"http://evil.example/x"}"#).await;
    assert_eq!(outside, parse(r#"{"ok":true,"href":"http://evil.example/x","sameOrigin":false}"#));
    // 다른 출처의 href는 승인되지 않았으므로 요청하지 못한다(효과까지 가지 않는다)
    assert!(is_fatal(&ask(&run, &request_for("http://evil.example/x", "")).await));
    assert!(lock(&w.fx.requests).is_empty());
}

// ── declaredRequest ─────────────────────────────────────────────────────

#[tokio::test]
async fn 요청은_출처를_확인한_주소와_글자까지_같을_때만_효과로_간다() {
    let w = world(&format!("[{BUY}]")).await;
    w.fx.respond(|_, _| response(201, r#"{"stock":0}"#));
    let run = w.host.hook_run();
    let href = approved(&run, "/buy").await;
    let answer = ask(&run, &request_for(&href, r#","headers":{"x-test":"1"},"body":"{\"id\":1}""#)).await;
    assert_eq!(answer, parse(r#"{"ok":true,"status":201,"text":"{\"stock\":0}"}"#));
    assert_eq!(*lock(&w.fx.requests), vec![ServiceRequest { href: href.clone(), method: "POST".to_owned(), headers: vec![("x-test".to_owned(), "1".to_owned())], body: Some("{\"id\":1}".to_owned()) }]);
    // 승인하지 않은 주소는 한 글자만 달라도 효과까지 가지 않는다
    for other in ["http://127.0.0.1:1/buy?x=1", "http://127.0.0.1:1/other", "http://127.0.0.1:1/buy/", "http://127.0.0.1:1", "http://evil.example/buy", "https://127.0.0.1:1/buy", "/buy", ""] {
        assert!(is_fatal(&ask(&run, &request_for(other, "")).await), "{other}");
    }
    assert!(is_fatal(&ask(&run, r#"{"op":"declaredRequest","method":"GET"}"#).await));
    assert!(is_fatal(&ask(&run, r#"{"op":"declaredRequest","href":7,"method":"GET"}"#).await));
    assert_eq!(lock(&w.fx.requests).len(), 1, "승인하지 않은 요청이 효과까지 갔다");
    // 새 훅은 앞 훅의 승인을 모른다
    assert!(is_fatal(&ask(&w.host.hook_run(), &request_for(&href, "")).await));
    assert_eq!(lock(&w.fx.requests).len(), 1);
}

#[tokio::test]
async fn 요청의_메서드_머리_본문_모양이_틀리면_fatal이고_GET은_본문을_보내지_않는다() {
    let w = world(&format!("[{BUY}]")).await;
    let run = w.host.hook_run();
    let href = approved(&run, "/buy").await;
    for extra in [r#","method":"TRACE""#, r#","method":"CONNECT""#, r#","method":"get""#, r#","method":7"#, r#","headers":"x""#, r#","headers":{"a":1}"#, r#","headers":[]"#, r#","body":5"#, r#","body":null"#] {
        let request = if extra.contains("method") { format!(r#"{{"op":"declaredRequest","href":{href:?}{extra}}}"#) } else { request_for(&href, extra) };
        assert!(is_fatal(&ask(&run, &request).await), "{extra}");
    }
    assert!(is_fatal(&ask(&run, &format!(r#"{{"op":"declaredRequest","href":{href:?}}}"#)).await), "method가 없다");
    let too_many: String = (0..40).map(|n| format!(r#""h{n}":"v""#)).collect::<Vec<_>>().join(",");
    assert!(is_fatal(&ask(&run, &request_for(&href, &format!(r#","headers":{{{too_many}}}"#))).await));
    assert!(is_fatal(&ask(&run, &request_for(&href, &format!(r#","body":"{}""#, "x".repeat(SERVICE_BODY_CAP + 1)))).await));
    assert!(lock(&w.fx.requests).is_empty(), "틀린 모양이 효과까지 갔다");
    // 머리의 이름·값이 틀리면 옛 fetch가 던진다: 통과가 아니라 실패다
    for headers in [r#"{"bad name":"v"}"#, r#"{"a":"x\r\nb: c"}"#, r#"{"a":"x\ny"}"#, r#"{"":"v"}"#, r#"{"a:b":"v"}"#] {
        assert!(is_failed(&ask(&run, &request_for(&href, &format!(r#","headers":{headers}"#))).await), "{headers}");
    }
    assert!(lock(&w.fx.requests).is_empty());
    // GET은 본문을 보내지 않는다. 머리가 없으면 비어 있다
    let get = ask(&run, &format!(r#"{{"op":"declaredRequest","href":{href:?},"method":"GET","body":"{{}}"}}"#)).await;
    assert!(is_ok(&get));
    assert_eq!(lock(&w.fx.requests)[0].body, None);
    assert!(lock(&w.fx.requests)[0].headers.is_empty());
    let put = ask(&run, &format!(r#"{{"op":"declaredRequest","href":{href:?},"method":"PUT","headers":null}}"#)).await;
    assert!(is_ok(&put));
    assert_eq!(lock(&w.fx.requests)[1].body, None);
}

#[tokio::test]
async fn 요청_효과_오류는_값이고_가려서_내보내며_이어져_있지_않으면_fatal이다() {
    let w = world(&format!("[{BUY}]")).await;
    w.fx.respond(|_, _| Err(SandboxFailure::new("연결 SECRET 거절")));
    let run = w.host.hook_run();
    let href = approved(&run, "/buy").await;
    let answer = ask(&run, &request_for(&href, "")).await;
    assert!(is_failed(&answer));
    assert_eq!(message_of(&answer), "연결 *** 거절");
    w.fx.request_missing.store(true, Ordering::SeqCst);
    let run = w.host.hook_run();
    let href = approved(&run, "/buy").await;
    assert!(is_fatal(&ask(&run, &request_for(&href, "")).await));
    assert!(matches!(run.first_error(), Some(GateRunError::Hook(message)) if message.contains("이어져 있지 않습니다")));
}

#[tokio::test]
async fn 읽지_못한_상태_코드와_상한을_넘은_본문은_실패다() {
    for (status, text) in [(0_u16, "x".to_owned()), (99, "x".to_owned()), (600, "x".to_owned()), (200, "y".repeat(SERVICE_BODY_CAP + 1))] {
        let w = world(&format!("[{BUY}]")).await;
        w.fx.respond(move |_, _| Ok(ServiceResponse { status, text: text.clone() }));
        let run = w.host.hook_run();
        let href = approved(&run, "/buy").await;
        assert!(is_failed(&ask(&run, &request_for(&href, "")).await), "{status}");
    }
    // 상한 안이면 본문을 자르지 않고 그대로 돌려준다. 리다이렉트도 따라가지 않고 상태를 그대로 돌려준다
    let w = world(&format!("[{BUY}]")).await;
    w.fx.respond(|_, _| Ok(ServiceResponse { status: 302, text: "y".repeat(SERVICE_BODY_CAP) }));
    let run = w.host.hook_run();
    let href = approved(&run, "/buy").await;
    let answer = ask(&run, &request_for(&href, "")).await;
    assert_eq!(answer.prop("status"), Some(&JsValue::Num(302.0)));
    assert_eq!(answer.prop("text").and_then(JsValue::as_str).map(str::len), Some(SERVICE_BODY_CAP));
}

#[tokio::test]
async fn 요청_시간_상한을_넘기면_실패다() {
    let w = world_with(&format!(r#"{{"concurrencyChecks":[{BUY}]}}"#), 30.0).await;
    w.fx.hang_all.store(true, Ordering::SeqCst);
    let run = w.host.hook_run();
    let href = approved(&run, "/buy").await;
    let answer = ask(&run, &request_for(&href, "")).await;
    assert!(is_failed(&answer), "{answer:?}");
    assert!(message_of(&answer).contains("안에 끝나지"), "{}", message_of(&answer));
    assert!(run.first_error().is_none());
    for bad in [0.0, -1.0, f64::NAN, f64::INFINITY] {
        let w = world_with(&format!(r#"{{"concurrencyChecks":[{BUY}]}}"#), bad).await;
        let run = w.host.hook_run();
        let href = approved(&run, "/buy").await;
        assert!(is_fatal(&ask(&run, &request_for(&href, "")).await), "{bad}");
        assert!(lock(&w.fx.requests).is_empty());
    }
}

#[tokio::test]
async fn 요청도_세_신호가_시작_전에도_기다리는_중에도_먹힌다() {
    let cancels: [fn(&GateSignals); 3] = [|s| s.session_stop.cancel(), |s| s.run_cancel.cancel(), |s| s.turn_deadline.cancel()];
    for cancel in cancels {
        let w = world(&format!("[{BUY}]")).await;
        let run = w.host.hook_run();
        let href = approved(&run, "/buy").await;
        cancel(&w.signals);
        let answer = ask(&run, &request_for(&href, "")).await;
        assert!(is_failed(&answer), "{answer:?}");
        assert!(lock(&w.fx.requests).is_empty(), "이미 선 신호인데 요청을 보냈다");
        let w = world(&format!("[{BUY}]")).await;
        w.fx.hang_all.store(true, Ordering::SeqCst);
        let run = w.host.hook_run();
        let href = approved(&run, "/buy").await;
        let signals = w.signals.clone();
        let body = request_for(&href, "");
        let (answer, ()) = tokio::join!(ask(&run, &body), async move {
            tokio::time::sleep(Duration::from_millis(30)).await;
            cancel(&signals);
        });
        assert!(is_failed(&answer), "{answer:?}");
        assert!(!is_fatal(&answer));
    }
}

// ── check() 끝까지 ──────────────────────────────────────────────────────

fn feedback(outcome: &Result<GateOutcome, GateRunError>) -> String {
    match outcome {
        Ok(GateOutcome::Retry { feedback }) => feedback.clone(),
        other => panic!("재시도여야 한다: {other:?}"),
    }
}

fn passed(w: &W) -> bool {
    w.gate.snapshot().passed_stages.iter().any(|stage| stage == "concurrency_check")
}

/// 첫 요청만 201이고 나머지는 409인 서비스
fn one_winner(w: &W) {
    w.fx.respond(|_, index| if index == 0 { response(201, "{}") } else { response(409, "{}") });
}

#[tokio::test]
async fn 기대대로면_통과하고_요청은_선언한_횟수와_모양으로_나간다() {
    let w = world(&format!("[{BUY}]")).await;
    one_winner(&w);
    track(&w);
    assert_eq!(w.host.check().await, Ok(GateOutcome::Pass));
    assert!(passed(&w));
    let sent = lock(&w.fx.requests).clone();
    assert_eq!(sent.len(), 3);
    assert!(sent.iter().all(|request| request.href == "http://127.0.0.1:1/buy" && request.method == "POST" && request.body.as_deref() == Some("{\"id\":1}")));
    assert_eq!(*lock(&w.fx.endpoint_calls), vec!["api".to_owned()]);
}

#[tokio::test]
async fn 기대를_어기면_통과가_아니다() {
    // 모두 성공: exactly 1 위반
    let w = world(&format!("[{BUY}]")).await;
    w.fx.respond(|_, _| response(201, "{}"));
    track(&w);
    let text = feedback(&w.host.check().await);
    assert!(text.contains("성공 3/3") && text.contains("정확히 1"), "{text}");
    assert!(!passed(&w));
    // 모두 실패: 성공 0
    let w = world(&format!("[{BUY}]")).await;
    w.fx.respond(|_, _| response(409, "{}"));
    track(&w);
    assert!(feedback(&w.host.check().await).contains("성공 0/3"));
    assert!(!passed(&w));
    // 기대 밖 상태
    let w = world(&format!("[{BUY}]")).await;
    w.fx.respond(|_, index| if index == 0 { response(201, "{}") } else { response(500, "{}") });
    track(&w);
    assert!(feedback(&w.host.check().await).contains("기대 밖 상태 코드: 500"));
    assert!(!passed(&w));
}

#[tokio::test]
async fn 요청_여럿_가운데_일부만_응답해도_통과가_아니다() {
    // 하나는 효과 오류, 둘은 기대대로 응답(성공 1·409 1)
    let w = world(&format!("[{BUY}]")).await;
    w.fx.respond(|_, index| match index {
        0 => response(201, "{}"),
        1 => response(409, "{}"),
        _ => Err(SandboxFailure::new("연결이 끊겼습니다")),
    });
    track(&w);
    let text = feedback(&w.host.check().await);
    assert!(text.contains("연결이 끊겼습니다"), "{text}");
    assert!(!passed(&w));
    assert_eq!(w.gate.snapshot().passed_stages.iter().filter(|stage| *stage == "concurrency_check").count(), 0);
    // 하나는 시간 초과(끝나지 않음), 둘은 응답
    let w = world_with(&format!(r#"{{"concurrencyChecks":[{BUY}]}}"#), 40.0).await;
    one_winner(&w);
    *lock(&w.fx.hang_at) = Some(2);
    track(&w);
    let text = feedback(&w.host.check().await);
    assert!(text.contains("안에 끝나지"), "{text}");
    assert!(!passed(&w));
    // 상한을 넘은 본문 하나
    let w = world(&format!("[{BUY}]")).await;
    w.fx.respond(|_, index| if index == 2 { Ok(ServiceResponse { status: 409, text: "z".repeat(SERVICE_BODY_CAP + 1) }) } else if index == 0 { response(201, "{}") } else { response(409, "{}") });
    track(&w);
    assert!(feedback(&w.host.check().await).contains("상한"));
    assert!(!passed(&w));
}

#[tokio::test]
async fn 전부_실패하거나_주소를_풀지_못해도_통과가_아니다() {
    let w = world(&format!("[{BUY}]")).await;
    w.fx.respond(|_, _| Err(SandboxFailure::new("연결 거절")));
    track(&w);
    assert!(feedback(&w.host.check().await).contains("연결 거절"));
    assert!(!passed(&w));
    let w = world(&format!("[{BUY}]")).await;
    *lock(&w.fx.endpoint) = Err(SandboxFailure::platform("컨테이너가 없습니다"));
    track(&w);
    assert!(matches!(w.host.check().await, Ok(GateOutcome::Retry { .. }) | Ok(GateOutcome::Exhausted { .. })));
    assert!(!passed(&w));
    assert!(lock(&w.fx.requests).is_empty());
}

#[tokio::test]
async fn 선언한_서비스_밖으로_나가는_경로는_요청하지_않고_통과가_아니다() {
    for path in ["//evil.example/buy", "http://evil.example/buy", "http://127.0.0.1:2/buy", "http://user:pw@127.0.0.1:1/buy", "file:///etc/passwd"] {
        let check = BUY.replace("/buy", path);
        let w = world(&format!("[{check}]")).await;
        w.fx.respond(|_, _| response(201, "{}"));
        track(&w);
        let text = feedback(&w.host.check().await);
        assert!(text.contains("path must stay on the service host"), "{path}: {text}");
        assert!(lock(&w.fx.requests).is_empty(), "{path}: 선언한 서비스 밖으로 요청이 나갔다");
        assert!(!passed(&w));
    }
}

#[tokio::test]
async fn 읽을_값_확인도_같은_출처만_요청한다() {
    let then_ok = BUY.replace(r#""allStatusIn":[201,409]"#, r#""allStatusIn":[201,409],"then":{"path":"/stock","jsonPath":"stock","equals":0}"#);
    let w = world(&format!("[{then_ok}]")).await;
    w.fx.respond(|request, index| if request.method == "GET" { response(200, r#"{"stock":0}"#) } else if index == 0 { response(201, "{}") } else { response(409, "{}") });
    track(&w);
    assert_eq!(w.host.check().await, Ok(GateOutcome::Pass));
    assert_eq!(lock(&w.fx.requests).last().unwrap().href, "http://127.0.0.1:1/stock");
    // 값이 다르면 통과가 아니다
    let w = world(&format!("[{then_ok}]")).await;
    w.fx.respond(|request, index| if request.method == "GET" { response(200, r#"{"stock":5}"#) } else if index == 0 { response(201, "{}") } else { response(409, "{}") });
    track(&w);
    assert!(feedback(&w.host.check().await).contains("stock"));
    assert!(!passed(&w));
    // 다른 출처로 나가는 읽기 경로는 요청하지 않는다
    let then_out = BUY.replace(r#""allStatusIn":[201,409]"#, r#""allStatusIn":[201,409],"then":{"path":"//evil.example/stock","jsonPath":"stock","equals":0}"#);
    let w = world(&format!("[{then_out}]")).await;
    one_winner(&w);
    track(&w);
    assert!(feedback(&w.host.check().await).contains("path must stay on the service host"));
    assert!(lock(&w.fx.requests).iter().all(|request| request.method == "POST"));
    assert!(!passed(&w));
}

#[tokio::test]
async fn 요청을_보낼_곳을_꽂지_않으면_통과가_아니라_Err다() {
    let w = world(&format!("[{BUY}]")).await;
    w.fx.request_missing.store(true, Ordering::SeqCst);
    track(&w);
    match w.host.check().await {
        Err(GateRunError::Hook(message)) => assert!(message.contains("이어져 있지 않습니다"), "{message}"),
        other => panic!("{other:?}"),
    }
    assert_eq!(w.gate.last_outcome(), None);
    let w = world(&format!("[{BUY}]")).await;
    w.fx.endpoint_missing.store(true, Ordering::SeqCst);
    track(&w);
    assert!(matches!(w.host.check().await, Err(GateRunError::Hook(_))));
    assert_eq!(w.gate.last_outcome(), None);
    assert!(!passed(&w));
}

#[tokio::test]
async fn 시험과_함께_선언해도_끝까지_돈다() {
    let w = world_with(&format!(r#"{{"tests":[{UNIT}],"concurrencyChecks":[{BUY}]}}"#), 15_000.0).await;
    one_winner(&w);
    track(&w);
    assert_eq!(w.host.check().await, Ok(GateOutcome::Pass));
    let stages = w.gate.snapshot().passed_stages;
    assert!(stages.iter().any(|stage| stage == "test") && stages.iter().any(|stage| stage == "concurrency_check"), "{stages:?}");
    // 동시 요청 하나가 실패하면 시험이 통과해도 통과가 아니다
    let w = world_with(&format!(r#"{{"tests":[{UNIT}],"concurrencyChecks":[{BUY}]}}"#), 15_000.0).await;
    w.fx.respond(|_, _| response(201, "{}"));
    track(&w);
    assert!(matches!(w.host.check().await, Ok(GateOutcome::Retry { .. })));
    assert!(!passed(&w));
}

#[tokio::test]
async fn 긴_요청_중에_신호가_서면_Aborted로_닫는다() {
    let cancels: [(AbortKind, fn(&GateSignals)); 3] = [(AbortKind::SessionStop, |s| s.session_stop.cancel()), (AbortKind::RunCancel, |s| s.run_cancel.cancel()), (AbortKind::TurnDeadline, |s| s.turn_deadline.cancel())];
    for (kind, cancel) in cancels {
        let w = world(&format!("[{BUY}]")).await;
        w.fx.hang_all.store(true, Ordering::SeqCst);
        track(&w);
        let signals = w.signals.clone();
        let (outcome, ()) = tokio::join!(w.host.check(), async move {
            tokio::time::sleep(Duration::from_millis(40)).await;
            cancel(&signals);
        });
        assert_eq!(outcome, Err(GateRunError::Aborted(kind)));
        assert_eq!(w.gate.last_outcome(), None);
        assert!(!passed(&w));
    }
}
