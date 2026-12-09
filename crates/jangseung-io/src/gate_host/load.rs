//! 게이트 호스트의 부하 확인 콜백(H6c-3c, ADR-319): `declaredLoadSupported`·`declaredRunLoad`와 `declaredBegin`이 읽는 `workflow.loadChecks` 선언.
//! 옛 TS는 `packages/agent/src/gate-check.ts`의 같은 이름 처리기다.
//!
//! 통과를 정하는 코드(`gate_declared`의 `run_load_checks`, `jangseung_guard::load_check`)는 고치지 않는다. 여기는 그 코드가 부르는 콜백에 답한다.
//! 러너를 띄우는 일(도커 컨테이너)과 지원 여부는 효과 trait(`GateEffects`)에 맡기고, **요청 모양 확인·시간 상한·결과 모양 확인은 호스트가 한다**.
//!
//! 호출부별 막는 쪽/여는 쪽(끝까지 재지 못한 것은 통과가 아니라 실패나 모름이다):
//! - `declaredBegin`의 `loads`: **여는 쪽**(틀리면 선언한 부하 확인이 조용히 빠진다). 선언이 모양을 어기면(객체가 아님, 수가 아닌 `concurrent`, 상한 밖의 수, 비정상 기준값) 빈 계획이 아니라 fatal이다.
//!   개수·동시 연결·전체 요청·준비 요청·헤더·본문의 상한은 스키마(`WorkflowLoadCheckSchema`)와 같다. 기준값(`p50Ms` 등)은 유한한 양수여야 한다(NaN은 어떤 값과 견줘도 "넘지 않음"이라 통과가 된다).
//! - `declaredLoadSupported`: 선언한 부하 확인이 있을 때만 답한다(아니면 fatal). 효과가 "지원 안 함"이라고 답하면 `supported:false`이고, `gate_declared`가 그것을 실패한 확인과 플랫폼 실패로 적는다(TS와 같다.
//!   통과로 접지 않는다). 효과를 꽂지 않았으면(missing) 지원 안 함이 아니라 호스트를 잘못 이은 것이라 fatal이다.
//! - `declaredRunLoad`: **여는 쪽**(받은 요청이 러너로 나간다). 요청은 부를 때의 게이트 상태의 선언 하나에서 `load_request_for`로 만든 값과 **글자까지 같을 때만** 효과로 간다(아니면 fatal, 효과는 부르지 않는다).
//!   러너는 서비스 이름과 컨테이너 포트로만 대상을 정하므로(경로가 다른 호스트를 가리킬 방법이 없다) 대상이 선언한 서비스 밖으로 나가지 않는다. TS는 받은 요청을 그대로 넘긴다.
//!   러너 한 번에 시간 상한(`load_timeout_ms`, TS `LOAD_LIMIT_MS`)을 두고, 세 신호와 함께 효과 Future를 버린다. 시간 초과는 TS처럼 플랫폼 실패다.
//!   효과가 돌려준 값은 러너 출력과 같은 규칙(`parse_load_output`)으로 다시 읽는다: 필드 누락·NaN·음수·소수·합이 맞지 않는 값은 재지 못한 것(플랫폼 실패)이다. 덜 센 결과로 통과하지 않는다.

use std::time::Duration;

use jangseung_guard::js_json::{self, JsValue};
use jangseung_guard::load_check::load_request_for;
use jangseung_guard::load_runner::parse_load_output;

use super::verify::failed;
use super::{hook_error, ok, Core, GateRunError};
use crate::gate_declared::{enc_value, lossy};

type Res<T> = Result<T, GateRunError>;

/// 선언한 부하 확인 개수의 상한(스키마 `MAX_LOAD_CHECKS`)
pub(super) const MAX_LOAD_CHECKS: usize = 5;
/// 동시 연결 수의 상한(스키마 `MAX_LOAD_CONCURRENT`)
pub(super) const MAX_LOAD_CONCURRENT: u32 = 1000;
/// 재는 요청 수의 상한(스키마 `MAX_LOAD_REQUESTS`)
pub(super) const MAX_LOAD_REQUESTS: u32 = 10_000;
/// 준비 요청 수의 상한(스키마 `warmup`)
const MAX_LOAD_WARMUP: u32 = 1000;
/// 헤더 수의 상한(스키마 `MAX_CONCURRENCY_HEADERS`)
const MAX_HEADERS: usize = 5;
/// 본문 길이의 상한(UTF-16 단위, 스키마 `MAX_CONCURRENCY_BODY`)
const MAX_BODY_UNITS: usize = 8 * 1024;
/// 러너 한 번을 기다리는 시간(ms)의 기본값. TS `LOAD_LIMIT_MS` = 러너가 스스로 끝내는 상한(60초) + 요청 제한 시간(10초) + 여유(30초)
pub const LOAD_LIMIT_MS: f64 = 100_000.0;

const CREDENTIAL_HEADERS: [&str; 5] = ["authorization", "proxy-authorization", "cookie", "set-cookie", "x-api-key"];

/// 효과가 러너에 넘길 요청. 선언한 부하 확인 하나에서 호스트가 만든 값이다(`load_request_for`와 같은 내용)
#[derive(Debug, Clone, PartialEq)]
pub struct LoadRequest {
    /// 대상 서비스(선언한 서비스). 러너는 이 서비스의 컨테이너 포트로만 보낸다
    pub service: String,
    pub method: String,
    /// `/`로 시작하는 경로와 쿼리. `{{seq}}`·`{{uuid}}`는 러너가 채운다
    pub path: String,
    pub headers: Vec<(String, String)>,
    pub body: Option<String>,
    pub concurrent: u32,
    pub requests: u32,
    pub warmup: u32,
    /// 응답 시간을 이 상태 코드의 응답만으로 낸다. 비어 있으면 받은 응답 전부
    pub latency_of: Vec<u16>,
}

impl LoadRequest {
    /// TS `LoadRequest`의 JSON 객체(`encodeNative` 하기 전, 짝 없는 서로게이트가 없는 글). 효과가 러너 설정을 만들 때 쓴다
    pub fn to_value(&self) -> JsValue {
        let headers = (!self.headers.is_empty()).then(|| js_json::object(self.headers.iter().map(|(name, value)| (name.as_str(), Some(JsValue::str(value)))).collect()));
        js_json::object(vec![
            ("service", Some(JsValue::str(&self.service))),
            ("method", Some(JsValue::str(&self.method))),
            ("path", Some(JsValue::str(&self.path))),
            ("headers", headers),
            ("body", self.body.as_ref().map(JsValue::str)),
            ("concurrent", Some(JsValue::Num(f64::from(self.concurrent)))),
            ("requests", Some(JsValue::Num(f64::from(self.requests)))),
            ("warmup", Some(JsValue::Num(f64::from(self.warmup)))),
            ("latencyOf", (!self.latency_of.is_empty()).then(|| JsValue::Arr(self.latency_of.iter().map(|code| JsValue::Num(f64::from(*code))).collect()))),
        ])
    }
}

fn present(value: Option<&JsValue>) -> Option<&JsValue> {
    value.filter(|value| !matches!(value, JsValue::Null))
}

/// 정수 하나(`min..=max`). 수가 아니거나 소수이거나 범위 밖이면 오류다
fn int_in(value: Option<&JsValue>, what: &str, min: u32, max: u32) -> Res<u32> {
    match value {
        Some(JsValue::Num(n)) if n.is_finite() && n.fract() == 0.0 && *n >= f64::from(min) && *n <= f64::from(max) => Ok(*n as u32),
        _ => Err(hook_error(format!("{what}가 {min} 이상 {max} 이하의 정수가 아닙니다"))),
    }
}

fn text_of(value: Option<&JsValue>, what: &str) -> Res<String> {
    value.and_then(JsValue::as_str).map(str::to_owned).ok_or_else(|| hook_error(format!("{what}가 글이 아닙니다")))
}

/// 상태 코드 목록(`latencyOf`·`allStatusIn`): 비어 있지 않은 100~599의 정수
fn codes_of(value: Option<&JsValue>, what: &str) -> Res<Vec<u16>> {
    match present(value) {
        None => Ok(Vec::new()),
        Some(JsValue::Arr(items)) if !items.is_empty() => items.iter().map(|item| int_in(Some(item), what, 100, 599).map(|code| code as u16)).collect(),
        Some(_) => Err(hook_error(format!("{what}가 비어 있지 않은 상태 코드 목록이 아닙니다"))),
    }
}

/// 기대 기준: 응답 시간 기준은 유한한 양수이고 최소 하나는 있어야 한다. 모양이 어긋난 기준은 통과를 넓힌다(NaN은 어떤 응답 시간과 견줘도 "넘지 않음"이다)
fn validate_expect(expect: Option<&JsValue>) -> Res<()> {
    let Some(expect @ JsValue::Obj(_)) = expect else { return Err(hook_error("workflow.loadChecks의 expect가 객체가 아닙니다")) };
    let mut limits = 0;
    for key in ["p50Ms", "p95Ms", "p99Ms", "maxMs"] {
        match present(expect.prop(key)) {
            None => {}
            Some(JsValue::Num(n)) if n.is_finite() && *n > 0.0 => limits += 1,
            Some(_) => return Err(hook_error(format!("workflow.loadChecks의 expect.{key}가 유한한 양수가 아닙니다"))),
        }
    }
    if limits == 0 {
        return Err(hook_error("workflow.loadChecks의 expect에 응답 시간 기준이 없습니다"));
    }
    codes_of(expect.prop("latencyOf"), "workflow.loadChecks의 expect.latencyOf")?;
    codes_of(expect.prop("allStatusIn"), "workflow.loadChecks의 expect.allStatusIn")?;
    match present(expect.prop("successCount")) {
        None => {}
        Some(count @ JsValue::Obj(_)) => {
            let mut given = 0;
            for key in ["exactly", "atMost"] {
                if let Some(value) = present(count.prop(key)) {
                    int_in(Some(value), &format!("workflow.loadChecks의 expect.successCount.{key}"), 0, u32::MAX)?;
                    given += 1;
                }
            }
            if given == 0 {
                return Err(hook_error("workflow.loadChecks의 expect.successCount에 exactly나 atMost가 없습니다"));
            }
        }
        Some(_) => return Err(hook_error("workflow.loadChecks의 expect.successCount가 객체가 아닙니다")),
    }
    Ok(())
}

/// 선언한 부하 확인 하나를 읽는다(모양이 틀리면 fatal). 돌려주는 요청은 효과로 가는 값이다
pub(super) fn read_load_check(check: &JsValue) -> Res<LoadRequest> {
    let JsValue::Obj(_) = check else { return Err(hook_error("workflow.loadChecks 항목이 객체가 아닙니다")) };
    let plain = lossy(check);
    text_of(plain.prop("name"), "workflow.loadChecks의 name")?;
    let service = text_of(plain.prop("service"), "workflow.loadChecks의 service")?;
    let method = text_of(plain.prop("method"), "workflow.loadChecks의 method")?;
    if !["GET", "POST", "PUT", "PATCH", "DELETE"].contains(&method.as_str()) {
        return Err(hook_error("workflow.loadChecks의 method를 알 수 없습니다"));
    }
    let path = text_of(plain.prop("path"), "workflow.loadChecks의 path")?;
    if !path.starts_with('/') || path.starts_with("//") {
        return Err(hook_error("workflow.loadChecks의 path가 \"/\"로 시작하고 \"//\"로 시작하지 않는 경로가 아닙니다"));
    }
    let concurrent = int_in(plain.prop("concurrent"), "workflow.loadChecks의 concurrent", 1, MAX_LOAD_CONCURRENT)?;
    let requests = match present(plain.prop("requests")) {
        None => concurrent,
        Some(value) => int_in(Some(value), "workflow.loadChecks의 requests", concurrent, MAX_LOAD_REQUESTS)?,
    };
    let warmup = match present(plain.prop("warmup")) {
        None => 0,
        Some(value) => int_in(Some(value), "workflow.loadChecks의 warmup", 0, MAX_LOAD_WARMUP)?,
    };
    let headers = match present(plain.prop("headers")) {
        None => Vec::new(),
        Some(JsValue::Obj(object)) => {
            if object.entries().len() > MAX_HEADERS {
                return Err(hook_error("workflow.loadChecks의 headers가 너무 많습니다"));
            }
            let mut out = Vec::new();
            for (name, value) in object.entries() {
                let value = value.as_str().filter(|value| !value.is_empty() && value.bytes().all(|byte| (0x20..=0x7e).contains(&byte)));
                let name_ok = !name.is_empty() && name.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-');
                let (true, Some(value)) = (name_ok && !CREDENTIAL_HEADERS.contains(&name.to_ascii_lowercase().as_str()), value) else { return Err(hook_error("workflow.loadChecks의 headers 항목을 쓸 수 없습니다")) };
                out.push((name.clone(), value.to_owned()));
            }
            out
        }
        Some(_) => return Err(hook_error("workflow.loadChecks의 headers가 객체가 아닙니다")),
    };
    let body = match present(plain.prop("body")) {
        None => None,
        Some(JsValue::Str(body)) if body.encode_utf16().count() <= MAX_BODY_UNITS => Some(body.clone()),
        Some(_) => return Err(hook_error("workflow.loadChecks의 body가 글이 아니거나 너무 깁니다")),
    };
    validate_expect(plain.prop("expect"))?;
    let latency_of = codes_of(plain.prop("expect").and_then(|expect| expect.prop("latencyOf")), "workflow.loadChecks의 expect.latencyOf")?;
    Ok(LoadRequest { service, method, path, headers, body, concurrent, requests, warmup, latency_of })
}

/// `workflow.loadChecks`를 읽는다(없거나 `null`이면 빈 목록, 목록이 아니거나 항목 모양·개수가 틀리면 fatal)
pub(super) fn read_load_checks(value: Option<&JsValue>) -> Res<Vec<JsValue>> {
    match value {
        None | Some(JsValue::Null) => Ok(Vec::new()),
        Some(JsValue::Arr(items)) => {
            if items.len() > MAX_LOAD_CHECKS {
                return Err(hook_error("workflow.loadChecks가 너무 많습니다"));
            }
            for item in items {
                read_load_check(item)?;
            }
            Ok(items.clone())
        }
        Some(_) => Err(hook_error("workflow.loadChecks의 모양을 알 수 없어 선언한 검사를 읽지 못했습니다")),
    }
}

/// 받은 요청과 글자까지 같은 요청을 만드는 선언을 찾는다(`gate_declared`가 `load_request_for`로 만들어 `encodeStrings` 한 것과 같은 길로 만든다)
fn declared_request(loads: &[JsValue], request: &JsValue) -> Option<LoadRequest> {
    let wire = js_json::stringify(request);
    loads.iter().find_map(|check| {
        let made = load_request_for(&lossy(check)).ok()?;
        if js_json::stringify(&enc_value(&made)) != wire {
            return None;
        }
        read_load_check(check).ok()
    })
}

impl Core {
    pub(super) async fn load_op(&self, op: &str, request: &JsValue, loads: &[JsValue]) -> Res<JsValue> {
        if loads.is_empty() {
            return Err(hook_error("선언하지 않은 부하 확인을 묻는 요청입니다"));
        }
        match op {
            // 지원 여부를 알 수 없으면(효과를 꽂지 않았거나 읽지 못함) "지원 안 함"으로 답하지 않고 닫는다
            "declaredLoadSupported" => match self.effects.load_supported() {
                Ok(supported) => Ok(ok(vec![("supported", JsValue::Bool(supported))])),
                Err(failure) => Err(hook_error(failure.message)),
            },
            "declaredRunLoad" => {
                let Some(request) = request.prop("request") else { return Err(hook_error("declaredRunLoad의 request가 없습니다")) };
                let Some(load) = declared_request(loads, request) else { return Err(hook_error("선언하지 않은 부하 확인을 돌리라는 요청입니다")) };
                self.run_load(load).await
            }
            other => Err(hook_error(format!("이 엔진이 아직 구현하지 않은 게이트 콜백입니다: {other}"))),
        }
    }

    /// 러너 한 번. 끝났으면 `{ok:true, result}`, 실패·취소·시간 초과·읽지 못한 결과는 `ok:false`(시간 초과·읽지 못함은 플랫폼 실패), 효과를 꽂지 않았으면 fatal이다
    async fn run_load(&self, load: LoadRequest) -> Res<JsValue> {
        let ms = self.options.load_timeout_ms;
        if !ms.is_finite() || ms <= 0.0 {
            return Err(hook_error("부하 러너 시간 상한이 0보다 큰 유한한 수가 아닙니다"));
        }
        let limit = Duration::from_secs_f64(ms / 1000.0);
        let (requests, concurrent) = (f64::from(load.requests), f64::from(load.concurrent));
        let answer = match self.guarded(|| tokio::time::timeout(limit, self.effects.run_load(load))).await {
            Err(_) => return Ok(failed("취소돼 부하 확인을 끝까지 돌리지 않았습니다".to_owned(), false, false, vec![])),
            Ok(Err(_elapsed)) => return Ok(failed("부하 러너가 제한 시간 안에 끝나지 않았습니다".to_owned(), true, false, vec![])),
            Ok(Ok(answer)) => answer,
        };
        match answer {
            Err(failure) => {
                let failure = self.sandbox_failure(failure)?;
                Ok(failed(failure.message, failure.platform, false, vec![]))
            }
            Ok(result) => {
                // 러너 출력과 같은 규칙으로 다시 읽는다. 읽지 못하면 재지 못한 것이다(통과가 아니다)
                match parse_load_output(&js_json::stringify(&result), requests, concurrent) {
                    Some(parsed) => Ok(ok(vec![("result", enc_value(&parsed))])),
                    None => Ok(failed("부하 러너의 결과를 읽지 못했습니다".to_owned(), true, false, vec![])),
                }
            }
        }
    }
}
