//! 게이트 호스트의 동시 요청 확인 콜백(H6c-2c, ADR-314): `declaredEndpoint`·`declaredResolveUrl`·`declaredRequest`. 옛 TS는 `packages/agent/src/gate-check.ts`의 같은 이름 처리기다.
//!
//! 통과를 정하는 코드(`gate_declared`)는 고치지 않는다. 여기는 그 코드가 부르는 콜백에 답한다. 서비스 주소 풀기와 HTTP 요청은 효과 trait(`GateEffects::endpoint`·`request_service`)에 맡긴다.
//!
//! 호출부별 막는 쪽/여는 쪽(끝까지 확인하지 못한 것은 통과가 아니라 실패나 모름이다):
//! - `declaredEndpoint`: **여는 쪽**(받은 주소로 요청이 나간다). 서비스는 **부를 때의 선언**의 `concurrencyChecks`에 있는 서비스여야 한다(아니면 fatal, 효과는 부르지 않는다).
//!   효과가 돌려준 주소는 http(s)·호스트 있음·사용자 정보 없음일 때만 쓴다(아니면 `ok:false`). 돌려준 글 그대로를 이번 `check()`가 발급한 주소로 기억한다.
//! - `declaredResolveUrl`: **여는 쪽**(`sameOrigin:true`가 요청을 연다). `base`는 이번 `check()`가 발급한 주소여야 한다(아니면 fatal). 같은 출처는 WHATWG 파싱 결과의 출처(scheme·host·port)가
//!   같고 http(s)이며 사용자 정보가 없을 때만 참이다. 불투명 출처(`file:`·`data:` 등)는 서로 같지 않다(JS는 둘 다 `"null"`이라 같다고 읽는다 — 여기서는 닫는다). 참일 때만 풀린 `href`를 승인 목록에 올린다.
//! - `declaredRequest`: **여는 쪽**. `href`는 이번 `check()`에서 `declaredResolveUrl`이 `sameOrigin:true`로 승인한 값과 **글자까지 같을 때만** 요청한다(아니면 fatal). 확인한 값과 요청하는 값이 같은 값이다.
//!   메서드는 GET·POST·PUT·PATCH·DELETE만이고 요청 머리·본문의 모양이 틀리면 fatal이다(스키마가 이미 막는 모양이라 틀린 입력은 호스트를 잘못 이은 것이다).
//!   효과 오류·시간 초과(`request_timeout_ms`, TS `REQUEST_TIMEOUT_MS` 15초)·취소·상태 코드나 본문을 읽지 못한 것(상한 초과 포함)은 `ok:false`이고 통과로 세지 않는다.
//!   응답 본문은 자르지 않는다: 효과가 읽기 전에 상한(`SERVICE_BODY_CAP`)을 두고 넘으면 `Err`를 돌려줘야 하고, 호스트도 한 번 더 확인해 넘으면 실패다(잘린 값은 판정에 쓰이지 않는다).

use std::time::Duration;

use jangseung_guard::js_json::JsValue;
use url::Url;

use super::verify::failed;
use super::{hook_error, ok, Core, GateRunError, HookRun};

type Res<T> = Result<T, GateRunError>;

/// 서비스 응답 본문의 글자(바이트) 수 상한. 효과가 읽기 전에 두는 상한이고 호스트가 다시 확인한다
pub const SERVICE_BODY_CAP: usize = 1024 * 1024;
/// 화면 확인이 받는 페이지 본문의 글자(바이트) 수 상한. 개발 서버가 내는 페이지는 요청 본문보다 크므로 따로 둔다(TS는 상한이 없다: 여기서는 넘으면 통과가 아니라 실패다)
pub const PAGE_BODY_CAP: usize = 4 * 1024 * 1024;
/// 요청 머리 개수 상한(스키마는 5개). 넘으면 호스트를 잘못 이은 것이다
const MAX_REQUEST_HEADERS: usize = 32;
/// 한 `check()`가 승인·발급해 두는 주소 수의 상한
const MAX_ISSUED: usize = 1024;

/// 효과에 넘기는 서비스 요청(`redirect: manual`: 리다이렉트를 따라가지 않고 3xx 상태를 그대로 돌려줘야 한다)
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServiceRequest {
    pub href: String,
    pub method: String,
    pub headers: Vec<(String, String)>,
    pub body: Option<String>,
}

/// 서비스 응답. `text`는 본문 전체다(상한 `SERVICE_BODY_CAP`을 넘으면 효과가 `Err`로 돌려준다)
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServiceResponse {
    pub status: u16,
    pub text: String,
}

/// 이번 `check()`가 발급·승인한 주소(`HookRun`이 쥔다. `check()`마다 새로 만든다)
#[derive(Default)]
pub(super) struct IssuedUrls {
    endpoints: Vec<String>,
    hrefs: Vec<String>,
}

impl IssuedUrls {
    /// 이번 `check()`가 발급한 서비스 주소인가(글자까지 같을 때만)
    pub(super) fn has_endpoint(&self, url: &str) -> bool {
        self.endpoints.iter().any(|issued| issued == url)
    }

    /// 출처를 확인한 요청 주소로 올린다(이미 있으면 그대로). 상한을 넘으면 오류다
    pub(super) fn approve(&mut self, href: &str) -> Res<()> {
        if self.hrefs.iter().any(|approved| approved == href) {
            return Ok(());
        }
        if self.hrefs.len() >= MAX_ISSUED {
            return Err(hook_error("승인한 요청 주소가 너무 많습니다"));
        }
        self.hrefs.push(href.to_owned());
        Ok(())
    }

    /// 이번 `check()`에서 출처를 확인한 주소와 글자까지 같은가
    pub(super) fn is_approved(&self, href: &str) -> bool {
        self.hrefs.iter().any(|approved| approved == href)
    }
}

/// 서비스 기준 주소로 쓸 수 있는가: http(s)·호스트 있음·사용자 정보 없음
pub(super) fn service_base(text: &str) -> Option<Url> {
    let url = Url::parse(text).ok()?;
    (matches!(url.scheme(), "http" | "https") && url.host_str().is_some() && url.username().is_empty() && url.password().is_none()).then_some(url)
}

/// `new URL(path, base)`와 같은 풀기와 출처 확인. 돌려주는 값은 (풀린 href, 같은 출처인가)다. 풀지 못하면 `Err(글)`
pub(super) fn resolve_url(base: &str, path: &str) -> Result<(String, bool), String> {
    let base = Url::parse(base).map_err(|_| "Invalid URL".to_owned())?;
    let resolved = base.join(path).map_err(|_| "Invalid URL".to_owned())?;
    let tuple = base.origin().is_tuple() && resolved.origin().is_tuple();
    let same = tuple
        && base.origin() == resolved.origin()
        && matches!(resolved.scheme(), "http" | "https")
        && resolved.host_str().is_some()
        && resolved.username().is_empty()
        && resolved.password().is_none();
    Ok((resolved.to_string(), same))
}

fn text_of(value: Option<&JsValue>, what: &str) -> Res<String> {
    value.and_then(JsValue::as_str).map(str::to_owned).ok_or_else(|| hook_error(format!("{what}가 글이 아닙니다")))
}

fn is_token(name: &str) -> bool {
    !name.is_empty() && name.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&byte))
}

impl Core {
    /// `endpoint_services`는 부를 때의 선언이 주소를 물어도 되는 서비스 이름들이다(동시 요청 확인의 서비스, 화면 확인의 서비스·`fallbackProbe`·`expectFromApi`의 서비스)
    pub(super) async fn service_http_op(&self, run: &HookRun, op: &str, request: &JsValue, endpoint_services: &[String]) -> Res<JsValue> {
        match op {
            "declaredEndpoint" => {
                let service = text_of(request.prop("service"), "declaredEndpoint의 service")?;
                if !endpoint_services.contains(&service) {
                    return Err(hook_error("선언하지 않은 서비스의 주소를 묻는 요청입니다"));
                }
                match self.guarded(|| self.effects.endpoint(service)).await {
                    Err(_) => Ok(failed("취소돼 서비스 주소를 읽지 않았습니다".to_owned(), false, false, vec![])),
                    Ok(Err(failure)) => {
                        let failure = self.sandbox_failure(failure)?;
                        Ok(failed(failure.message, failure.platform, false, vec![]))
                    }
                    Ok(Ok(url)) => {
                        if service_base(&url).is_none() {
                            return Ok(failed("서비스 주소가 http(s) 주소가 아니거나 호스트가 없습니다".to_owned(), false, false, vec![]));
                        }
                        {
                            let mut issued = super::lock(&run.service_http);
                            if !issued.endpoints.contains(&url) {
                                if issued.endpoints.len() >= MAX_ISSUED {
                                    return Err(hook_error("발급한 서비스 주소가 너무 많습니다"));
                                }
                                issued.endpoints.push(url.clone());
                            }
                        }
                        Ok(ok(vec![("url", JsValue::Str(url))]))
                    }
                }
            }
            "declaredResolveUrl" => {
                let base = text_of(request.prop("base"), "declaredResolveUrl의 base")?;
                let path = text_of(request.prop("path"), "declaredResolveUrl의 path")?;
                if !super::lock(&run.service_http).endpoints.contains(&base) {
                    return Err(hook_error("발급하지 않은 서비스 주소를 기준으로 주소를 풀라는 요청입니다"));
                }
                match resolve_url(&base, &path) {
                    Err(message) => Ok(failed(message, false, false, vec![])),
                    Ok((href, same)) => {
                        if same {
                            let mut issued = super::lock(&run.service_http);
                            if !issued.hrefs.contains(&href) {
                                if issued.hrefs.len() >= MAX_ISSUED {
                                    return Err(hook_error("승인한 요청 주소가 너무 많습니다"));
                                }
                                issued.hrefs.push(href.clone());
                            }
                        }
                        Ok(ok(vec![("href", JsValue::Str(href)), ("sameOrigin", JsValue::Bool(same))]))
                    }
                }
            }
            "declaredRequest" => self.service_request(run, request).await,
            other => Err(hook_error(format!("이 엔진이 아직 구현하지 않은 게이트 콜백입니다: {other}"))),
        }
    }

    async fn service_request(&self, run: &HookRun, request: &JsValue) -> Res<JsValue> {
        let href = text_of(request.prop("href"), "declaredRequest의 href")?;
        if !super::lock(&run.service_http).hrefs.contains(&href) {
            return Err(hook_error("출처를 확인하지 않은 주소로 요청하라는 요청입니다"));
        }
        let method = text_of(request.prop("method"), "declaredRequest의 method")?;
        if !matches!(method.as_str(), "GET" | "POST" | "PUT" | "PATCH" | "DELETE") {
            return Err(hook_error("declaredRequest의 method가 허용한 메서드가 아닙니다"));
        }
        let mut headers = Vec::new();
        match request.prop("headers") {
            None | Some(JsValue::Null) => {}
            Some(JsValue::Obj(object)) => {
                if object.entries().len() > MAX_REQUEST_HEADERS {
                    return Err(hook_error("declaredRequest의 headers가 너무 많습니다"));
                }
                for (name, value) in object.entries() {
                    let JsValue::Str(value) = value else { return Err(hook_error("declaredRequest의 headers 값이 글이 아닙니다")) };
                    // 머리 이름·값이 틀리면 옛 `fetch`는 던진다: 통과가 아니라 실패다
                    if !is_token(name) || value.bytes().any(|byte| matches!(byte, b'\r' | b'\n' | 0)) {
                        return Ok(failed("요청 머리의 이름이나 값이 올바르지 않습니다".to_owned(), false, false, vec![]));
                    }
                    headers.push((name.to_owned(), value.clone()));
                }
            }
            Some(_) => return Err(hook_error("declaredRequest의 headers가 객체가 아닙니다")),
        }
        let body = match request.prop("body") {
            None => None,
            Some(JsValue::Str(text)) if text.len() <= SERVICE_BODY_CAP => Some(text.clone()),
            Some(_) => return Err(hook_error("declaredRequest의 body가 글이 아니거나 너무 깁니다")),
        };
        // GET에는 본문을 보낼 수 없다(TS `requestService`와 같다)
        let body = if method == "GET" { None } else { body };

        self.send_http(ServiceRequest { href, method, headers, body }, false).await
    }

    /// HTTP 요청 한 번(동시 요청 확인과 화면 확인의 페이지 받기가 함께 쓴다). `page`면 페이지 받기(시간 상한 `page_timeout_ms`·본문 상한 `PAGE_BODY_CAP`·효과 `fetch_page`)다.
    /// 효과 오류·시간 초과·취소·상태 코드나 본문을 읽지 못한 것(상한 초과 포함)은 `ok:false`이고 통과로 세지 않는다
    pub(super) async fn send_http(&self, request: ServiceRequest, page: bool) -> Res<JsValue> {
        let (ms, cap, who) = if page { (self.options.page_timeout_ms, PAGE_BODY_CAP, "페이지") } else { (self.options.request_timeout_ms, SERVICE_BODY_CAP, "서비스") };
        if !ms.is_finite() || ms <= 0.0 {
            return Err(hook_error("서비스 요청 시간 상한이 0보다 큰 유한한 수가 아닙니다"));
        }
        let limit = Duration::from_secs_f64(ms / 1000.0);
        let outcome = self.guarded(|| tokio::time::timeout(limit, async { if page { self.effects.fetch_page(request.href).await } else { self.effects.request_service(request).await } })).await;
        match outcome {
            Err(_) => Ok(failed(format!("취소돼 {who} 요청을 끝까지 기다리지 않았습니다"), false, false, vec![])),
            Ok(Err(_elapsed)) => Ok(failed(format!("{who} 요청이 {} 안에 끝나지 않아 중단했습니다", if ms >= 1000.0 { format!("{}초", (ms / 1000.0).round()) } else { format!("{}밀리초", ms.round()) }), false, false, vec![])),
            Ok(Ok(Err(failure))) => {
                let failure = self.sandbox_failure(failure)?;
                Ok(failed(failure.message, failure.platform, false, vec![]))
            }
            Ok(Ok(Ok(response))) => {
                if !(100..=599).contains(&response.status) {
                    return Ok(failed(format!("{who} 응답의 상태 코드를 알아볼 수 없습니다"), false, false, vec![]));
                }
                if response.text.len() > cap {
                    return Ok(failed(format!("{who} 응답 본문이 상한을 넘어 끝까지 읽지 않았습니다"), false, false, vec![]));
                }
                Ok(ok(vec![("status", JsValue::Num(f64::from(response.status))), ("text", JsValue::Str(response.text))]))
            }
        }
    }
}
