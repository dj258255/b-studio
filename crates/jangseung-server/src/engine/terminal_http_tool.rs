//! 터미널 도구 `http_request`(H7b-5, ADR-295, #1646)의 본체. `packages/agent/src/tools.ts`의 `httpRequest`(엔드포인트 → `new URL(path, endpoint)` → 같은 호스트 확인 → `fetch` → 출력 조립)와
//! `tool-output.ts`의 `clipBody`를 옮겼다. 어디에도 잇지 않았다(처리기가 이 본체를 쓰지만 열기는 그대로 501이다). `restart_service`는 계속 `inner`(`NotRunningYet`)가 거절한다.
//!
//! # 막는 쪽/여는 쪽
//! - **여는 칸은 하나**다: 요청이 가는 곳. 그 곳은 **`resolve_target` 하나가** 정한다. `http://127.0.0.1:<edge 포트>`(`read_edge_port`가 읽은 값)를 밑으로 `path`를 WHATWG 규칙(`url` 크레이트)으로 풀고,
//!   풀린 주소의 origin이 밑의 origin과 같을 때만(`same_origin`) 통과시킨다. **요청 줄의 대상(origin-form)과 `Host` 머리글은 그 풀린 주소에서만 만든다**(확인하는 쪽과 보내는 쪽이 같은 값을 읽는다).
//!   연결은 늘 `127.0.0.1:<그 포트>`다. `path`의 `//other-host/…`·`\\other-host`·`http://…`·탭/줄바꿈 끼워 넣기는 풀린 origin이 달라져 거절된다(Node와 같다).
//!   `/.//x`처럼 풀린 경로가 `//`로 시작하는 것은 같은 호스트의 경로이고 요청 줄에 그대로(`GET //x`) 나간다.
//! - 막는 칸(모두 더 막을 뿐): 서비스가 managed 목록에 없음(`edge_port_for`가 거절), 메서드가 다섯 개 밖, GET에 본문, 경로가 `/`로 시작하지 않음, 읽은 포트가 TCP 포트가 아님, 이미 닫힌 실행.
//!
//! # 상한은 읽기 전에
//! 응답 본문은 **읽는 중에** 1MiB에서 끊는다(결정 ④). 다 읽은 뒤에 재지 않는다: 끝나지 않는 본문도 상한에서 연결을 닫는다. 끊으면 `ok`는 그대로 true이고(요청은 수행됐다) 본문 뒤에
//! 한 줄 안내가 붙는다(`TRUNCATED_NOTE`). 안내는 4000자 자르기 **뒤**에 붙여 잘리지 않는다. 시간 상한(30초)은 연결부터 본문 끝까지 전체에 걸린다(Node의 `AbortSignal.timeout`과 같다).
//!
//! # 가림 → 벗기기 → 가림 → 자르기
//! Rust 세션은 시크릿을 쥐지 않으므로(`ServiceTools`의 `redactor`는 비어 있다) 가릴 값이 없다는 것이 불변식이다. 순서는 Node와 같게 지킨다(나중에 시크릿을 쥐어도 틀리지 않게):
//! 본문을 가리고(`raw`), HTML이면 태그를 벗긴 글을 **다시 가리고**(엔티티를 풀면 앞의 가림을 빠져나간 값이 원래 모양이 된다, #751), 4000자로 자른다. `rawChars`는 첫 가림 뒤 본문의 UTF-16 길이다.
//! `content-type` 머리글은 Node처럼 가리지 않는다.
//!
//! # Node와 다르게 한 점
//! 1. 본문 상한 1MiB(Node는 상한이 없다). 2. 메서드를 다섯 개로 좁힌다(Node의 `fetch`는 아무 글이나 받는다: `GET\r\nX: y` 같은 값은 거기서 거절되지만 허용 목록이 더 분명하다).
//! 3. `Accept-Encoding`을 보내지 않는다(응답을 풀지 않는다: 압축을 요청하지 않으면 보통 평문이다). 서비스가 그래도 압축해 보내면 압축된 바이트가 글로 읽힌다(한계로 ADR에 적었다).
//! 4. 연결 실패의 글은 Node처럼 `fetch failed`뿐이다(원인 코드를 싣지 않는다). 자동 복구는 하지 않는다(결정 ⑤).
//! 5. 세션 중지·실행 취소·턴 끝 시간 상한이 서면 요청을 버리고 닫힘 글로 돌려준다(다른 본체와 같다).
//!
//! # Future가 버려지거나 패닉하면
//! 처리기가 도구 처리 전체를 `tokio::spawn`으로 돌린다. Future가 버려지면 연결을 돌리는 작업(`spawn`)은 `AbortOnDrop`이 끝내고 소켓이 닫힌다. 서비스 쪽에서 돌던 요청이 멈추는 것은 아니다(Node도 같다).

use std::time::Duration;

use jangseung_guard::edge_config::{edge_port_for, EDGE_SERVICE};
use jangseung_guard::js;
use jangseung_guard::js_json::JsValue;
use jangseung_guard::secrets::Redactor;
use jangseung_guard::tool_input::{http_path_ok, same_origin};
use jangseung_guard::tool_output::{clip_text, is_html_content, visible_html};
use jangseung_io::readiness_io::{read_edge_port, EdgePort};
use http_body_util::{BodyExt, Full};
use hyper::body::Bytes;
use hyper::client::conn::http1;
use hyper::header::{HeaderValue, ACCEPT, ACCEPT_LANGUAGE, CONNECTION, CONTENT_TYPE, HOST, USER_AGENT};
use hyper::{Method, Request};
use hyper_util::rt::TokioIo;
use tokio::net::TcpStream;
use url::Url;

use super::terminal_service_tool::{failure_text, ServiceTools};
use super::terminal_tool::{BodyOutcome, ToolCtx};
use crate::auth::js_trim;

/// `HTTP_TIMEOUT_MS`(`packages/agent/src/tools.ts`)
pub const HTTP_TIMEOUT: Duration = Duration::from_secs(30);
/// 응답 본문을 읽는 중에 끊는 상한(결정 ④). Node에는 없다
pub const HTTP_BODY_LIMIT: usize = 1024 * 1024;
/// `HTTP_BODY_BUDGET`(`packages/agent/src/tool-output.ts`)
pub const HTTP_BODY_BUDGET: f64 = 4_000.0;

/// 메서드 허용 목록(도구 목록의 `enum`과 같다). 질문 모드의 읽기 전용 확인은 터미널에서 꺼져 있어 옮기지 않았다
const METHODS: [&str; 5] = ["GET", "POST", "PUT", "PATCH", "DELETE"];

/// 본문이 상한에서 끊겼을 때 본문 뒤에 붙이는 글(`ok`는 그대로다)
pub fn truncated_note(limit: usize) -> String {
    format!("[jangseung] 응답 본문이 {limit}바이트를 넘어 읽는 중에 끊었습니다. 위 본문은 앞부분만입니다")
}

/// 풀린 요청: 요청 줄의 대상(origin-form)과 `Host` 머리글. 둘 다 같은 풀린 주소에서 나온다
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Resolved {
    pub target: String,
    pub host: String,
}

/// `resolve_target`의 거절. `Fail`은 Node가 실패 값으로 돌려준 것(결과 반복 대체를 거친다), `Throw`는 던진 것이다
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Refusal {
    Fail(String),
    Throw(String),
}

/// Node의 `new URL(requestPath, endpoint.url)` + `httpPathError` + `httpOriginError`. 한 함수가 풀고 확인하고 요청 줄의 값을 만든다.
/// **막는 쪽이다**: 풀리지 않거나 origin이 다르면 거절한다
pub fn resolve_target(port: u16, path: &str) -> Result<Resolved, Refusal> {
    if !http_path_ok(path) {
        return Err(Refusal::Fail("path must start with \"/\"".to_owned()));
    }
    let base = Url::parse(&format!("http://127.0.0.1:{port}")).map_err(|_| Refusal::Throw("Invalid URL".to_owned()))?;
    let url = base.join(path).map_err(|_| Refusal::Throw("Invalid URL".to_owned()))?;
    if !same_origin(&url.origin().ascii_serialization(), &base.origin().ascii_serialization()) {
        return Err(Refusal::Fail("path must stay on the service host".to_owned()));
    }
    // undici는 `pathname + search`를 요청 줄에 쓴다(`search`는 빈 쿼리면 빈 글이다). 조각(`#…`)은 보내지 않는다
    let mut target = url.path().to_owned();
    if let Some(query) = url.query().filter(|query| !query.is_empty()) {
        target.push('?');
        target.push_str(query);
    }
    let host = match base.port() {
        Some(port) => format!("127.0.0.1:{port}"),
        None => "127.0.0.1".to_owned(),
    };
    Ok(Resolved { target, host })
}

/// 응답 하나: 상태, `content-type`(없으면 `unknown`), 읽은 본문, 상한에서 끊었는가
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HttpResponse {
    pub status: u16,
    pub content_type: String,
    pub body: Vec<u8>,
    pub truncated: bool,
}

/// `response.text()`: UTF-8로 읽되 앞의 BOM은 벗기고 잘못된 바이트는 U+FFFD로 바꾼다
pub(super) fn decode_text(body: &[u8]) -> String {
    String::from_utf8_lossy(body.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(body)).into_owned()
}

/// 출력 조립(`httpRequest`의 끝 + `clipBody`): 가림 → (HTML이면) 태그 벗기기 → 다시 가림 → 4000자 자르기. **본문은 가리기 전의 글**이어야 한다.
/// `raw_chars`는 첫 가림 뒤 본문의 UTF-16 길이다. 끊겼으면 자른 뒤에 안내를 붙인다
pub fn assemble_http(response: &HttpResponse, redactor: &Redactor, limit: usize) -> BodyOutcome {
    let raw = redactor.redact(&decode_text(&response.body));
    let shown = if is_html_content(Some(&response.content_type), &raw) { redactor.redact(&visible_html(&raw)) } else { raw.clone() };
    let mut content = format!("HTTP {}\ncontent-type: {}\n\n{}", response.status, response.content_type, clip_text(&shown, HTTP_BODY_BUDGET, None));
    if response.truncated {
        content.push('\n');
        content.push_str(&truncated_note(limit));
    }
    BodyOutcome { ok: true, content, raw_chars: Some(js::utf16_len(&raw)) }
}

/// 연결을 돌리는 작업을 끝내는 보호자(요청이 끝나거나 Future가 버려지면 소켓이 닫힌다)
struct AbortOnDrop(tokio::task::JoinHandle<()>);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// `fetch`가 던지는 연결·프로토콜 실패의 글(Node의 `TypeError: fetch failed`)
const FETCH_FAILED: &str = "fetch failed";

/// `127.0.0.1:<port>`에 요청 하나를 보내고 응답을 읽는다(리다이렉트를 따르지 않는다). 본문은 `limit` 바이트를 넘으면 그 자리에서 읽기를 멈추고 연결을 닫는다.
/// 시간 상한은 부르는 쪽이 건다
pub async fn fetch(port: u16, resolved: &Resolved, method: &str, body: &str, limit: usize) -> Result<HttpResponse, String> {
    fetch_with(port, resolved, method, &[], body, limit).await
}

/// `fetch`와 같되 요청 머리를 더한다(게이트 호스트의 동시 요청 확인이 쓴다, H6e-2b). 더한 머리는 기본 머리를 덮는다. 머리 이름·값이 올바르지 않으면 보내지 않고 오류다.
/// **`Host`·`Connection`·`Content-Length` 같은 연결을 정하는 머리를 걸러 내는 일은 부르는 쪽의 몫이다**(여기서는 받은 대로 넣는다)
pub async fn fetch_with(port: u16, resolved: &Resolved, method: &str, extra: &[(String, String)], body: &str, limit: usize) -> Result<HttpResponse, String> {
    let method = Method::from_bytes(method.as_bytes()).map_err(|_| FETCH_FAILED.to_owned())?;
    let stream = TcpStream::connect(("127.0.0.1", port)).await.map_err(|_| FETCH_FAILED.to_owned())?;
    let (mut sender, connection) = http1::handshake::<_, Full<Bytes>>(TokioIo::new(stream)).await.map_err(|_| FETCH_FAILED.to_owned())?;
    let _driver = AbortOnDrop(tokio::spawn(async move {
        let _ = connection.await;
    }));
    // 머리글은 Node `fetch`가 보내던 것과 같다(`Accept-Encoding`만 뺐다, 모듈 머리말). 연결만 `keep-alive`가 아니라 `close`다
    let mut builder = Request::builder().method(method).uri(resolved.target.as_str());
    {
        let headers = builder.headers_mut().ok_or_else(|| FETCH_FAILED.to_owned())?;
        headers.insert(HOST, HeaderValue::from_str(&resolved.host).map_err(|_| FETCH_FAILED.to_owned())?);
        headers.insert(ACCEPT, HeaderValue::from_static("*/*"));
        headers.insert(ACCEPT_LANGUAGE, HeaderValue::from_static("*"));
        headers.insert("sec-fetch-mode", HeaderValue::from_static("cors"));
        headers.insert(USER_AGENT, HeaderValue::from_static("node"));
        headers.insert(CONNECTION, HeaderValue::from_static("close"));
        if !body.is_empty() {
            headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        }
        for (name, value) in extra {
            let name = hyper::header::HeaderName::from_bytes(name.as_bytes()).map_err(|_| FETCH_FAILED.to_owned())?;
            headers.insert(name, HeaderValue::from_str(value).map_err(|_| FETCH_FAILED.to_owned())?);
        }
    }
    let request = builder.body(Full::new(Bytes::copy_from_slice(body.as_bytes()))).map_err(|_| FETCH_FAILED.to_owned())?;
    let response = sender.send_request(request).await.map_err(|_| FETCH_FAILED.to_owned())?;
    let (parts, mut incoming) = response.into_parts();
    let content_type = {
        let values: Vec<String> = parts.headers.get_all(CONTENT_TYPE).iter().map(|value| value.as_bytes().iter().map(|byte| char::from(*byte)).collect()).collect();
        if values.is_empty() { "unknown".to_owned() } else { values.join(", ") }
    };
    let mut collected: Vec<u8> = Vec::new();
    let mut truncated = false;
    while let Some(frame) = incoming.frame().await {
        let frame = frame.map_err(|_| FETCH_FAILED.to_owned())?;
        let Ok(data) = frame.into_data() else { continue };
        // 읽는 중에 본다: 상한을 넘기는 조각은 상한까지만 받고 멈춘다
        let room = limit.saturating_sub(collected.len());
        if data.len() > room {
            collected.extend_from_slice(&data[..room]);
            truncated = true;
            break;
        }
        collected.extend_from_slice(&data);
    }
    Ok(HttpResponse { status: parts.status.as_u16(), content_type, body: collected, truncated })
}

impl ServiceTools {
    /// `http_request`: `compose port b-studio-edge <포트>`(준비 확인과 같은 `read_edge_port`)로 엔드포인트를 읽고, `path`를 풀고 확인하고, 보내고, 출력을 조립한다
    pub(super) async fn http_request(&self, args: &JsValue, ctx: &ToolCtx<'_>) -> Result<BodyOutcome, String> {
        let target = self.target.as_ref().map_err(Clone::clone)?;
        let managed = self.managed.as_ref().ok_or("managed 서비스 목록을 읽지 못해 요청을 보내지 않았습니다")?;
        let service = args.prop("service").and_then(JsValue::as_str).ok_or("service가 글이 아닙니다")?;
        let method = args.prop("method").and_then(JsValue::as_str).ok_or("method가 글이 아닙니다")?;
        let path = args.prop("path").and_then(JsValue::as_str).ok_or("path가 글이 아닙니다")?;
        let body = args.prop("body").and_then(JsValue::as_str).ok_or("body가 글이 아닙니다")?;
        if !METHODS.contains(&method) {
            return Err(format!("지원하지 않는 메서드입니다 (GET·POST·PUT·PATCH·DELETE만 보냅니다): {method}"));
        }
        if method == "GET" && !body.is_empty() {
            return Err("Request with GET/HEAD method cannot have body.".to_owned());
        }
        if !http_path_ok(path) {
            return Ok(BodyOutcome { ok: false, content: "path must start with \"/\"".to_owned(), raw_chars: None });
        }
        // 여는 쪽(허용 목록): managed 서비스만. `edge_port_for`가 목록에 없는 이름을 거절한다(준비 확인이 쓰는 함수와 같다)
        let edge_port = edge_port_for(managed, service)?.to_string();
        if ctx.is_aborted() {
            return Ok(Self::closed());
        }
        let timeout = self.limits.http_timeout;
        let work = async {
            // 엔드포인트: 준비 확인과 같은 함수로 읽는다
            let port = match read_edge_port(&target.compose, &target.override_path, EDGE_SERVICE, &edge_port).await {
                EdgePort::Port(port) => port,
                EdgePort::Docker { stderr, .. } => {
                    let detail = js_trim(&self.redactor.redact(&stderr)).to_owned();
                    let message = format!("엔드포인트를 읽지 못했습니다 ({})", target.sandbox_id);
                    return Err(failure_text(if detail.is_empty() { message } else { format!("{message}\n{detail}") }));
                }
                EdgePort::Unparsed(message) => return Err(message),
            };
            // `http://127.0.0.1:${port}`가 URL이 되지 못하는 값(소수·범위 밖)은 Node의 `new URL`이 던진다
            if port.fract() != 0.0 || !(1.0..=65535.0).contains(&port) {
                return Err("Invalid URL".to_owned());
            }
            let port = port as u16;
            let resolved = match resolve_target(port, path) {
                Ok(resolved) => resolved,
                Err(Refusal::Fail(message)) => return Ok(BodyOutcome { ok: false, content: message, raw_chars: None }),
                Err(Refusal::Throw(message)) => return Err(message),
            };
            let response = fetch(port, &resolved, method, body, self.limits.http_body_limit).await?;
            Ok(assemble_http(&response, &self.redactor, self.limits.http_body_limit))
        };
        // 시간 상한과 취소 신호가 서면 요청을 버린다(소켓은 `AbortOnDrop`이 닫는다)
        tokio::select! {
            biased;
            () = ctx.aborted() => Ok(Self::closed()),
            () = tokio::time::sleep(timeout) => Err("The operation was aborted due to timeout".to_owned()),
            outcome = work => outcome,
        }
    }
}
