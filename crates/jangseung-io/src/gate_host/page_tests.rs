//! 게이트 호스트의 화면 확인 콜백(H6c-3a, ADR-317)의 단위·경계 시험. TS와 견주는 차등 시험은 `tests/gate_host_vectors.rs`다.
//! 훅에 요청을 직접 넣어(`ask`) 응답·효과 호출을 본다. 임시 폴더만 쓴다. docker·git·모델·네트워크·진짜 브라우저를 쓰지 않는다.

use std::fs;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use jangseung_guard::js_json::{self, JsValue};

use super::page_types::{BrowserFailure, BrowserFuture, BrowserRunOutput, BrowserRunRequest, BrowserStep};
use super::service_http::{ServiceRequest, ServiceResponse, PAGE_BODY_CAP};
use crate::gate_host::{GateEffects, GateHost, GateHostOptions, GateRunError, GateSignals, SandboxFailure, SandboxFuture};
use crate::gate_state::{Gate, GateOptions};
use crate::readiness_io::StrayReport;
use crate::workspace_state::Workspace;

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

type Browser = Box<dyn Fn(&BrowserRunRequest) -> Result<BrowserRunOutput, BrowserFailure> + Send + Sync>;

struct Fx {
    /// 서비스 이름 → 주소(없으면 `http://127.0.0.1:1`)
    endpoints: Mutex<Vec<(String, Result<String, SandboxFailure>)>>,
    endpoint_calls: Mutex<Vec<String>>,
    endpoint_hang: AtomicBool,
    pages: Mutex<Vec<ServiceRequest>>,
    page: Mutex<Box<dyn Fn(&ServiceRequest) -> Result<ServiceResponse, SandboxFailure> + Send + Sync>>,
    page_hang: AtomicBool,
    fetch_missing: AtomicBool,
    browsers: Mutex<Vec<BrowserRunRequest>>,
    browser: Mutex<Browser>,
    browser_hang: AtomicBool,
    browser_missing: AtomicBool,
    saves: AtomicBool,
    saved: Mutex<Vec<(String, Vec<u8>)>>,
    save_result: Mutex<Result<String, SandboxFailure>>,
    save_hang: AtomicBool,
    started: AtomicUsize,
}

fn fields(extra: &str) -> JsValue {
    let mut base = js_json::parse_native(r#"{"status":200,"text":"환영","pageErrors":[],"consoleErrors":[],"failedRequests":[],"mediaErrors":[],"horizontalOverflowPx":0}"#).unwrap();
    if let (JsValue::Obj(object), JsValue::Obj(over)) = (&mut base, js_json::parse_native(extra).unwrap()) {
        for (key, value) in over.entries() {
            object.set(key, value.clone());
        }
    }
    base
}

fn step(label: &str, ok: bool, shot: Option<&[u8]>) -> BrowserStep {
    BrowserStep { label: label.to_owned(), ok, detail: None, screenshot: shot.map(<[u8]>::to_vec) }
}

fn output(extra: &str, steps: Vec<BrowserStep>) -> BrowserRunOutput {
    BrowserRunOutput { fields: fields(extra), blocked_requests: Vec::new(), steps }
}

impl Fx {
    fn new() -> Self {
        Self {
            endpoints: Mutex::new(Vec::new()),
            endpoint_calls: Mutex::new(Vec::new()),
            endpoint_hang: AtomicBool::new(false),
            pages: Mutex::new(Vec::new()),
            page: Mutex::new(Box::new(|_| Ok(ServiceResponse { status: 200, text: "<p>ok</p>".to_owned() }))),
            page_hang: AtomicBool::new(false),
            fetch_missing: AtomicBool::new(false),
            browsers: Mutex::new(Vec::new()),
            browser: Mutex::new(Box::new(|_| Ok(output("{}", vec![step("open /", true, Some(b"png"))])))),
            browser_hang: AtomicBool::new(false),
            browser_missing: AtomicBool::new(false),
            saves: AtomicBool::new(false),
            saved: Mutex::new(Vec::new()),
            save_result: Mutex::new(Ok("art".to_owned())),
            save_hang: AtomicBool::new(false),
            started: AtomicUsize::new(0),
        }
    }

    fn set_endpoint(&self, service: &str, result: Result<String, SandboxFailure>) {
        lock(&self.endpoints).push((service.to_owned(), result));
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
    fn endpoint(&self, service: String) -> SandboxFuture<String> {
        lock(&self.endpoint_calls).push(service.clone());
        let found = lock(&self.endpoints).iter().find(|(name, _)| name == &service).map(|(_, result)| result.clone());
        let result = found.unwrap_or_else(|| Ok("http://127.0.0.1:1".to_owned()));
        let hang = self.endpoint_hang.load(Ordering::SeqCst);
        Box::pin(async move {
            if hang {
                std::future::pending::<()>().await;
            }
            result
        })
    }
    fn fetch_page(&self, href: String) -> SandboxFuture<ServiceResponse> {
        self.started.fetch_add(1, Ordering::SeqCst);
        let request = ServiceRequest { href, method: "GET".to_owned(), headers: Vec::new(), body: None };
        lock(&self.pages).push(request.clone());
        if self.fetch_missing.load(Ordering::SeqCst) {
            return Box::pin(async { Err(SandboxFailure::missing("서비스 HTTP 요청")) });
        }
        let result = (lock(&self.page))(&request);
        let hang = self.page_hang.load(Ordering::SeqCst);
        Box::pin(async move {
            if hang {
                std::future::pending::<()>().await;
            }
            result
        })
    }
    fn run_browser(&self, request: BrowserRunRequest) -> BrowserFuture {
        lock(&self.browsers).push(request.clone());
        if self.browser_missing.load(Ordering::SeqCst) {
            return Box::pin(async { Err(BrowserFailure::missing()) });
        }
        let result = (lock(&self.browser))(&request);
        let hang = self.browser_hang.load(Ordering::SeqCst);
        Box::pin(async move {
            if hang {
                std::future::pending::<()>().await;
            }
            result
        })
    }
    fn saves_artifacts(&self) -> bool {
        self.saves.load(Ordering::SeqCst)
    }
    fn save_artifact(&self, name: String, data: Vec<u8>) -> SandboxFuture<String> {
        lock(&self.saved).push((name, data));
        let result = lock(&self.save_result).clone();
        let hang = self.save_hang.load(Ordering::SeqCst);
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

const MANAGED: &str = r#"[["api",{"path":"api","template":"fastapi"}],["web",{"path":"web","template":"nextjs"}]]"#;
const PAGE: &str = r#"{"service":"web","path":"/","mode":"browser","expectStatus":200}"#;
const WEB: &str = "http://127.0.0.1:1";

fn parse(text: &str) -> JsValue {
    js_json::parse_native(text).unwrap()
}

async fn world_with(pages: &str, managed: &str, extra_project: &str, page_ms: f64, browser_ms: f64) -> W {
    let tmp = tempfile::tempdir().unwrap();
    let root = fs::canonicalize(tmp.path()).unwrap();
    let project = parse(&format!(r#"{{"root":{:?},"composePath":"compose.yaml","spec":{{"workflow":{{"pageChecks":{pages}}}}},"managed":{managed}{extra_project}}}"#, root.to_string_lossy()));
    let workspace = Arc::new(Workspace::new(&root));
    let gate = Arc::new(Gate::create(GateOptions { project, workspace, allow_breaking: false, max_verify_attempts: 3, allow_check_changes: false, light: false, recheck: false }).await.unwrap());
    let fx = Arc::new(Fx::new());
    let signals = GateSignals::default();
    let host = GateHost::new(gate.clone(), fx.clone(), GateHostOptions { retry_delay_ms: 1.0, signals: signals.clone(), cwd: root.to_string_lossy().into_owned(), page_timeout_ms: page_ms, browser_timeout_ms: browser_ms, ..GateHostOptions::default() });
    W { _tmp: tmp, gate, fx, host, signals }
}

async fn world(pages: &str) -> W {
    world_with(pages, MANAGED, "", 30_000.0, 300_000.0).await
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

/// `declaredBegin`·주소 발급·경로 풀기를 거쳐 승인한 href를 돌려준다
async fn approved(run: &Arc<crate::gate_host::HookRun>, path: &str) -> String {
    assert!(is_ok(&ask(run, r#"{"op":"declaredBegin"}"#).await));
    assert!(is_ok(&ask(run, r#"{"op":"declaredEndpoint","service":"web"}"#).await));
    let answer = ask(run, &format!(r#"{{"op":"declaredResolveUrl","base":"{WEB}","path":{path:?}}}"#)).await;
    assert_eq!(answer.prop("sameOrigin"), Some(&JsValue::Bool(true)), "{answer:?}");
    answer.prop("href").and_then(JsValue::as_str).unwrap().to_owned()
}

fn run_request(href: &str, name: &str) -> String {
    format!(r#"{{"op":"declaredBrowserRun","auto":false,"index":0,"name":{name:?},"href":{href:?}}}"#)
}

async fn page_item(run: &Arc<crate::gate_host::HookRun>, name: &str) -> JsValue {
    let answer = ask(run, &format!(r#"{{"op":"declaredPageData","names":[{name:?}]}}"#)).await;
    match answer.prop("items") {
        Some(JsValue::Arr(items)) => items[0].clone(),
        other => panic!("{other:?}"),
    }
}

// ── declaredServiceUrl ─────────────────────────────────────────────────

#[tokio::test]
async fn 서비스_주소는_발급받은_기준에서만_풀고_서비스_밖은_승인하지_않는다() {
    let w = world(&format!("[{PAGE}]")).await;
    let run = w.host.hook_run();
    // 발급하지 않은 기준 주소는 fatal이고 효과를 부르지 않는다
    assert!(is_fatal(&ask(&run, &format!(r#"{{"op":"declaredServiceUrl","base":"{WEB}","path":"/x"}}"#)).await));
    assert!(is_ok(&ask(&run, r#"{"op":"declaredEndpoint","service":"web"}"#).await));
    // 같은 출처는 승인한다
    let ok = ask(&run, &format!(r#"{{"op":"declaredServiceUrl","base":"{WEB}","path":"/health"}}"#)).await;
    assert_eq!(ok.prop("href"), Some(&JsValue::str("http://127.0.0.1:1/health")));
    assert!(is_ok(&ask(&run, r#"{"op":"declaredPageFetch","href":"http://127.0.0.1:1/health"}"#).await));
    // 다른 호스트·다른 포트·다른 스킴·사용자 정보는 ok:false이고 승인하지 않는다
    for path in ["//evil.example/x", "http://127.0.0.1:2/x", "https://127.0.0.1:1/x", "file:///etc/passwd", "data:text/plain,x", "http://127.0.0.1:1@evil.example/x"] {
        let answer = ask(&run, &format!(r#"{{"op":"declaredServiceUrl","base":"{WEB}","path":{path:?}}}"#)).await;
        assert!(is_failed(&answer), "{path}: {answer:?}");
        assert!(message_of(&answer).contains("서비스 밖 호스트"), "{}", message_of(&answer));
    }
    let before = lock(&w.fx.pages).len();
    for href in ["http://evil.example/x", "http://127.0.0.1:2/x", "file:///etc/passwd"] {
        assert!(is_fatal(&ask(&run, &format!(r#"{{"op":"declaredPageFetch","href":{href:?}}}"#)).await), "{href}");
    }
    assert_eq!(lock(&w.fx.pages).len(), before, "승인하지 않은 주소는 받지 않았다");
}

// ── declaredPageFetch ──────────────────────────────────────────────────

#[tokio::test]
async fn 승인하지_않은_주소는_받지_않는다() {
    let w = world(&format!("[{PAGE}]")).await;
    let run = w.host.hook_run();
    assert!(is_fatal(&ask(&run, r#"{"op":"declaredPageFetch","href":"http://127.0.0.1:1/"}"#).await));
    assert!(matches!(run.first_error(), Some(GateRunError::Hook(_))));
    let run = w.host.hook_run();
    let href = approved(&run, "/ok").await;
    // 승인한 글자와 다른 주소(끝 슬래시, 대소문자 호스트, 쿼리)는 받지 않는다
    for other in [format!("{href}/"), format!("{href}?x=1"), href.replace("127.0.0.1", "127.0.0.1.")] {
        assert!(is_fatal(&ask(&run, &format!(r#"{{"op":"declaredPageFetch","href":{other:?}}}"#)).await), "{other}");
    }
    assert!(lock(&w.fx.pages).is_empty());
}

#[tokio::test]
async fn 페이지는_GET으로_받고_리다이렉트는_따라가지_않는다() {
    let w = world(&format!("[{PAGE}]")).await;
    *lock(&w.fx.page) = Box::new(|_| Ok(ServiceResponse { status: 302, text: String::new() }));
    let run = w.host.hook_run();
    let href = approved(&run, "/go").await;
    let answer = ask(&run, &format!(r#"{{"op":"declaredPageFetch","href":{href:?}}}"#)).await;
    assert_eq!(answer.prop("status"), Some(&JsValue::Num(302.0)));
    let calls = lock(&w.fx.pages).clone();
    assert_eq!(calls, vec![ServiceRequest { href, method: "GET".to_owned(), headers: Vec::new(), body: None }]);
}

#[tokio::test]
async fn 페이지_본문이_상한을_넘으면_잘라서_쓰지_않고_실패다() {
    let w = world(&format!("[{PAGE}]")).await;
    *lock(&w.fx.page) = Box::new(|_| Ok(ServiceResponse { status: 200, text: "a".repeat(PAGE_BODY_CAP + 1) }));
    let run = w.host.hook_run();
    let href = approved(&run, "/big").await;
    let answer = ask(&run, &format!(r#"{{"op":"declaredPageFetch","href":{href:?}}}"#)).await;
    assert!(is_failed(&answer), "{answer:?}");
    assert!(answer.prop("text").is_none());
    assert!(message_of(&answer).contains("상한"), "{}", message_of(&answer));
    // 상한 그대로는 받는다
    *lock(&w.fx.page) = Box::new(|_| Ok(ServiceResponse { status: 200, text: "a".repeat(PAGE_BODY_CAP) }));
    assert!(is_ok(&ask(&run, &format!(r#"{{"op":"declaredPageFetch","href":{href:?}}}"#)).await));
}

#[tokio::test]
async fn 알아볼_수_없는_상태_코드와_효과_오류는_실패다() {
    let w = world(&format!("[{PAGE}]")).await;
    let run = w.host.hook_run();
    let href = approved(&run, "/x").await;
    for status in [0u16, 99, 600, 1000] {
        *lock(&w.fx.page) = Box::new(move |_| Ok(ServiceResponse { status, text: "x".to_owned() }));
        assert!(is_failed(&ask(&run, &format!(r#"{{"op":"declaredPageFetch","href":{href:?}}}"#)).await), "{status}");
    }
    *lock(&w.fx.page) = Box::new(|_| Err(SandboxFailure::platform("도커 SECRET")));
    let answer = ask(&run, &format!(r#"{{"op":"declaredPageFetch","href":{href:?}}}"#)).await;
    assert!(is_failed(&answer));
    assert_eq!(message_of(&answer), "도커 ***", "효과 오류의 글도 가린다");
    assert_eq!(answer.prop("error").and_then(|e| e.prop("platform")), Some(&JsValue::Bool(true)));
    // 효과를 꽂지 않았으면 통과도 실패도 아니라 fatal이다
    w.fx.fetch_missing.store(true, Ordering::SeqCst);
    assert!(is_fatal(&ask(&run, &format!(r#"{{"op":"declaredPageFetch","href":{href:?}}}"#)).await));
}

#[tokio::test]
async fn 페이지_요청은_시간_상한과_세_신호가_먹는다() {
    let w = world_with(&format!("[{PAGE}]"), MANAGED, "", 30.0, 300_000.0).await;
    w.fx.page_hang.store(true, Ordering::SeqCst);
    let run = w.host.hook_run();
    let href = approved(&run, "/slow").await;
    let answer = ask(&run, &format!(r#"{{"op":"declaredPageFetch","href":{href:?}}}"#)).await;
    assert!(is_failed(&answer), "{answer:?}");
    assert!(message_of(&answer).contains("안에 끝나지"), "{}", message_of(&answer));
    for bad in [0.0, -1.0, f64::NAN, f64::INFINITY] {
        let w = world_with(&format!("[{PAGE}]"), MANAGED, "", bad, 300_000.0).await;
        let run = w.host.hook_run();
        let href = approved(&run, "/x").await;
        assert!(is_fatal(&ask(&run, &format!(r#"{{"op":"declaredPageFetch","href":{href:?}}}"#)).await), "{bad}");
        assert!(lock(&w.fx.pages).is_empty());
    }
    // 신호가 이미 섰으면 시작하지 않는다
    let cancels: [fn(&GateSignals); 3] = [|s| s.session_stop.cancel(), |s| s.run_cancel.cancel(), |s| s.turn_deadline.cancel()];
    for cancel in cancels {
        let w = world(&format!("[{PAGE}]")).await;
        let run = w.host.hook_run();
        let href = approved(&run, "/x").await;
        cancel(&w.signals);
        let answer = ask(&run, &format!(r#"{{"op":"declaredPageFetch","href":{href:?}}}"#)).await;
        assert!(is_failed(&answer) && message_of(&answer).contains("취소"), "{answer:?}");
        assert!(lock(&w.fx.pages).is_empty());
    }
}

// ── declaredBrowserRun ─────────────────────────────────────────────────

#[tokio::test]
async fn 브라우저는_승인한_주소와_선언한_화면만_연다() {
    let w = world(&format!("[{PAGE}]")).await;
    let run = w.host.hook_run();
    let href = approved(&run, "/").await;
    // 승인하지 않은 주소, 자동 화면, 선언 밖 번호, 모양이 틀린 요청은 fatal이고 러너를 부르지 않는다
    for request in [
        run_request("http://evil.example/", "p"),
        run_request(&format!("{href}?x=1"), "p"),
        format!(r#"{{"op":"declaredBrowserRun","auto":true,"index":0,"name":"p","href":{href:?}}}"#),
        format!(r#"{{"op":"declaredBrowserRun","auto":false,"index":1,"name":"p","href":{href:?}}}"#),
        format!(r#"{{"op":"declaredBrowserRun","auto":false,"index":-1,"name":"p","href":{href:?}}}"#),
        format!(r#"{{"op":"declaredBrowserRun","auto":false,"index":0.5,"name":"p","href":{href:?}}}"#),
        format!(r#"{{"op":"declaredBrowserRun","index":0,"name":"p","href":{href:?}}}"#),
        format!(r#"{{"op":"declaredBrowserRun","auto":"no","index":0,"name":"p","href":{href:?}}}"#),
        format!(r#"{{"op":"declaredBrowserRun","auto":false,"index":0,"name":7,"href":{href:?}}}"#),
    ] {
        assert!(is_fatal(&ask(&run, &request).await), "{request}");
    }
    assert!(lock(&w.fx.browsers).is_empty());
    assert!(is_ok(&ask(&run, &run_request(&href, "p")).await));
    assert_eq!(lock(&w.fx.browsers).len(), 1);
}

#[tokio::test]
async fn 허용_출처는_호스트가_세션_서비스에서_모은다() {
    let w = world_with(&format!("[{PAGE}]"), r#"[["api",{"path":"api","template":"fastapi"}],["web",{"path":"web","template":"nextjs"}],["off",{"path":"off","template":"fastapi"}],["db",{"path":"db","template":"fastapi"}],["same",{"path":"same","template":"fastapi"}],["weird",{"path":"w","template":"fastapi"}]]"#, r#","offServices":["off"]"#, 30_000.0, 300_000.0).await;
    w.fx.set_endpoint("api", Ok("http://127.0.0.1:2".to_owned()));
    w.fx.set_endpoint("db", Err(SandboxFailure::new("아직 준비되지 않았습니다")));
    w.fx.set_endpoint("same", Ok("http://127.0.0.1:1/other/path".to_owned()));
    w.fx.set_endpoint("weird", Ok("file:///etc/passwd".to_owned()));
    let run = w.host.hook_run();
    let href = approved(&run, "/").await;
    assert!(is_ok(&ask(&run, &run_request(&href, "p")).await));
    let request = lock(&w.fx.browsers)[0].clone();
    // 꺼 둔 서비스는 묻지 않고, 풀지 못한 서비스와 http(s)가 아닌 주소는 건너뛰고, 같은 출처는 한 번만 담는다
    assert_eq!(request.allowed_origins, vec!["http://127.0.0.1:2".to_owned(), "http://127.0.0.1:1".to_owned()]);
    assert!(!lock(&w.fx.endpoint_calls).iter().any(|name| name == "off"), "꺼 둔 서비스의 주소는 묻지 않는다");
    assert_eq!(request.href, href);
}

#[tokio::test]
async fn 허용_출처를_모으다_효과를_꽂지_않았으면_fatal이고_취소되면_실패다() {
    let w = world(&format!("[{PAGE}]")).await;
    let run = w.host.hook_run();
    let href = approved(&run, "/").await;
    w.fx.set_endpoint("api", Err(SandboxFailure::missing("서비스 주소 풀기")));
    assert!(is_fatal(&ask(&run, &run_request(&href, "p")).await));
    assert!(lock(&w.fx.browsers).is_empty(), "허용 출처 없이 러너를 부르지 않는다");

    let w = world(&format!("[{PAGE}]")).await;
    let run = w.host.hook_run();
    let href = approved(&run, "/").await;
    w.fx.endpoint_hang.store(true, Ordering::SeqCst);
    w.signals.run_cancel.cancel();
    let answer = ask(&run, &run_request(&href, "p")).await;
    assert!(is_failed(&answer), "{answer:?}");
    assert!(lock(&w.fx.browsers).is_empty());
}

#[tokio::test]
async fn 러너에_넘기는_값은_선언한_화면에서_읽는다() {
    let page = r#"{"service":"web","path":"/","mode":"browser","expectStatus":200,"viewport":{"width":375,"height":667},"expectInViewport":["시작"],"maxLoadMs":300,"steps":[{"click":"a"}]}"#;
    let w = world(&format!("[{page}]")).await;
    let run = w.host.hook_run();
    let href = approved(&run, "/").await;
    assert!(is_ok(&ask(&run, &run_request(&href, "p")).await));
    let request = lock(&w.fx.browsers)[0].clone();
    assert_eq!(request.viewport, Some(parse(r#"{"width":375,"height":667}"#)));
    assert_eq!(request.viewport_texts, Some(vec!["시작".to_owned()]));
    assert_eq!(request.steps, Some(parse(r#"[{"click":"a"}]"#)));
    assert!(request.measure_load);
    assert!(!request.capture, "저장할 곳이 없으면 찍지 않는다");

    // 로드 예산이 없으면 재지 않고, 저장할 곳이 있으면 찍는다
    let w = world(&format!("[{PAGE}]")).await;
    w.fx.saves.store(true, Ordering::SeqCst);
    let run = w.host.hook_run();
    let href = approved(&run, "/").await;
    assert!(is_ok(&ask(&run, &run_request(&href, "p")).await));
    let request = lock(&w.fx.browsers)[0].clone();
    assert!(!request.measure_load && request.capture);
    assert_eq!((request.viewport, request.viewport_texts, request.steps), (None, None, None));
}

#[tokio::test]
async fn 결과는_판정에_쓰는_값만_돌려주고_단계는_줄인다() {
    let w = world(&format!("[{PAGE}]")).await;
    *lock(&w.fx.browser) = Box::new(|_| {
        Ok(BrowserRunOutput {
            fields: fields(r#"{"blockedRequests":["x"],"steps":[{"label":"가짜","ok":true,"screenshot":"AAAA"}],"loadMs":12}"#),
            blocked_requests: vec!["http://evil.example/".to_owned()],
            steps: vec![BrowserStep { label: "open /".to_owned(), ok: true, detail: Some("비밀 세부".to_owned()), screenshot: Some(b"png".to_vec()) }],
        })
    });
    let run = w.host.hook_run();
    let href = approved(&run, "/").await;
    let answer = ask(&run, &run_request(&href, "p")).await;
    let result = answer.prop("result").unwrap().clone();
    assert_eq!(result.prop("steps"), Some(&parse(r#"[{"label":"open /","ok":true}]"#)), "러너 결과 안의 steps가 아니라 효과가 준 단계를 줄여 쓴다");
    assert!(result.prop("blockedRequests").is_none());
    assert_eq!(result.prop("loadMs"), Some(&JsValue::Num(12.0)));
    let item = page_item(&run, "p").await;
    assert_eq!(item.prop("blocked"), Some(&parse(r#"["http://evil.example/"]"#)));
    assert_eq!(item.prop("loadMs"), Some(&JsValue::Num(12.0)));
    assert!(item.prop("steps").is_none(), "저장할 곳이 없으면 단계를 모으지 않는다");
}

#[tokio::test]
async fn 러너가_잘못_이어졌거나_모양이_틀리면_fatal이다() {
    for kind in 0..3 {
        let w = world(&format!("[{PAGE}]")).await;
        match kind {
            0 => w.fx.browser_missing.store(true, Ordering::SeqCst),
            1 => *lock(&w.fx.browser) = Box::new(|_| Ok(BrowserRunOutput { fields: JsValue::Arr(Vec::new()), blocked_requests: Vec::new(), steps: Vec::new() })),
            _ => *lock(&w.fx.browser) = Box::new(|_| Ok(output(r#"{"loadMs":"12"}"#, Vec::new()))),
        }
        let run = w.host.hook_run();
        let href = approved(&run, "/").await;
        assert!(is_fatal(&ask(&run, &run_request(&href, "p")).await), "{kind}");
        assert!(matches!(run.first_error(), Some(GateRunError::Hook(_))), "{kind}");
    }
    // 단계가 상한을 넘어도 조용히 자르지 않는다
    let w = world(&format!("[{PAGE}]")).await;
    w.fx.saves.store(true, Ordering::SeqCst);
    *lock(&w.fx.browser) = Box::new(|_| Ok(output("{}", (0..201).map(|n| step(&format!("s{n}"), true, None)).collect())));
    let run = w.host.hook_run();
    let href = approved(&run, "/").await;
    assert!(is_fatal(&ask(&run, &run_request(&href, "p")).await));
}

#[tokio::test]
async fn 러너_실패는_값이고_못_띄운_것만_unavailable이다() {
    let cases: Vec<(BrowserFailure, bool)> = vec![
        (BrowserFailure::Unavailable("헤드리스 브라우저 SECRET".to_owned()), true),
        (BrowserFailure::StepFailed { message: "1번째 단계 실패".to_owned(), steps: vec![step("click", false, Some(b"png"))] }, false),
        (BrowserFailure::Failed(SandboxFailure::platform("도커 SECRET")), false),
    ];
    for (failure, unavailable) in cases {
        let w = world(&format!("[{PAGE}]")).await;
        let copy = failure.clone();
        *lock(&w.fx.browser) = Box::new(move |_| Err(copy.clone()));
        let run = w.host.hook_run();
        let href = approved(&run, "/").await;
        let answer = ask(&run, &run_request(&href, "p")).await;
        assert!(is_failed(&answer), "{failure:?}");
        assert!(!message_of(&answer).contains("SECRET"), "러너 오류의 글도 가린다");
        assert_eq!(answer.prop("kind").is_some(), unavailable, "{failure:?}");
        if unavailable {
            assert_eq!(answer.prop("kind"), Some(&JsValue::str("unavailable")));
        }
        assert!(run.first_error().is_none());
    }
}

#[tokio::test]
async fn 단계_실패의_스크린샷도_저장하고_저장_실패는_결과를_바꾸지_않는다() {
    let w = world(&format!("[{PAGE}]")).await;
    w.fx.saves.store(true, Ordering::SeqCst);
    *lock(&w.fx.browser) = Box::new(|_| Err(BrowserFailure::StepFailed { message: "단계 실패".to_owned(), steps: vec![step("open /", true, Some(b"p0")), step("click", false, Some(b"p1")), step("none", true, None)] }));
    let run = w.host.hook_run();
    let href = approved(&run, "/").await;
    let answer = ask(&run, &run_request(&href, "화면")).await;
    assert!(is_failed(&answer) && message_of(&answer) == "단계 실패");
    assert_eq!(*lock(&w.fx.saved), vec![("화면 1. open /".to_owned(), b"p0".to_vec()), ("화면 2. click".to_owned(), b"p1".to_vec())]);
    let item = page_item(&run, "화면").await;
    assert_eq!(item.prop("steps"), Some(&parse(r#"[{"label":"open /","ok":true,"artifact":"art"},{"label":"click","ok":false,"artifact":"art"},{"label":"none","ok":true}]"#)));

    // 저장이 실패하거나 빈 식별자를 주면 단계에 식별자가 없을 뿐 결과는 그대로다
    for result in [Err(SandboxFailure::new("디스크 가득")), Ok(String::new())] {
        let w = world(&format!("[{PAGE}]")).await;
        w.fx.saves.store(true, Ordering::SeqCst);
        *lock(&w.fx.save_result) = result;
        let run = w.host.hook_run();
        let href = approved(&run, "/").await;
        assert!(is_ok(&ask(&run, &run_request(&href, "p")).await));
        let item = page_item(&run, "p").await;
        assert_eq!(item.prop("steps"), Some(&parse(r#"[{"label":"open /","ok":true}]"#)));
    }

    // 저장하는 곳을 잘못 이었으면 fatal이다
    let w = world(&format!("[{PAGE}]")).await;
    w.fx.saves.store(true, Ordering::SeqCst);
    *lock(&w.fx.save_result) = Err(SandboxFailure::missing("스크린샷 저장"));
    let run = w.host.hook_run();
    let href = approved(&run, "/").await;
    assert!(is_fatal(&ask(&run, &run_request(&href, "p")).await));
}

#[tokio::test]
async fn 저장하다_취소되면_실패이고_단계를_남기지_않는다() {
    let w = world(&format!("[{PAGE}]")).await;
    w.fx.saves.store(true, Ordering::SeqCst);
    w.fx.save_hang.store(true, Ordering::SeqCst);
    let run = w.host.hook_run();
    let href = approved(&run, "/").await;
    let signals = w.signals.clone();
    let canceller = tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(30)).await;
        signals.turn_deadline.cancel();
    });
    let answer = ask(&run, &run_request(&href, "p")).await;
    canceller.await.unwrap();
    assert!(is_failed(&answer) && message_of(&answer).contains("취소"), "{answer:?}");
    assert!(page_item(&run, "p").await.prop("steps").is_none());
}

#[tokio::test]
async fn 러너는_시간_상한과_세_신호가_먹는다() {
    let w = world_with(&format!("[{PAGE}]"), MANAGED, "", 30_000.0, 30.0).await;
    w.fx.browser_hang.store(true, Ordering::SeqCst);
    let run = w.host.hook_run();
    let href = approved(&run, "/").await;
    let answer = ask(&run, &run_request(&href, "p")).await;
    assert!(is_failed(&answer) && message_of(&answer).contains("안에 끝나지"), "{answer:?}");
    for bad in [0.0, f64::NAN] {
        let w = world_with(&format!("[{PAGE}]"), MANAGED, "", 30_000.0, bad).await;
        let run = w.host.hook_run();
        let href = approved(&run, "/").await;
        assert!(is_fatal(&ask(&run, &run_request(&href, "p")).await), "{bad}");
        assert!(lock(&w.fx.browsers).is_empty());
    }
    let cancels: [fn(&GateSignals); 3] = [|s| s.session_stop.cancel(), |s| s.run_cancel.cancel(), |s| s.turn_deadline.cancel()];
    for cancel in cancels {
        let w = world(&format!("[{PAGE}]")).await;
        let run = w.host.hook_run();
        let href = approved(&run, "/").await;
        cancel(&w.signals);
        let answer = ask(&run, &run_request(&href, "p")).await;
        assert!(is_failed(&answer), "{answer:?}");
        assert!(lock(&w.fx.browsers).is_empty());
    }
}

// ── declaredWarn · declaredPageData · declaredBegin ────────────────────

#[tokio::test]
async fn 경고와_부산물은_이름별로_모으고_check마다_새로_만든다() {
    let w = world(&format!("[{PAGE}]")).await;
    let run = w.host.hook_run();
    for (name, message) in [("a", "첫째"), ("a", "둘째"), ("b", "다른")] {
        assert!(is_ok(&ask(&run, &format!(r#"{{"op":"declaredWarn","name":{name:?},"message":{message:?}}}"#)).await));
    }
    assert_eq!(page_item(&run, "a").await.prop("warnings"), Some(&parse(r#"["첫째","둘째"]"#)));
    assert_eq!(page_item(&run, "b").await.prop("warnings"), Some(&parse(r#"["다른"]"#)));
    assert_eq!(page_item(&run, "c").await, parse(r#"{"blocked":[],"warnings":[]}"#));
    // 다음 check()의 훅은 비어 있다
    let next = w.host.hook_run();
    assert_eq!(page_item(&next, "a").await.prop("warnings"), Some(&parse("[]")));
    // 같은 훅에서도 declaredBegin이 선언이 있으면 비운다
    assert!(is_ok(&ask(&run, r#"{"op":"declaredBegin"}"#).await));
    assert_eq!(page_item(&run, "a").await.prop("warnings"), Some(&parse("[]")));
}

#[tokio::test]
async fn 경고와_이름의_수에는_상한이_있고_넘으면_fatal이다() {
    let w = world(&format!("[{PAGE}]")).await;
    let run = w.host.hook_run();
    for n in 0..64 {
        assert!(is_ok(&ask(&run, &format!(r#"{{"op":"declaredWarn","name":"a","message":"{n}"}}"#)).await));
    }
    assert!(is_fatal(&ask(&run, r#"{"op":"declaredWarn","name":"a","message":"넘침"}"#).await));
    let run = w.host.hook_run();
    for n in 0..1024 {
        assert!(is_ok(&ask(&run, &format!(r#"{{"op":"declaredWarn","name":"n{n}","message":"x"}}"#)).await));
    }
    assert!(is_fatal(&ask(&run, r#"{"op":"declaredWarn","name":"새 이름","message":"x"}"#).await));
    assert!(is_ok(&ask(&run, r#"{"op":"declaredWarn","name":"n0","message":"x"}"#).await), "이미 있는 이름은 계속 받는다");
    for bad in [r#"{"op":"declaredWarn","name":1,"message":"x"}"#, r#"{"op":"declaredWarn","name":"a","message":null}"#] {
        assert!(is_fatal(&ask(&w.host.hook_run(), bad).await), "{bad}");
    }
}

#[tokio::test]
async fn 계획은_화면_요약과_선언을_그대로_담는다() {
    let page = r##"{"service":"web","path":"/","mode":"browser","viewport":{"width":1,"height":2},"steps":[{"click":"a"},{"fill":["#q","x"]}]}"##;
    let w = world(&format!("[{page},{{\"service\":\"web\",\"path\":\"/b\"}}]")).await;
    let answer = ask(&w.host.hook_run(), r#"{"op":"declaredBegin"}"#).await;
    assert_eq!(answer.prop("pages"), Some(&parse(r#"[{"service":"web","path":"/","mode":"browser","viewport":{"width":1,"height":2},"stepCount":2},{"service":"web","path":"/b","viewport":null,"stepCount":0}]"#)));
    assert_eq!(answer.prop("pageChecks"), Some(&parse(&format!("[{page},{{\"service\":\"web\",\"path\":\"/b\"}}]"))));
    assert_eq!(answer.prop("auto"), Some(&JsValue::Null));
    assert_eq!(answer.prop("loads"), Some(&parse("[]")));
}

#[tokio::test]
async fn 모르는_모양의_화면_선언은_빈_계획이_아니라_fatal이다() {
    for pages in [r#"{}"#, r#""web""#, r#"[5]"#, r#"[{"service":"web"}]"#, r#"[{"path":"/"}]"#, r#"[{"service":7,"path":"/"}]"#, r#"[{"service":"web","path":7}]"#, r#"[{"service":"web","path":"/","steps":"a"}]"#, r#"[{"service":"web","path":"/","fallbackProbe":5}]"#, r#"[{"service":"web","path":"/","fallbackProbe":{"path":"/x"}}]"#, r#"[{"service":"web","path":"/","expectFromApi":[]}]"#, r#"[null]"#] {
        let w = world("[]").await;
        w.gate.with_state(|state| state.project = parse(&format!(r#"{{"root":"/x","spec":{{"workflow":{{"pageChecks":{pages}}}}},"managed":[]}}"#)));
        let run = w.host.hook_run();
        assert!(is_fatal(&ask(&run, r#"{"op":"declaredBegin"}"#).await), "{pages}");
        assert!(matches!(run.first_error(), Some(GateRunError::Hook(_))), "{pages}");
    }
}

#[tokio::test]
async fn 선언이_바뀐_뒤에는_바뀐_선언의_서비스만_주소를_받는다() {
    let page = r#"{"service":"web","path":"/","mode":"browser","fallbackProbe":{"service":"api","path":"/health"},"expectFromApi":{"service":"db","path":"/n","jsonPath":"x"}}"#;
    let w = world_with(&format!("[{page}]"), r#"[["api",{"path":"api","template":"fastapi"}],["web",{"path":"web","template":"nextjs"}],["db",{"path":"db","template":"fastapi"}],["other",{"path":"o","template":"fastapi"}]]"#, "", 30_000.0, 300_000.0).await;
    let run = w.host.hook_run();
    for service in ["web", "api", "db"] {
        assert!(is_ok(&ask(&run, &format!(r#"{{"op":"declaredEndpoint","service":{service:?}}}"#)).await), "{service}");
    }
    assert!(is_fatal(&ask(&run, r#"{"op":"declaredEndpoint","service":"other"}"#).await), "화면이 쓰지 않는 서비스의 주소는 묻지 않는다");
    assert_eq!(*lock(&w.fx.endpoint_calls), vec!["web".to_owned(), "api".to_owned(), "db".to_owned()]);
}

#[tokio::test]
async fn 러너를_꽂지_않으면_화면_확인은_통과가_아니라_Err다() {
    let w = world(&format!("[{PAGE}]")).await;
    w.fx.browser_missing.store(true, Ordering::SeqCst);
    w.gate.workspace().track_external_changes(&["web/a.tsx".to_owned()]).unwrap();
    std::fs::create_dir_all(w.gate.workspace().root().join("web")).unwrap();
    std::fs::write(w.gate.workspace().root().join("web/a.tsx"), "x").unwrap();
    match w.host.check().await {
        Err(GateRunError::Hook(message)) => assert!(message.contains("이어져 있지 않습니다"), "{message}"),
        other => panic!("{other:?}"),
    }
    assert_eq!(w.gate.last_outcome(), None);
}
