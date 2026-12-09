//! 세션 관문의 도구 목록과 거절(H7b-1, ADR-291, #1634)을 본다. **도구는 아직 하나도 실행하지 않는다.** 어디에도 잇지 않았다.
//!
//! - 벡터 차등: 진짜 TS(`gatewayToolSpecs`)가 프로젝트 모양마다 낸 목록(`vectors/terminal-tools-vectors.json`, 생성기 `vectors/gen-terminal-tools-vectors.ts`)과 Rust 목록을 **글자까지** 견준다.
//!   다른 칸(ADR-291): 부가 서비스(compose에만 있는 서비스)는 열거값에 올리지 않는다. 그 칸은 TS가 `composeServices`를 managed 이름만으로 바꿔 낸 글과 같아야 하고 원래 글과는 달라야 한다.
//! - 목록과 안내 글은 같은 함수의 결과(목록에 없는 도구를 안내하지 않는다), `call_external_api`·`get_contract`는 이 엔진의 목록에 없다.
//! - 관문: 처리기가 없으면 빈 목록과 거절, 목록에 없는 이름은 처리기에 닿지 않고, 처리기의 실패·패닉은 `ok: false`, 목록은 요청마다 새로 만든다.
//! - 거절 글(`refusal_for`): 시크릿 세션(결정 ⑥)·목록 밖·아직 실행하지 않음. 통과시키는 갈래가 없다.
//!
//! 진짜 docker·claude·모델·GitHub·3000번 포트를 쓰지 않는다. 포트는 0번으로 받은 127.0.0.1의 임시 포트다.
#![allow(non_snake_case)]
mod common;

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use jangseung_guard::js_json;
use jangseung_server::engine::terminal_core::BoxFut;
use jangseung_server::engine::terminal_gateway::{start_terminal_gateway, GatewayAddress, GatewayHandlers, NoHandlers, ToolOutcome, HOST_GATEWAY_HOST, TOOL_FAILED, TOOL_UNLISTED};
use jangseung_server::engine::terminal_hooks::terminal_gateway_note;
use jangseung_server::engine::terminal_tools::{all_tool_specs, engine_tool_names, engine_tool_specs, engine_tools_json, holds_secrets, refusal_for, specs_json, LIST_UNKNOWN, NOT_LISTED, NOT_RUNNING_YET, SECRET_SESSION};
use common::request_until_close;
use serde_json::{json, Value};

const VECTORS: &str = include_str!("vectors/terminal-tools-vectors.json");

fn vectors() -> Vec<Value> {
    serde_json::from_str(VECTORS).unwrap()
}

fn project_of(vector: &Value) -> js_json::JsValue {
    js_json::parse(&vector["project"].to_string()).unwrap()
}

fn watchdog() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        std::thread::spawn(|| {
            std::thread::sleep(Duration::from_secs(120));
            eprintln!("시험이 120초 안에 끝나지 않았다");
            std::process::exit(101);
        });
    });
}

// ───────────────────────── 벡터 차등 ─────────────────────────

#[test]
fn 목록은_진짜_ts와_글자까지_같고_부가_서비스_칸만_다르다() {
    let vectors = vectors();
    assert!(vectors.len() >= 15);
    let (mut equal, mut differing, mut throws) = (0, 0, 0);
    for vector in &vectors {
        let project = project_of(vector);
        let got = all_tool_specs(&project);
        match (vector.get("specs"), vector.get("throws")) {
            (Some(specs), _) => {
                let got = specs_json(&got.unwrap_or_else(|error| panic!("{}: {error}", vector["name"])));
                // 부가 서비스를 열거값에 올리지 않으므로 Rust의 글은 "부가 서비스를 뺀" TS 글과 같다
                assert_eq!(got, vector["specsWithoutAddons"].as_str().unwrap(), "{}", vector["name"]);
                if vector["hasAddons"] == true {
                    assert_ne!(got, specs.as_str().unwrap(), "{}: 부가 서비스가 있는데 TS와 같다(이 칸은 다르다고 표시한 칸이다)", vector["name"]);
                    differing += 1;
                } else {
                    assert_eq!(got, specs.as_str().unwrap(), "{}", vector["name"]);
                    equal += 1;
                }
            }
            (None, Some(_)) => {
                assert!(got.is_err(), "Node가 던지는 모양을 목록으로 지어 냈다: {}", vector["name"]);
                throws += 1;
            }
            _ => panic!("벡터 모양이 틀렸다"),
        }
    }
    assert!(equal >= 10 && differing >= 3 && throws >= 3, "{equal} {differing} {throws}");
}

#[test]
fn 이_엔진의_목록은_ts_목록에서_외부_api와_계약_도구만_뺀_것이다() {
    for vector in vectors().iter().filter(|vector| vector.get("specs").is_some()) {
        let project = project_of(vector);
        let all: Vec<String> = all_tool_specs(&project).unwrap().iter().map(|spec| spec.name.to_owned()).collect();
        let engine: Vec<&str> = engine_tool_names(&project).unwrap();
        let expected: Vec<&str> = all.iter().map(String::as_str).filter(|name| !matches!(*name, "call_external_api" | "get_contract")).collect();
        assert_eq!(engine, expected, "{}", vector["name"]);
        assert_eq!(&engine[..], ["run_in_service", "restart_service", "service_logs", "service_stats", "http_request"], "{}", vector["name"]);
        // 목록 글에도 두 도구의 이름이 없다
        let json = engine_tools_json(&project).unwrap();
        assert!(!json.contains("call_external_api") && !json.contains("get_contract"), "{}", vector["name"]);
        let parsed: Value = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed.as_array().unwrap().len(), 5);
    }
}

#[test]
fn 안내_글의_도구_이름은_모든_모양에서_목록의_이름과_순서까지_같다() {
    for vector in vectors().iter().filter(|vector| vector.get("specs").is_some()) {
        let project = project_of(vector);
        let names = engine_tool_names(&project).unwrap();
        for host in [false, true] {
            let note = terminal_gateway_note(&project, host).unwrap();
            let line = note.lines().find(|line| line.contains("쓸 수 있는 jangseung 도구: ")).unwrap();
            let listed = line.split("쓸 수 있는 jangseung 도구: ").nth(1).unwrap().trim_end_matches('.');
            let expected = names.iter().map(|name| format!("mcp__b-studio__{name}")).collect::<Vec<_>>().join(", ");
            assert_eq!(listed, expected, "{} host={host}", vector["name"]);
            // 목록에 없는 도구를 안내하지 않는다
            for unlisted in ["call_external_api", "get_contract"] {
                assert!(!note.contains(unlisted), "{} {unlisted}", vector["name"]);
            }
        }
    }
}

#[test]
fn 목록_글은_도구_서버가_읽는_꼴이다() {
    let project = js_json::parse(r#"{"managed":[["api",{"port":1}],["web",{"port":2}]],"composeServices":["api","web","db"]}"#).unwrap();
    let parsed: Value = serde_json::from_str(&engine_tools_json(&project).unwrap()).unwrap();
    let tools = parsed.as_array().unwrap();
    for tool in tools {
        assert!(tool["name"].is_string() && tool["description"].is_string() && tool["input_schema"]["type"] == "object", "{tool}");
        assert_eq!(tool["input_schema"]["additionalProperties"], false);
        // 모든 필드가 필수다(TS `tool()`)
        let keys: Vec<&String> = tool["input_schema"]["properties"].as_object().unwrap().keys().collect();
        assert_eq!(tool["input_schema"]["required"].as_array().unwrap().len(), keys.len());
    }
    // 서비스 열거값은 managed 이름뿐이다(부가 서비스 db는 오르지 않는다)
    for name in ["run_in_service", "restart_service", "service_logs", "http_request"] {
        let tool = tools.iter().find(|tool| tool["name"] == name).unwrap();
        assert_eq!(tool["input_schema"]["properties"]["service"]["enum"], json!(["api", "web"]), "{name}");
    }
}

#[test]
fn 거름을_지난_프로젝트의_목록에는_두_도구가_오르지_않고_모르는_모양은_목록을_짓지_않는다() {
    for text in [r#"{}"#, r#"{"managed":5}"#, r#"{"managed":[["a"]]}"#, r#"{"managed":[],"external":{}}"#, r#"{"managed":[],"external":[[5,{}]]}"#] {
        let project = js_json::parse(text).unwrap();
        assert!(engine_tool_specs(&project).is_err(), "{text}");
        assert!(engine_tools_json(&project).is_err(), "{text}");
        assert!(terminal_gateway_note(&project, false).is_err(), "{text}");
    }
}

// ───────────────────────── 거절 글 ─────────────────────────

fn plain() -> js_json::JsValue {
    js_json::parse(r#"{"managed":[["app",{"port":3000}]],"composeServices":["app"],"secrets":[],"spec":{"name":"x","services":{"app":{"source":"managed"}}}}"#).unwrap()
}

#[test]
fn 시크릿을_쥔_세션은_모르면_쥔_것으로_본다() {
    assert!(!holds_secrets(&plain()));
    for text in [
        r#"{"secrets":[{"name":"K"}]}"#,
        r#"{}"#,
        r#"{"secrets":null}"#,
        r#"{"secrets":{}}"#,
        r#"{"secrets":[],"spec":{"secrets":{"K":{"services":["a"]}}}}"#,
        r#"{"secrets":[],"spec":{"secrets":[1]}}"#,
        r#"{"secrets":[],"spec":{"secrets":"x"}}"#,
    ] {
        assert!(holds_secrets(&js_json::parse(text).unwrap()), "{text}");
    }
    // 선언이 없다는 값은 쥐지 않은 것이다
    for text in [r#"{"secrets":[],"spec":{}}"#, r#"{"secrets":[],"spec":{"secrets":null}}"#, r#"{"secrets":[],"spec":{"secrets":{}}}"#, r#"{"secrets":[],"spec":{"secrets":[]}}"#] {
        assert!(!holds_secrets(&js_json::parse(text).unwrap()), "{text}");
    }
}

#[test]
fn 도구_호출은_어떤_이름이든_거절이고_거절_갈래마다_글이_다르다() {
    let project = plain();
    // 목록에 있는 도구도 아직 실행하지 않는다
    for name in ["run_in_service", "restart_service", "service_logs", "service_stats", "http_request"] {
        assert_eq!(refusal_for(&project, name), format!("[jangseung] {name}: {NOT_RUNNING_YET}"));
    }
    // 목록에 없는 이름(TS가 내주는 외부 API·계약 도구, 내장 도구, 빈 이름, 이상한 글자)
    for name in ["call_external_api", "get_contract", "Write", "write_file", "", "run_in_service ", "RUN_IN_SERVICE", "mcp__b-studio__run_in_service"] {
        assert_eq!(refusal_for(&project, name), format!("[jangseung] {name}: {NOT_LISTED}"), "{name:?}");
    }
    // 시크릿 세션은 목록에 있는 이름이면 시크릿 글이고, 목록에 없는 이름은 목록 글이다(목록 확인이 먼저: Node의 순서)
    let secret = js_json::parse(r#"{"managed":[["app",{"port":3000}]],"composeServices":["app"],"secrets":[{"name":"K"}]}"#).unwrap();
    for name in ["run_in_service", "http_request"] {
        assert_eq!(refusal_for(&secret, name), format!("[jangseung] {name}: {SECRET_SESSION}"));
    }
    assert_eq!(refusal_for(&secret, "nope"), format!("[jangseung] nope: {NOT_LISTED}"));
    // 모양을 모르면 목록을 모르는 것이다
    let unknown = js_json::parse(r#"{"managed":5,"secrets":[]}"#).unwrap();
    assert_eq!(refusal_for(&unknown, "run_in_service"), format!("[jangseung] run_in_service: {LIST_UNKNOWN}"));
}

// ───────────────────────── 관문 ─────────────────────────

fn port_of(url: &str) -> u16 {
    url.rsplit(':').next().unwrap().split('/').next().unwrap().parse().unwrap()
}

async fn mcp(address: &GatewayAddress, message: &Value) -> (u16, String) {
    let body = message.to_string();
    let request = format!(
        "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        address.mcp_token,
        body.len()
    );
    request_until_close(port_of(&address.mcp_url), &request).await
}

fn rpc(text: &str) -> Value {
    let line = text.lines().find(|line| line.starts_with("data: ")).unwrap_or_else(|| panic!("data 줄이 없다: {text}"));
    serde_json::from_str(&line["data: ".len()..]).unwrap()
}

fn list_of(names: &[&str]) -> String {
    let tools: Vec<Value> = names.iter().map(|name| json!({"name": name, "description": "d", "input_schema": {"type": "object", "properties": {"v": {"type": "string"}}}})).collect();
    Value::Array(tools).to_string()
}

fn list_request() -> Value {
    json!({"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
}

fn call_request(name: &str) -> Value {
    json!({"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": name, "arguments": {"v": "x"}}})
}

/// 시험용 처리기: 목록과 호출 결과를 고르고, 처리기가 불린 이름을 센다
struct ToolHandlers {
    names: Mutex<Vec<String>>,
    list_error: Mutex<Option<String>>,
    list_panics: bool,
    run: Box<dyn Fn(&str) -> Result<ToolOutcome, String> + Send + Sync>,
    run_panics: bool,
    ran: Arc<Mutex<Vec<String>>>,
    lists: AtomicUsize,
    /// 앞에서부터 한 번씩 쓰는 목록(다 쓰면 `names`)
    scripted: Mutex<Vec<Vec<String>>>,
    /// 이 번호(1부터)의 목록 읽기는 실패한다(0이면 없음)
    fail_list_at: AtomicUsize,
}

impl ToolHandlers {
    fn new(names: &[&str], run: impl Fn(&str) -> Result<ToolOutcome, String> + Send + Sync + 'static) -> Self {
        ToolHandlers {
            names: Mutex::new(names.iter().map(|name| (*name).to_owned()).collect()),
            list_error: Mutex::new(None),
            list_panics: false,
            run: Box::new(run),
            run_panics: false,
            ran: Arc::new(Mutex::new(Vec::new())),
            lists: AtomicUsize::new(0),
            scripted: Mutex::new(Vec::new()),
            fail_list_at: AtomicUsize::new(0),
        }
    }
}

impl GatewayHandlers for ToolHandlers {
    fn tool_specs(&self) -> BoxFut<'_, Result<String, String>> {
        let nth = self.lists.fetch_add(1, Ordering::SeqCst) + 1;
        if nth == self.fail_list_at.load(Ordering::SeqCst) {
            return Box::pin(async { Err("목록을 만들지 못했습니다(시험)".to_owned()) });
        }
        assert!(!self.list_panics, "목록 패닉(시험)");
        let error = self.list_error.lock().unwrap().clone();
        let mut scripted = self.scripted.lock().unwrap();
        let names: Vec<String> = if scripted.is_empty() { self.names.lock().unwrap().clone() } else { scripted.remove(0) };
        drop(scripted);
        Box::pin(async move {
            match error {
                Some(error) => Err(error),
                None => Ok(list_of(&names.iter().map(String::as_str).collect::<Vec<_>>())),
            }
        })
    }
    fn run_tool<'a>(&'a self, name: &'a str, _args: &'a str) -> BoxFut<'a, Result<ToolOutcome, String>> {
        self.ran.lock().unwrap().push(name.to_owned());
        assert!(!self.run_panics, "실행 패닉(시험)");
        let outcome = (self.run)(name);
        Box::pin(async move { outcome })
    }
}

fn allow(_name: &str) -> Result<ToolOutcome, String> {
    Ok(ToolOutcome { ok: true, content: "실행했다".to_owned() })
}

fn is_error(message: &Value) -> bool {
    message["result"]["isError"] == true
}

fn content_of(message: &Value) -> String {
    message["result"]["content"][0]["text"].as_str().unwrap_or("").to_owned()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn 처리기가_없으면_빈_목록이라_목록도_호출도_없는_메서드다() {
    watchdog();
    let gateway = start_terminal_gateway(Arc::new(NoHandlers), HOST_GATEWAY_HOST).await.unwrap();
    let list = mcp(&gateway.address, &list_request()).await.1;
    assert!(list.contains("Method not found"), "{list}");
    let call = mcp(&gateway.address, &call_request("run_in_service")).await.1;
    assert!(call.contains("Method not found") && !call.contains(r#""isError":false"#), "{call}");
    gateway.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn 목록에_있는_이름만_처리기에_넘기고_목록에_없는_이름은_처리기가_허용해도_거절한다() {
    watchdog();
    let handlers = Arc::new(ToolHandlers::new(&["a"], allow));
    let ran = handlers.ran.clone();
    let gateway = start_terminal_gateway(handlers.clone(), HOST_GATEWAY_HOST).await.unwrap();
    let list = rpc(&mcp(&gateway.address, &list_request()).await.1);
    assert_eq!(list["result"]["tools"].as_array().unwrap().len(), 1);
    let ok = rpc(&mcp(&gateway.address, &call_request("a")).await.1);
    assert!(!is_error(&ok) && content_of(&ok) == "실행했다", "{ok}");
    assert_eq!(*ran.lock().unwrap(), ["a"]);
    // 목록에 없는 이름: 서버가 먼저 거절하고, 처리기에는 닿지 않는다
    let unlisted = rpc(&mcp(&gateway.address, &call_request("b")).await.1);
    assert!(is_error(&unlisted), "{unlisted}");
    assert_eq!(*ran.lock().unwrap(), ["a"], "목록에 없는 이름이 처리기에 닿았다");
    gateway.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn 서버가_목록으로_거른_뒤_목록에서_빠진_이름은_관문의_두_번째_확인이_막는다() {
    watchdog();
    // 서버의 목록 읽기(첫 번째)에는 a가 있고, 관문이 호출 직전에 다시 만든 목록(두 번째)에는 없다
    let handlers = Arc::new(ToolHandlers::new(&["a"], allow));
    *handlers.scripted.lock().unwrap() = vec![vec!["a".to_owned()], vec![]];
    let gateway = start_terminal_gateway(handlers.clone(), HOST_GATEWAY_HOST).await.unwrap();
    let refused = rpc(&mcp(&gateway.address, &call_request("a")).await.1);
    assert!(is_error(&refused), "{refused}");
    assert_eq!(content_of(&refused), format!("[jangseung] a: {TOOL_UNLISTED}"));
    assert!(handlers.ran.lock().unwrap().is_empty(), "목록에서 빠진 이름이 처리기에 닿았다");
    gateway.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn 호출_직전의_목록_확인이_실패하면_처리기에_닿지_않고_거절한다() {
    watchdog();
    let handlers = Arc::new(ToolHandlers::new(&["a"], allow));
    // 서버의 목록 읽기(1번째)는 되고, 관문의 확인(2번째)이 실패한다
    handlers.fail_list_at.store(2, Ordering::SeqCst);
    let gateway = start_terminal_gateway(handlers.clone(), HOST_GATEWAY_HOST).await.unwrap();
    let refused = rpc(&mcp(&gateway.address, &call_request("a")).await.1);
    assert!(is_error(&refused), "{refused}");
    assert_eq!(content_of(&refused), format!("[jangseung] a: {TOOL_FAILED}"));
    assert!(handlers.ran.lock().unwrap().is_empty(), "목록 확인이 실패했는데 처리기가 불렸다");
    gateway.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn 목록은_요청마다_새로_만든다() {
    watchdog();
    let handlers = Arc::new(ToolHandlers::new(&["a"], allow));
    let gateway = start_terminal_gateway(handlers.clone(), HOST_GATEWAY_HOST).await.unwrap();
    let names = |message: &Value| -> Vec<String> { message["result"]["tools"].as_array().unwrap().iter().map(|tool| tool["name"].as_str().unwrap().to_owned()).collect() };
    assert_eq!(names(&rpc(&mcp(&gateway.address, &list_request()).await.1)), ["a"]);
    *handlers.names.lock().unwrap() = vec!["b".to_owned(), "c".to_owned()];
    assert_eq!(names(&rpc(&mcp(&gateway.address, &list_request()).await.1)), ["b", "c"]);
    // 빠진 이름은 이제 거절이다
    let gone = rpc(&mcp(&gateway.address, &call_request("a")).await.1);
    assert!(is_error(&gone), "{gone}");
    assert!(handlers.ran.lock().unwrap().is_empty());
    gateway.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn 처리가_실패하거나_패닉하면_ok_false이고_까닭의_원문은_싣지_않는다() {
    watchdog();
    // 실패
    let failing = Arc::new(ToolHandlers::new(&["a"], |_| Err("/private/secret/path 에서 실패".to_owned())));
    let gateway = start_terminal_gateway(failing, HOST_GATEWAY_HOST).await.unwrap();
    let failed = rpc(&mcp(&gateway.address, &call_request("a")).await.1);
    assert!(is_error(&failed), "{failed}");
    assert_eq!(content_of(&failed), format!("[jangseung] a: {TOOL_FAILED}"));
    gateway.close().await;
    // 패닉
    let mut panicking = ToolHandlers::new(&["a"], allow);
    panicking.run_panics = true;
    let gateway = start_terminal_gateway(Arc::new(panicking), HOST_GATEWAY_HOST).await.unwrap();
    let panicked = rpc(&mcp(&gateway.address, &call_request("a")).await.1);
    assert!(is_error(&panicked) && !content_of(&panicked).contains("패닉"), "{panicked}");
    assert_eq!(content_of(&panicked), format!("[jangseung] a: {TOOL_FAILED}"));
    // 처리기가 `ok: false`로 답하면 그대로 간다
    gateway.close().await;
    let refusing = Arc::new(ToolHandlers::new(&["a"], |_| Ok(ToolOutcome { ok: false, content: "거절".to_owned() })));
    let gateway = start_terminal_gateway(refusing, HOST_GATEWAY_HOST).await.unwrap();
    let refused = rpc(&mcp(&gateway.address, &call_request("a")).await.1);
    assert!(is_error(&refused) && content_of(&refused) == "거절", "{refused}");
    gateway.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn 목록을_만들지_못하면_목록_요청은_5xx이고_호출은_처리기에_닿지_않는다() {
    watchdog();
    let handlers = Arc::new(ToolHandlers::new(&["a"], allow));
    let gateway = start_terminal_gateway(handlers.clone(), HOST_GATEWAY_HOST).await.unwrap();
    *handlers.list_error.lock().unwrap() = Some("세션을 읽지 못했습니다".to_owned());
    let (status, _) = mcp(&gateway.address, &list_request()).await;
    assert_eq!(status, 500);
    let (status, text) = mcp(&gateway.address, &call_request("a")).await;
    assert_eq!(status, 500, "{text}");
    assert!(handlers.ran.lock().unwrap().is_empty(), "목록을 못 만들었는데 처리기가 불렸다");
    gateway.close().await;
    // 목록을 만들다 패닉해도 같다
    let mut panicking = ToolHandlers::new(&["a"], allow);
    panicking.list_panics = true;
    let panicking = Arc::new(panicking);
    let gateway = start_terminal_gateway(panicking.clone(), HOST_GATEWAY_HOST).await.unwrap();
    let (status, _) = mcp(&gateway.address, &list_request()).await;
    assert_eq!(status, 500);
    assert!(panicking.ran.lock().unwrap().is_empty());
    gateway.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn 기본_구현의_호출은_거절이다_처리기가_목록만_내줄_때도_허용이_되는_길이_없다() {
    watchdog();
    /// 목록만 내주고 `run_tool`은 기본 구현을 쓰는 처리기
    struct ListOnly;
    impl GatewayHandlers for ListOnly {
        fn tool_specs(&self) -> BoxFut<'_, Result<String, String>> {
            Box::pin(async { Ok(list_of(&["a"])) })
        }
    }
    let gateway = start_terminal_gateway(Arc::new(ListOnly), HOST_GATEWAY_HOST).await.unwrap();
    let refused = rpc(&mcp(&gateway.address, &call_request("a")).await.1);
    assert!(is_error(&refused), "기본 구현이 호출을 허용했다: {refused}");
    gateway.close().await;
}
