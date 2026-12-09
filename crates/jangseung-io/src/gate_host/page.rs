//! 게이트 호스트의 화면 확인 콜백(H6c-3a, ADR-317): `declaredPageFetch`·`declaredServiceUrl`·`declaredBrowserRun`·`declaredWarn`과 `declaredPageData`가 읽는 화면별 부산물.
//! 옛 TS는 `packages/agent/src/gate-check.ts`의 같은 이름 처리기와 `gate.ts`의 `#serviceOrigins`·`#saveSteps`·`#addWarning`이다.
//!
//! 통과를 정하는 코드(`gate_page`)는 고치지 않는다. 여기는 그 코드가 부르는 콜백에 답한다. 페이지 받기·브라우저 러너·스크린샷 저장은 효과 trait(`GateEffects`)에 맡기고,
//! **주소 확인·상한·시간 초과는 효과가 아니라 호스트가 한다**.
//!
//! 호출부별 막는 쪽/여는 쪽(끝까지 확인하지 못한 것은 통과가 아니라 실패나 모름이다):
//! - `declaredServiceUrl`: **여는 쪽**(받은 주소로 요청이 나간다). `base`는 이번 `check()`가 발급한 서비스 주소여야 한다(아니면 fatal). 풀린 주소가 같은 출처(scheme·host·port)이고 http(s)·사용자 정보 없음일 때만
//!   `href`를 돌려주고 요청해도 되는 주소로 올린다. 아니면 `ok:false`다(TS `serviceUrl`이 던지는 것). 불투명 출처(`file:`·`data:`)는 서로 같지 않다.
//! - `declaredPageFetch`: **여는 쪽**. `href`는 이번 `check()`에서 `declaredResolveUrl`(sameOrigin 참)이나 `declaredServiceUrl`이 승인한 값과 **글자까지 같을 때만** 받는다(아니면 fatal).
//!   TS는 아무 주소나 받는다: 확인한 값과 받는 값이 같은 값이게 한 것이 다르다. 리다이렉트는 따라가지 않는다(3xx를 그대로 돌려준다). 시간 초과(30초)·상한(`PAGE_BODY_CAP`) 초과·효과 오류는 `ok:false`다.
//! - `declaredBrowserRun`: **여는 쪽**(러너가 그 주소를 열고 `allowedOrigins` 안에서만 요청하게 한다). `href`는 위와 같은 승인 주소여야 하고, `index`는 선언한 화면(`auto:false`)이나 `declaredAutoReady`로 고른 자동 화면(`auto:true`) 안이어야 한다(아니면 fatal).
//!   허용 출처는 **호스트가** 세션의 managed 서비스(`offServices` 제외)마다 효과 `endpoint`로 풀어 http(s)·호스트 있음·사용자 정보 없음인 것의 출처만 모은다(풀지 못한 서비스는 건너뛴다: 허용이 줄어드는 쪽이다).
//!   러너 오류는 `ok:false`이고 못 띄운 오류만 `kind:"unavailable"`이다. 결과의 단계는 `{label, ok}`로 줄이고 스크린샷은 저장할 곳이 있을 때만 찍어 저장한다(저장 실패는 단계에 식별자가 없을 뿐 결과를 바꾸지 않는다).
//!   러너 전체에 시간 상한(`browser_timeout_ms`)을 둔다(TS는 없다).
//! - `declaredWarn`: 막지 않는 참고 문구를 이름별로 모은다. 이름 수·이름별 개수에 상한을 두고 넘으면 fatal이다(조용히 버리지 않는다).
//!
//! 화면별 부산물(단계·막은 요청·로드 시간·경고)은 `HookRun`이 `check()`마다 새로 만들고 `declaredBegin`이 선언이 있으면 비운다.

use std::collections::HashMap;
use std::time::Duration;

use jangseung_guard::js::json_quote;
use jangseung_guard::js_json::{self, JsValue};

use super::reads::managed_of;
use super::service_http::{resolve_url, service_base};
use super::verify::{failed, off_services, strings};
use super::{hook_error, lock, ok, BrowserFailure, BrowserRunRequest, BrowserStep, Core, GateRunError, HookRun, ServiceRequest};

type Res<T> = Result<T, GateRunError>;

/// 부산물을 모으는 이름(화면) 수의 상한
const MAX_NAMES: usize = 1024;
/// 이름 하나가 모으는 경고 수의 상한
const MAX_WARNINGS: usize = 64;
/// 한 화면의 단계 수의 상한
const MAX_STEPS: usize = 200;
/// 허용 출처 수의 상한
const MAX_ORIGINS: usize = 64;

/// 화면별 부산물. 이름은 `gate_declared`가 정한 화면 이름이다
#[derive(Default)]
pub(super) struct PageMaps {
    steps: HashMap<String, Vec<JsValue>>,
    blocked: HashMap<String, Vec<String>>,
    load_ms: HashMap<String, f64>,
    warnings: HashMap<String, Vec<String>>,
}

impl PageMaps {
    pub(super) fn clear(&mut self) {
        *self = Self::default();
    }

    fn names(&self) -> usize {
        self.steps.len().max(self.blocked.len()).max(self.load_ms.len()).max(self.warnings.len())
    }

    /// `declaredPageData`의 항목 하나(TS와 같다: 단계·로드 시간은 있을 때만, 막은 요청·경고는 없으면 빈 목록)
    pub(super) fn item(&self, name: &str) -> JsValue {
        js_json::object(vec![
            ("steps", self.steps.get(name).map(|steps| JsValue::Arr(steps.clone()))),
            ("loadMs", self.load_ms.get(name).map(|ms| JsValue::Num(*ms))),
            ("blocked", Some(strings(self.blocked.get(name).map_or(&[][..], Vec::as_slice)))),
            ("warnings", Some(strings(self.warnings.get(name).map_or(&[][..], Vec::as_slice)))),
        ])
    }

    fn check_room(&self, name: &str) -> Res<()> {
        let known = self.steps.contains_key(name) || self.blocked.contains_key(name) || self.load_ms.contains_key(name) || self.warnings.contains_key(name);
        if !known && self.names() >= MAX_NAMES {
            return Err(hook_error("화면 부산물을 모으는 이름이 너무 많습니다"));
        }
        Ok(())
    }
}

fn text_of(value: Option<&JsValue>, what: &str) -> Res<String> {
    value.and_then(JsValue::as_str).map(str::to_owned).ok_or_else(|| hook_error(format!("{what}가 글이 아닙니다")))
}

/// 주소를 물어도 되는 서비스: 선언한 화면의 서비스·`fallbackProbe`의 서비스·`expectFromApi`의 서비스
pub(super) fn page_services(pages: &[JsValue]) -> Res<Vec<String>> {
    let mut services = Vec::new();
    for page in pages {
        services.push(text_of(page.prop("service"), "workflow.pageChecks의 service")?);
        for key in ["fallbackProbe", "expectFromApi"] {
            if let Some(extra) = page.prop(key).filter(|value| value.truthy()) {
                if !matches!(extra, JsValue::Obj(_)) {
                    return Err(hook_error(format!("workflow.pageChecks의 {key}가 객체가 아닙니다")));
                }
                services.push(text_of(extra.prop("service"), &format!("workflow.pageChecks의 {key}.service"))?);
            }
        }
    }
    Ok(services)
}

fn elapsed_text(ms: f64) -> String {
    if ms >= 1000.0 {
        format!("{}초", (ms / 1000.0).round())
    } else {
        format!("{}밀리초", ms.round())
    }
}

fn step_value(label: &str, ok: bool, detail: Option<&str>, artifact: Option<String>) -> JsValue {
    js_json::object(vec![("label", Some(JsValue::str(label))), ("ok", Some(JsValue::Bool(ok))), ("detail", detail.map(JsValue::str)), ("artifact", artifact.map(JsValue::Str))])
}

impl Core {
    /// 화면 확인 콜백. `pages`는 부를 때의 선언의 `pageChecks`다
    pub(super) async fn page_op(&self, run: &HookRun, op: &str, request: &JsValue, pages: &[JsValue], auto_pages: &[JsValue]) -> Res<JsValue> {
        match op {
            "declaredServiceUrl" => {
                let base = text_of(request.prop("base"), "declaredServiceUrl의 base")?;
                let path = text_of(request.prop("path"), "declaredServiceUrl의 path")?;
                if !lock(&run.service_http).has_endpoint(&base) {
                    return Err(hook_error("발급하지 않은 서비스 주소를 기준으로 주소를 풀라는 요청입니다"));
                }
                match resolve_url(&base, &path) {
                    Err(message) => Ok(failed(message, false, false, vec![])),
                    // 서비스 밖 호스트를 가리키면 요청하지 않는다(#1187)
                    Ok((_, false)) => Ok(failed(format!("경로({})가 서비스 밖 호스트를 가리켜 요청하지 않았습니다", json_quote(&path)), false, false, vec![])),
                    Ok((href, true)) => {
                        lock(&run.service_http).approve(&href)?;
                        Ok(ok(vec![("href", JsValue::Str(href))]))
                    }
                }
            }
            "declaredPageFetch" => {
                let href = text_of(request.prop("href"), "declaredPageFetch의 href")?;
                if !lock(&run.service_http).is_approved(&href) {
                    return Err(hook_error("출처를 확인하지 않은 주소를 받으라는 요청입니다"));
                }
                self.send_http(ServiceRequest { href, method: "GET".to_owned(), headers: Vec::new(), body: None }, true).await
            }
            "declaredWarn" => {
                let name = text_of(request.prop("name"), "declaredWarn의 name")?;
                let message = text_of(request.prop("message"), "declaredWarn의 message")?;
                let mut maps = lock(&run.pages);
                maps.check_room(&name)?;
                let list = maps.warnings.entry(name).or_default();
                if list.len() >= MAX_WARNINGS {
                    return Err(hook_error("화면 하나의 참고 문구가 너무 많습니다"));
                }
                list.push(message);
                Ok(ok(vec![]))
            }
            "declaredBrowserRun" => self.browser_run(run, request, pages, auto_pages).await,
            other => Err(hook_error(format!("이 엔진이 아직 구현하지 않은 게이트 콜백입니다: {other}"))),
        }
    }

    /// 세션 서비스의 출처(옛 `#serviceOrigins`). 끝까지 묻지 못했으면(취소) `Err(응답)`이다. 주소를 풀지 못한 서비스는 건너뛴다
    async fn service_origins(&self) -> Res<Result<Vec<String>, JsValue>> {
        let project = self.gate.with_state(|state| state.project.clone());
        let names: Vec<String> = managed_of(&project)?.into_iter().map(|service| service.name).collect();
        let off = off_services(&project)?.unwrap_or_default();
        let mut origins: Vec<String> = Vec::new();
        for name in names.into_iter().filter(|name| !off.contains(name)) {
            match self.guarded(|| self.effects.endpoint(name.clone())).await {
                Err(_) => return Ok(Err(failed("취소돼 허용 출처를 끝까지 모으지 않았습니다".to_owned(), false, false, vec![]))),
                Ok(Err(failure)) => {
                    // 효과를 꽂지 않은 것은 호스트를 잘못 이은 것이다. 그 밖의 실패(아직 준비되지 않았거나 없는 서비스)는 건너뛴다
                    self.sandbox_failure(failure)?;
                }
                Ok(Ok(url)) => {
                    let Some(base) = service_base(&url) else { continue };
                    let origin = base.origin().ascii_serialization();
                    if !origins.contains(&origin) {
                        if origins.len() >= MAX_ORIGINS {
                            return Err(hook_error("허용 출처가 너무 많습니다"));
                        }
                        origins.push(origin);
                    }
                }
            }
        }
        Ok(Ok(origins))
    }

    /// 옛 `#saveSteps`. 스크린샷을 저장할 곳이 있고 단계에 스크린샷이 있으면 저장해 식별자를 붙인다(빈 식별자는 붙이지 않는다). 저장 실패는 식별자 없이 둔다. 취소되면 `Err(())`다
    async fn save_steps(&self, name: &str, steps: &[BrowserStep]) -> Res<Result<Vec<JsValue>, ()>> {
        if steps.len() > MAX_STEPS {
            return Err(hook_error("화면 확인의 단계가 너무 많습니다"));
        }
        let has_save = self.effects.saves_artifacts();
        let mut saved = Vec::with_capacity(steps.len());
        for (index, step) in steps.iter().enumerate() {
            let mut artifact = None;
            if let (true, Some(shot)) = (has_save, &step.screenshot) {
                let title = format!("{name} {}. {}", index + 1, step.label);
                match self.guarded(|| self.effects.save_artifact(title, shot.clone())).await {
                    Err(_) => return Ok(Err(())),
                    Ok(Ok(id)) if !id.is_empty() => artifact = Some(id),
                    Ok(Ok(_)) => {}
                    Ok(Err(failure)) if failure.missing => return Err(hook_error(failure.message)),
                    Ok(Err(_)) => {}
                }
            }
            saved.push(step_value(&step.label, step.ok, step.detail.as_deref(), artifact));
        }
        Ok(Ok(saved))
    }

    async fn browser_run(&self, run: &HookRun, request: &JsValue, pages: &[JsValue], auto_pages: &[JsValue]) -> Res<JsValue> {
        let auto = match request.prop("auto") {
            Some(JsValue::Bool(auto)) => *auto,
            _ => return Err(hook_error("declaredBrowserRun의 auto가 불리언이 아닙니다")),
        };
        // 자동 화면은 `declaredAutoReady`로 고른 목록의 번호로만 연다(고르지 않았으면 목록이 비어 어떤 번호도 밖이다)
        let pages = if auto { auto_pages } else { pages };
        let index = match request.prop("index") {
            Some(JsValue::Num(n)) if n.is_finite() && *n >= 0.0 && n.fract() == 0.0 && (*n as usize) < pages.len() => *n as usize,
            _ => return Err(hook_error("declaredBrowserRun의 index가 선언한 화면 밖입니다")),
        };
        let name = text_of(request.prop("name"), "declaredBrowserRun의 name")?;
        let href = text_of(request.prop("href"), "declaredBrowserRun의 href")?;
        if !lock(&run.service_http).is_approved(&href) {
            return Err(hook_error("출처를 확인하지 않은 주소를 열라는 요청입니다"));
        }
        let page = &pages[index];
        let viewport = match page.prop("viewport") {
            None | Some(JsValue::Null) => None,
            Some(value @ JsValue::Obj(_)) => Some(value.clone()),
            Some(_) => return Err(hook_error("workflow.pageChecks의 viewport가 객체가 아닙니다")),
        };
        let viewport_texts = match page.prop("expectInViewport").filter(|value| value.truthy()) {
            None => None,
            Some(JsValue::Arr(items)) => Some(items.iter().map(|item| item.as_str().map(str::to_owned).ok_or_else(|| hook_error("workflow.pageChecks의 expectInViewport에 글이 아닌 항목이 있습니다"))).collect::<Res<Vec<_>>>()?),
            Some(_) => return Err(hook_error("workflow.pageChecks의 expectInViewport가 목록이 아닙니다")),
        };
        let steps = match page.prop("steps") {
            None | Some(JsValue::Null) => None,
            Some(value @ JsValue::Arr(_)) => Some(value.clone()),
            Some(_) => return Err(hook_error("workflow.pageChecks의 steps가 목록이 아닙니다")),
        };
        let allowed_origins = match self.service_origins().await? {
            Ok(origins) => origins,
            Err(response) => return Ok(response),
        };
        let browser = BrowserRunRequest { href, viewport, viewport_texts, steps, measure_load: page.prop("maxLoadMs").is_some(), capture: self.effects.saves_artifacts(), allowed_origins };

        let ms = self.options.browser_timeout_ms;
        if !ms.is_finite() || ms <= 0.0 {
            return Err(hook_error("화면 확인 시간 상한이 0보다 큰 유한한 수가 아닙니다"));
        }
        let limit = Duration::from_secs_f64(ms / 1000.0);
        let cancelled = || failed("취소돼 화면을 끝까지 확인하지 않았습니다".to_owned(), false, false, vec![]);
        let outcome = match self.guarded(|| tokio::time::timeout(limit, self.effects.run_browser(browser))).await {
            Err(_) => return Ok(cancelled()),
            Ok(Err(_elapsed)) => return Ok(failed(format!("화면 확인이 {} 안에 끝나지 않아 중단했습니다", elapsed_text(ms)), false, false, vec![])),
            Ok(Ok(outcome)) => outcome,
        };
        let output = match outcome {
            Ok(output) => output,
            Err(BrowserFailure::Unavailable(message)) => return Ok(failed(self.redacted(&message), false, false, vec![("kind", Some(JsValue::str("unavailable")))])),
            Err(BrowserFailure::StepFailed { message, steps }) => {
                // 실패한 단계의 스크린샷도 결과에 남긴다
                let Ok(saved) = self.save_steps(&name, &steps).await? else { return Ok(cancelled()) };
                {
                    let mut maps = lock(&run.pages);
                    maps.check_room(&name)?;
                    maps.steps.insert(name, saved);
                }
                return Ok(failed(self.redacted(&message), false, false, vec![]));
            }
            Err(BrowserFailure::Failed(failure)) => {
                let failure = self.sandbox_failure(failure)?;
                return Ok(failed(failure.message, failure.platform, false, vec![]));
            }
        };

        let JsValue::Obj(fields) = &output.fields else { return Err(hook_error("브라우저 러너의 결과가 객체가 아닙니다")) };
        let load_ms = match output.fields.prop("loadMs") {
            None => None,
            Some(JsValue::Num(ms)) => Some(*ms),
            Some(_) => return Err(hook_error("브라우저 러너 결과의 loadMs가 수가 아닙니다")),
        };
        let saved = if self.effects.saves_artifacts() {
            match self.save_steps(&name, &output.steps).await? {
                Ok(saved) => Some(saved),
                Err(()) => return Ok(cancelled()),
            }
        } else {
            None
        };
        {
            let mut maps = lock(&run.pages);
            maps.check_room(&name)?;
            if let Some(saved) = saved {
                maps.steps.insert(name.clone(), saved);
            }
            if !output.blocked_requests.is_empty() {
                maps.blocked.insert(name.clone(), output.blocked_requests.clone());
            }
            if let Some(ms) = load_ms {
                maps.load_ms.insert(name, ms);
            }
        }
        // 판정에 쓰는 값만 돌려준다: 막은 요청은 따로 모았고 단계는 `{label, ok}`로 줄인다(스크린샷·세부는 싣지 않는다)
        let mut result = js_json::JsObject::new();
        for (key, value) in fields.entries() {
            if key != "blockedRequests" && key != "steps" {
                result.set(key, value.clone());
            }
        }
        result.set("steps", JsValue::Arr(output.steps.iter().map(|step| step_value(&step.label, step.ok, None, None)).collect()));
        Ok(ok(vec![("result", JsValue::Obj(result))]))
    }
}
