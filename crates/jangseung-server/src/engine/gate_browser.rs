//! 게이트 호스트의 화면 확인 효과(H6e-2c, ADR-333, #1794)의 본체. `EngineGateEffects`의 `run_browser`·`saves_artifacts`·`save_artifact`가 부른다.
//! **어디에도 잇지 않았다**(시험이 부른다). 새 판정을 만들지 않았다: 화면 확인은 `jangseung_io::browser::run_in_browser`(Rust CDP 러너)를, 산출물 저장은 옛 `apps/studio/lib/server/artifacts.ts`의 규칙을 효과 경계에 감쌌다.
//!
//! # 막는 쪽/여는 쪽 (함수를 부르는 자리마다)
//! - `run_browser`의 주소(`href`)와 허용 출처(`allowed_origins`): **여는 쪽(허용 목록)**이다. 러너는 그 주소를 열고 허용 출처 안으로만 요청을 내보낸다.
//!   그래서 e-2b의 HTTP 효과와 **같은 함수**(`gate_sandbox::issued_port`)로 거른다: `http`·사용자 정보 없음·IPv4 `127.0.0.1`·이 효과가 `endpoint`로 발급한 포트일 때만 연다.
//!   허용 출처도 하나하나 같은 규칙이고 포트가 있어야 하며 경로·쿼리·조각이 없는 출처 꼴이어야 한다. **여는 주소의 출처가 허용 출처 안에 없으면 열지 않는다**(Node는 묻지 않는다: 더 닫는다).
//!   허용 출처를 `None`(제한 없음)으로 러너에 넘기는 길이 없다: 늘 `Some(목록)`이다.
//! - 못 재면 빈 성공이 아니라 `Err`다: 브라우저를 못 띄움(`Unavailable`), 이동·측정 실패, 연결 끊김, 작업이 끝나지 못함, 결과의 모양이 요청과 어긋남(첫 화면 글자를 달랬는데 보고서가 없음,
//!   로드 시간을 달랬는데 값이 없음, 단계 기록의 개수가 선언과 다름, 글자·스크린샷이 상한을 넘음)은 모두 `Err`다. 호스트는 `Err`를 통과로 읽지 않는다.
//! - 산출물 저장(`save_artifact`): 쓰는 곳이 **정해진 폴더(`<세션 폴더>/.git/b-studio/artifacts/<실행>/`)** 안이어야 하는 **여는 쪽**이다. 이름은 효과가 만든 값(순번 + 걸러낸 이름)이라 `..`·`/`·절대 경로가 들어갈 수 없고,
//!   폴더는 서술자에서 조각마다 `O_NOFOLLOW`로 내려가며(`openat`) 파일은 `O_CREAT|O_EXCL|O_NOFOLLOW`로 만든다(링크를 따라가지 않는다). 실행 식별자가 `.`·`..`이면 `run`으로 바꾼다.
//!   크기는 쓰기 전에 본다(PNG 머리·파일당 상한). 한도(200개·50MB)를 넘으면 오래된 실행 폴더부터 **안의 일반 파일만** 지우고 빈 폴더를 지운다(재귀·링크 따라가기 없음).
//!
//! # 버려지거나 신호가 서면
//! 러너는 **띄운 작업**에서 돈다. 호스트가 시간 상한·세 신호로 효과의 Future를 버리면 취소 신호(`CancelOnDrop`)가 올라 러너가 브라우저·프록시·임시 폴더를 정리하고 끝난다
//! (Chromium 자식은 `kill_on_drop`이기도 하다). 세션 종료 신호는 효과도 직접 보고(정리가 15초 안에 끝나지 않으면 작업을 버린다) 오류다.
//!
//! # 한계(시험이 못 재는 것)
//! 러너가 페이지 글자·스크린샷을 읽는 **도중**에는 상한이 없다(CDP 안에서 읽는다). 읽은 뒤에 상한(`MAX_TEXT_BYTES`·`MAX_SHOT_BYTES`·`MAX_SHOTS_TOTAL`)을 넘으면 오류로 닫는다.

use std::future::Future;
use std::io::Write;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use jangseung_guard::connection_judge::describe_step;
use jangseung_guard::js::{encode_lone_surrogates, well_formed_from_encoded};
use jangseung_guard::js_json::{self, object, JsValue};
use jangseung_io::browser::{run_in_browser, BrowserRunInput, BrowserRunOutput as IoOutput, BrowserStepAction, BrowserStepInput, RunError};
use jangseung_io::container_verify::Cancel;
use jangseung_io::gate_host::{BrowserFailure, BrowserFuture, BrowserRunOutput, BrowserRunRequest, BrowserStep, SandboxFailure, SandboxFuture};
use url::{Host, Url};

use super::gate_effects::EngineGateEffects;
use super::gate_sandbox::{issued_port, stopped, CancelOnDrop, SandboxPart};

const MEDIA_ERROR_SCRIPT: &str = include_str!("gate_browser_js/media_error_init.js");
const VIEWPORT_SCRIPT: &str = include_str!("gate_browser_js/viewport_measure.js");

/// 선언한 뷰포트가 없을 때의 기본(Node `DEFAULT_VIEWPORT`)
const DEFAULT_VIEWPORT: (u32, u32) = (1280, 800);
/// 스키마(`viewport`)의 범위
const VIEWPORT_RANGE: std::ops::RangeInclusive<f64> = 240.0..=3840.0;
/// 단계 수의 상한(호스트도 보지만 효과가 한 번 더 건다)
const MAX_STEPS: usize = 200;
/// 허용 출처 수의 상한
const MAX_ORIGINS: usize = 64;
/// 화면 글자의 상한. 읽은 뒤에 본다(위 한계 참조)
const MAX_TEXT_BYTES: usize = 8 * 1024 * 1024;
/// 스크린샷 한 장의 상한
const MAX_SHOT_BYTES: usize = 16 * 1024 * 1024;
/// 한 번의 확인이 돌려주는 스크린샷의 합 상한
const MAX_SHOTS_TOTAL: usize = 64 * 1024 * 1024;
/// 정지 신호 뒤 러너 정리를 기다리는 시간
const CLEANUP_WAIT: Duration = Duration::from_secs(15);

/// 산출물 저장의 한도(Node `MAX_ARTIFACTS`·`MAX_ARTIFACT_BYTES`)
const MAX_ARTIFACTS: usize = 200;
const MAX_ARTIFACT_BYTES: usize = 50 * 1024 * 1024;
const NAME_MAX: usize = 80;
/// 파일 이름 조각의 바이트 상한: 순번(`000-`)과 `.png`를 붙여도 파일 시스템 한도(255바이트) 안이다(4바이트 글자 80개는 넘는다, #1794 독립 검토)
const NAME_MAX_BYTES: usize = 200;
const PNG_MAGIC: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];

pub type BrowserRunFuture = Pin<Box<dyn Future<Output = Result<IoOutput, RunError>> + Send>>;
/// 러너를 부르는 함수. 진짜는 `run_in_browser`이고 시험이 가짜로 바꾼다(진짜 Chromium을 띄우지 않으려고)
pub type BrowserRunner = Arc<dyn Fn(BrowserRunInput, Arc<Cancel>) -> BrowserRunFuture + Send + Sync>;

/// 화면 확인 효과가 쓰는 값
#[derive(Clone)]
pub struct BrowserSetup {
    /// 시험이 고정한 실행 파일 목록. 없으면 환경(`JANGSEUNG_BROWSER_EXECUTABLE`)과 시스템 Chrome에서 읽는다
    pub(super) executables: Option<Vec<String>>,
    pub(super) runner: BrowserRunner,
}

impl Default for BrowserSetup {
    fn default() -> Self {
        let runner: BrowserRunner = Arc::new(|input, cancel| Box::pin(async move { run_in_browser(&input, &cancel).await }));
        BrowserSetup { executables: None, runner }
    }
}

/// 시도할 실행 파일(Node `nativeBrowserCandidates`에서 Playwright 설치 목록을 뺀 것): 지정한 것이 있으면 그것만, 없으면 시스템 Chrome
fn browser_candidates(env: &[(String, String)]) -> Vec<String> {
    let read = |name: &str| env.iter().find(|(key, _)| key == name).map(|(_, value)| value.clone());
    // 새 이름이 있으면(빈 글자여도) 새 이름이 이긴다. 없을 때만 옛 이름을 읽는다(Node `readEnv`)
    let configured = read("JANGSEUNG_BROWSER_EXECUTABLE").or_else(|| read("B_STUDIO_BROWSER_EXECUTABLE"));
    if let Some(path) = configured.filter(|path| !path.is_empty()) {
        return vec![path];
    }
    if cfg!(target_os = "macos") {
        vec!["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome".to_owned()]
    } else if cfg!(target_os = "windows") {
        Vec::new()
    } else {
        vec!["/opt/google/chrome/chrome".to_owned()]
    }
}

fn enc(text: &str) -> String {
    encode_lone_surrogates(text)
}

fn text_value(text: &str) -> JsValue {
    JsValue::str(&enc(text))
}

fn texts_value(items: &[String]) -> JsValue {
    JsValue::Arr(items.iter().map(|item| text_value(item)).collect())
}

fn failed(message: impl Into<String>) -> BrowserFailure {
    BrowserFailure::Failed(SandboxFailure::new(message))
}

fn platform_failed(message: impl Into<String>) -> BrowserFailure {
    BrowserFailure::Failed(SandboxFailure::platform(message))
}

fn sandbox_failed(failure: SandboxFailure) -> BrowserFailure {
    BrowserFailure::Failed(failure)
}

/// 허용 출처 하나가 이 효과가 발급한 출처 꼴(`http://127.0.0.1:<발급한 포트>`, 경로·쿼리·조각 없음)인가. 맞으면 직렬화한 출처를 돌려준다
fn issued_origin(part: &SandboxPart, raw: &str) -> Result<String, SandboxFailure> {
    let url = Url::parse(raw).map_err(|_| SandboxFailure::new(format!("허용 출처를 읽지 못했습니다: {raw:?}")))?;
    issued_port(part, &url)?;
    if url.path() != "/" || url.query().is_some() || url.fragment().is_some() || raw.trim_end_matches('/').contains(['?', '#']) {
        return Err(SandboxFailure::new(format!("허용 출처가 출처 꼴이 아닙니다: {raw:?}")));
    }
    Ok(url.origin().ascii_serialization())
}

fn viewport_of(value: &Option<JsValue>) -> Result<(u32, u32), BrowserFailure> {
    let Some(value) = value else { return Ok(DEFAULT_VIEWPORT) };
    let side = |key: &str| match value.prop(key) {
        Some(JsValue::Num(n)) if n.is_finite() && n.fract() == 0.0 && VIEWPORT_RANGE.contains(n) => Ok(*n as u32),
        _ => Err(failed(format!("뷰포트의 {key}가 240~3840 사이의 정수가 아닙니다"))),
    };
    Ok((side("width")?, side("height")?))
}

/// 선언한 단계를 러너의 단계로 바꾼다(Node `nativeStep`: click → fill → press → waitFor 순서로 첫 동작). 글자가 아닌 값은 거절한다
fn steps_of(value: &Option<JsValue>) -> Result<Vec<BrowserStepInput>, BrowserFailure> {
    let items = match value {
        None => return Ok(Vec::new()),
        Some(JsValue::Arr(items)) => items,
        Some(_) => return Err(failed("화면 확인의 단계가 목록이 아닙니다")),
    };
    if items.len() > MAX_STEPS {
        return Err(failed("화면 확인의 단계가 너무 많습니다"));
    }
    let text = |step: &JsValue, key: &str| -> Result<Option<String>, BrowserFailure> {
        match step.prop(key) {
            None => Ok(None),
            Some(JsValue::Str(text)) => Ok(Some(well_formed_from_encoded(text))),
            Some(_) => Err(failed(format!("단계의 {key}가 글자가 아닙니다"))),
        }
    };
    let mut steps = Vec::with_capacity(items.len());
    for step in items {
        if !matches!(step, JsValue::Obj(_)) {
            return Err(failed("단계가 객체가 아닙니다"));
        }
        let click = text(step, "click")?;
        let press = text(step, "press")?;
        let wait_for = text(step, "waitFor")?;
        let fill = match step.prop("fill") {
            None => None,
            Some(fill @ JsValue::Obj(_)) => {
                let selector = text(fill, "selector")?.ok_or_else(|| failed("단계의 fill에 selector가 없습니다"))?;
                Some((selector, text(fill, "text")?.unwrap_or_default()))
            }
            Some(_) => return Err(failed("단계의 fill이 객체가 아닙니다")),
        };
        let label = describe_step(click.as_deref(), fill.as_ref().map(|(selector, _)| selector.as_str()), press.as_deref(), wait_for.as_deref());
        let action = if let Some(selector) = click {
            BrowserStepAction::Click(selector)
        } else if let Some((selector, text)) = fill {
            BrowserStepAction::Fill { selector, text }
        } else if let Some(key) = press {
            BrowserStepAction::Press(key)
        } else if let Some(selector) = wait_for {
            BrowserStepAction::WaitFor(selector)
        } else {
            BrowserStepAction::None
        };
        steps.push(BrowserStepInput { label, action });
    }
    Ok(steps)
}

fn host_steps(steps: Vec<jangseung_io::browser::BrowserStepRecord>) -> Vec<BrowserStep> {
    steps.into_iter().map(|step| BrowserStep { label: enc(&step.label), ok: step.ok, detail: step.detail.map(|detail| enc(&detail)), screenshot: step.screenshot }).collect()
}

/// 러너가 끝까지 돌고 낸 결과를 호스트가 읽는 모양으로 바꾼다. 요청과 어긋나면 빈 성공이 아니라 `Err`다
fn output_of(output: IoOutput, wanted_texts: bool, measure_load: bool, declared_steps: usize) -> Result<BrowserRunOutput, BrowserFailure> {
    if output.text.len() > MAX_TEXT_BYTES {
        return Err(failed(format!("화면 글자가 {MAX_TEXT_BYTES}바이트 상한을 넘어 결과로 쓰지 않았습니다")));
    }
    // 단계 기록은 연 직후 하나 + 선언한 단계마다 하나다. 모자라면 실패한 단계가 빠졌을 수 있다
    if output.steps.len() != declared_steps + 1 {
        return Err(platform_failed(format!("러너의 단계 기록이 {}개인데 {}개여야 합니다", output.steps.len(), declared_steps + 1)));
    }
    let mut shots = 0usize;
    for step in &output.steps {
        let size = step.screenshot.as_ref().map_or(0, Vec::len);
        if size > MAX_SHOT_BYTES {
            return Err(failed(format!("스크린샷이 {MAX_SHOT_BYTES}바이트 상한을 넘었습니다")));
        }
        shots += size;
    }
    if shots > MAX_SHOTS_TOTAL {
        return Err(failed(format!("스크린샷의 합이 {MAX_SHOTS_TOTAL}바이트 상한을 넘었습니다")));
    }
    if !output.horizontal_overflow_px.is_finite() {
        return Err(platform_failed("가로 넘침을 재지 못했습니다"));
    }
    let viewport = match (&output.viewport_texts_json, wanted_texts) {
        (Some(json), true) => match js_json::parse(json) {
            Ok(report @ JsValue::Obj(_)) => Some(enc_value(&report)),
            _ => return Err(platform_failed("첫 화면 글자의 보고서를 읽지 못했습니다")),
        },
        (None, true) => return Err(platform_failed("첫 화면 글자의 보고서가 없습니다")),
        (_, false) => None,
    };
    if measure_load && output.load_ms.is_none_or(|ms| !ms.is_finite()) {
        return Err(platform_failed("로드 시간을 재지 못했습니다"));
    }
    let fields = object(vec![
        ("status", Some(output.status.map_or(JsValue::Null, |status| JsValue::Num(f64::from(status))))),
        ("text", Some(text_value(&output.text))),
        ("pageErrors", Some(texts_value(&output.page_errors))),
        ("consoleErrors", Some(texts_value(&output.console_errors))),
        ("failedRequests", Some(texts_value(&output.failed_requests))),
        ("mediaErrors", Some(texts_value(&output.media_errors))),
        ("horizontalOverflowPx", Some(JsValue::Num(output.horizontal_overflow_px))),
        ("viewportTexts", viewport),
        ("loadMs", if measure_load { output.load_ms.map(JsValue::Num) } else { None }),
    ]);
    Ok(BrowserRunOutput { fields, blocked_requests: output.blocked_requests.iter().map(|url| enc(url)).collect(), steps: host_steps(output.steps) })
}

fn enc_value(value: &JsValue) -> JsValue {
    match value {
        JsValue::Str(text) => JsValue::Str(enc(text)),
        JsValue::Arr(items) => JsValue::Arr(items.iter().map(enc_value).collect()),
        JsValue::Obj(object) => {
            let mut out = js_json::JsObject::new();
            for (key, item) in object.entries() {
                out.set(key, enc_value(item));
            }
            JsValue::Obj(out)
        }
        other => other.clone(),
    }
}

fn failure_of(error: RunError, stopped_now: bool) -> BrowserFailure {
    match error {
        RunError::Unavailable(message) => BrowserFailure::Unavailable(enc(&message)),
        RunError::Failed(message) | RunError::StepWithoutAction(message) => failed(enc(&message)),
        RunError::StepFailed { message, steps } => BrowserFailure::StepFailed { message: enc(&message), steps: host_steps(steps) },
        RunError::Aborted if stopped_now => sandbox_failed(stopped()),
        RunError::Aborted => failed("화면 확인이 취소되었습니다"),
    }
}

impl EngineGateEffects {
    pub(super) async fn br_run(&self, request: BrowserRunRequest) -> Result<BrowserRunOutput, BrowserFailure> {
        let part = self.part().map_err(sandbox_failed)?;
        self.live().map_err(sandbox_failed)?;
        let href = well_formed_from_encoded(&request.href);
        let url = Url::parse(&href).map_err(|_| failed("여는 주소를 읽지 못했습니다"))?;
        // 여는 쪽: 발급한 주소만. 러너는 이 파싱한 값의 글자 그대로 연다
        issued_port(&part, &url).map_err(sandbox_failed)?;
        if request.allowed_origins.len() > MAX_ORIGINS {
            return Err(failed("허용 출처가 너무 많습니다"));
        }
        let mut origins: Vec<String> = Vec::new();
        for raw in &request.allowed_origins {
            let origin = issued_origin(&part, &well_formed_from_encoded(raw)).map_err(sandbox_failed)?;
            if !origins.contains(&origin) {
                origins.push(origin);
            }
        }
        if !matches!(url.host(), Some(Host::Ipv4(_))) || !origins.contains(&url.origin().ascii_serialization()) {
            return Err(failed("여는 주소의 출처가 허용 출처 안에 없어 열지 않았습니다"));
        }
        let viewport = viewport_of(&request.viewport)?;
        let steps = steps_of(&request.steps)?;
        let declared_steps = steps.len();
        let texts: Vec<String> = request.viewport_texts.clone().unwrap_or_default().iter().map(|text| well_formed_from_encoded(text)).collect();
        let wanted_texts = !texts.is_empty();
        let viewport_script = wanted_texts.then(|| format!("{VIEWPORT_SCRIPT}({})", js_json::stringify(&JsValue::Arr(texts.iter().map(|text| JsValue::str(text)).collect()))));
        let executables = self.browser.executables.clone().unwrap_or_else(|| browser_candidates(part.config.base_env()));
        let open_label = format!("open {}", url.path());
        let input = BrowserRunInput {
            executables,
            url: url.to_string(),
            viewport,
            viewport_script,
            viewport_texts: texts,
            allowed_origins: Some(origins),
            measure_load: request.measure_load,
            media_error_script: MEDIA_ERROR_SCRIPT.to_owned(),
            steps,
            capture: request.capture,
            open_label,
        };
        let cancel = Arc::new(Cancel::default());
        let _guard = CancelOnDrop(cancel.clone());
        let stop = self.boot.stop_arc();
        let runner = self.browser.runner.clone();
        let task_cancel = cancel.clone();
        // 띄운 작업에서 돈다: 이 Future가 버려지면 `_guard`가 취소 신호를 올리고 작업이 브라우저·프록시·임시 폴더를 정리하고 끝난다
        let mut task = tokio::spawn(async move { runner(input, task_cancel).await });
        let joined = tokio::select! {
            biased;
            () = stop.cancelled() => {
                cancel.cancel();
                if tokio::time::timeout(CLEANUP_WAIT, &mut task).await.is_err() {
                    task.abort();
                }
                return Err(sandbox_failed(stopped()));
            }
            joined = &mut task => joined,
        };
        let Ok(result) = joined else { return Err(platform_failed("화면 확인 작업이 끝나지 못했습니다")) };
        if self.boot.is_cancelled() {
            return Err(sandbox_failed(stopped()));
        }
        match result {
            Ok(output) => output_of(output, wanted_texts, request.measure_load, declared_steps),
            Err(error) => Err(failure_of(error, false)),
        }
    }

    pub(super) fn br_saves_artifacts(&self) -> bool {
        matches!(&self.sandbox, Some(Ok(_)))
    }

    pub(super) async fn br_save(&self, name: String, data: Vec<u8>) -> Result<String, SandboxFailure> {
        self.part()?;
        self.live()?;
        if data.len() > MAX_ARTIFACT_BYTES {
            return Err(SandboxFailure::new(format!("스크린샷이 {MAX_ARTIFACT_BYTES}바이트 상한을 넘어 저장하지 않았습니다")));
        }
        if !data.starts_with(&PNG_MAGIC) {
            return Err(SandboxFailure::new("PNG가 아니라 저장하지 않았습니다"));
        }
        let state_dir = self.boot.state_dir().to_owned();
        let run = run_segment(&self.run_id);
        let name = safe_name(&well_formed_from_encoded(&name));
        match tokio::task::spawn_blocking(move || write_artifact(&state_dir, &run, &name, &data)).await {
            Ok(Ok(id)) => Ok(id),
            Ok(Err(error)) => Err(SandboxFailure::new(format!("스크린샷을 저장하지 못했습니다: {error}"))),
            Err(_) => Err(SandboxFailure::new("스크린샷 저장 작업이 끝나지 못했습니다")),
        }
    }
}

// ───────────────────────── 산출물 저장 ─────────────────────────

/// 실행 식별자에서 폴더 이름으로 쓸 수 있는 부분만 남긴다(Node `runSegment`). 점만 남으면(`.`·`..`) 폴더를 벗어나므로 `run`으로 바꾼다
pub(super) fn run_segment(run_id: &str) -> String {
    let kept: String = run_id.chars().filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-')).take(64).collect();
    if kept.is_empty() || kept.chars().all(|c| c == '.') {
        "run".to_owned()
    } else {
        kept
    }
}

/// 파일 이름에 쓸 수 없는 글자를 `-`로 바꾸고 길이를 줄인다(Node `safeName`). 확장자는 저장할 때 따로 붙인다
pub(super) fn safe_name(name: &str) -> String {
    use unicode_normalization::UnicodeNormalization;
    let mut cleaned = String::new();
    let mut in_bad_run = false;
    for c in name.nfc() {
        if c.is_alphanumeric() || matches!(c, '.' | '_' | '-') {
            cleaned.push(c);
            in_bad_run = false;
        } else if !in_bad_run {
            cleaned.push('-');
            in_bad_run = true;
        }
    }
    // 연속한 `-`는 하나로
    let mut squeezed = String::new();
    let mut previous_dash = false;
    for c in cleaned.chars() {
        if c == '-' {
            if !previous_dash {
                squeezed.push(c);
            }
            previous_dash = true;
        } else {
            squeezed.push(c);
            previous_dash = false;
        }
    }
    let mut cut = String::new();
    for c in squeezed.chars().take(NAME_MAX) {
        if cut.len() + c.len_utf8() > NAME_MAX_BYTES {
            break;
        }
        cut.push(c);
    }
    let trimmed = cut.trim_matches(|c| c == '-' || c == '.');
    if trimmed.is_empty() {
        "artifact".to_owned()
    } else {
        trimmed.to_owned()
    }
}

fn errno() -> std::io::Error {
    std::io::Error::last_os_error()
}

fn cstr(name: &str) -> std::io::Result<std::ffi::CString> {
    std::ffi::CString::new(name).map_err(|_| std::io::Error::other("이름에 NUL이 있습니다"))
}

/// 폴더를 서술자로 연다(링크를 따라가지 않는다)
fn open_dir_at(parent: Option<&OwnedFd>, name: &str) -> std::io::Result<OwnedFd> {
    let name = cstr(name)?;
    let flags = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
    // SAFETY: `name`은 NUL로 끝나는 유효한 C 문자열이고 `parent`의 서술자는 열려 있다
    let fd = unsafe {
        match parent {
            Some(parent) => libc::openat(parent.as_raw_fd(), name.as_ptr(), flags),
            None => libc::open(name.as_ptr(), flags),
        }
    };
    if fd < 0 {
        return Err(errno());
    }
    // SAFETY: 방금 연 서술자를 한 번만 감싼다
    Ok(unsafe { OwnedFd::from_raw_fd(fd) })
}

/// 폴더가 없으면 만들고(0700) 연다. 이미 있는 것이 링크면 `O_NOFOLLOW`가 거절한다
fn ensure_dir_at(parent: &OwnedFd, name: &str) -> std::io::Result<OwnedFd> {
    let c = cstr(name)?;
    // SAFETY: 유효한 C 문자열과 열린 서술자
    if unsafe { libc::mkdirat(parent.as_raw_fd(), c.as_ptr(), 0o700) } != 0 {
        let error = errno();
        if error.kind() != std::io::ErrorKind::AlreadyExists {
            return Err(error);
        }
    }
    open_dir_at(Some(parent), name)
}

/// 폴더의 항목 이름(`.`·`..` 제외)
fn list_dir(dir: &OwnedFd) -> std::io::Result<Vec<String>> {
    // SAFETY: `dup`한 서술자의 소유는 `fdopendir`가 가져가고 `closedir`가 닫는다
    let dup = unsafe { libc::dup(dir.as_raw_fd()) };
    if dup < 0 {
        return Err(errno());
    }
    // SAFETY: 위에서 얻은 유효한 서술자
    let handle = unsafe { libc::fdopendir(dup) };
    if handle.is_null() {
        let error = errno();
        // SAFETY: `fdopendir`가 실패하면 서술자의 소유는 아직 우리에게 있다
        unsafe { libc::close(dup) };
        return Err(error);
    }
    // `dup`한 서술자는 읽은 위치를 원본과 함께 쓴다: 처음으로 돌려 같은 서술자로 다시 읽어도 처음부터 읽게 한다(#1794 독립 검토)
    // SAFETY: 위에서 연 핸들
    unsafe { libc::rewinddir(handle) };
    let mut names = Vec::new();
    loop {
        // SAFETY: 열린 디렉터리 핸들. 돌려주는 포인터는 다음 `readdir`까지만 쓴다
        let entry = unsafe { libc::readdir(handle) };
        if entry.is_null() {
            break;
        }
        // SAFETY: `d_name`은 NUL로 끝난다
        let raw = unsafe { std::ffi::CStr::from_ptr((*entry).d_name.as_ptr()) };
        let name = raw.to_string_lossy().into_owned();
        if name != "." && name != ".." {
            names.push(name);
        }
    }
    // SAFETY: 위에서 연 핸들
    unsafe { libc::closedir(handle) };
    Ok(names)
}

/// (종류가 일반 파일인가, 크기, 수정 시각(초)). 링크를 따라가지 않는다
fn stat_at(dir: &OwnedFd, name: &str) -> std::io::Result<(bool, u64, i64, bool)> {
    let c = cstr(name)?;
    // SAFETY: `stat`은 0으로 채워도 유효한 평범한 구조체다
    let mut stat: libc::stat = unsafe { std::mem::zeroed() };
    // SAFETY: 유효한 C 문자열·열린 서술자·쓸 수 있는 구조체
    if unsafe { libc::fstatat(dir.as_raw_fd(), c.as_ptr(), &raw mut stat, libc::AT_SYMLINK_NOFOLLOW) } != 0 {
        return Err(errno());
    }
    let kind = stat.st_mode & libc::S_IFMT;
    Ok((kind == libc::S_IFREG, u64::try_from(stat.st_size).unwrap_or(0), i64::from(stat.st_mtime), kind == libc::S_IFDIR))
}

fn unlink_at(dir: &OwnedFd, name: &str, is_dir: bool) -> std::io::Result<()> {
    let c = cstr(name)?;
    // SAFETY: 유효한 C 문자열과 열린 서술자. 디렉터리는 빈 것만 지워진다(재귀 없음)
    if unsafe { libc::unlinkat(dir.as_raw_fd(), c.as_ptr(), if is_dir { libc::AT_REMOVEDIR } else { 0 }) } != 0 {
        return Err(errno());
    }
    Ok(())
}

/// 다음 순번: 지워진 번호를 다시 쓰지 않도록 가장 큰 번호에 1을 더한다
fn next_ordinal(names: &[String]) -> u64 {
    let max = names
        .iter()
        .filter_map(|name| {
            let digits: String = name.chars().take_while(char::is_ascii_digit).collect();
            (!digits.is_empty() && name[digits.len()..].starts_with('-')).then(|| digits.parse::<u64>().ok()).flatten()
        })
        .max()
        .unwrap_or(0);
    max + 1
}

/// 산출물을 쓰고 식별자(`<실행>/<파일명>`)를 돌려준다. 파일은 0600이다
fn write_artifact(state_dir: &str, run: &str, name: &str, data: &[u8]) -> std::io::Result<String> {
    let mut dir = open_dir_at(None, state_dir)?;
    for part in [".git", "b-studio", "artifacts"] {
        dir = ensure_dir_at(&dir, part)?;
    }
    let root = dir;
    let run_dir = ensure_dir_at(&root, run)?;
    // 같은 순번을 둘이 잡으면 `O_EXCL`이 거절하므로 다음 순번으로 다시 시도한다
    for _ in 0..16 {
        let ordinal = next_ordinal(&list_dir(&run_dir)?);
        let filename = format!("{ordinal:03}-{name}.png");
        let c = cstr(&filename)?;
        // SAFETY: 유효한 C 문자열과 열린 서술자
        let fd = unsafe { libc::openat(run_dir.as_raw_fd(), c.as_ptr(), libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC, 0o600 as libc::c_uint) };
        if fd < 0 {
            let error = errno();
            if error.kind() == std::io::ErrorKind::AlreadyExists {
                continue;
            }
            return Err(error);
        }
        // SAFETY: 방금 연 서술자를 한 번만 감싼다
        let mut file = std::fs::File::from(unsafe { OwnedFd::from_raw_fd(fd) });
        file.write_all(data)?;
        file.flush()?;
        drop(file);
        // 정리는 저장의 일부가 아니다: 에이전트가 쓸 수 있는 폴더라 정리가 실패해도(읽기만 폴더 등) 이미 쓴 산출물의 식별자는 돌려준다(#1794 독립 검토)
        if let Err(error) = enforce_limits(&root, run) {
            eprintln!("[b-studio] 산출물 한도 정리를 끝내지 못했습니다: {error}");
        }
        return Ok(format!("{run}/{filename}"));
    }
    Err(std::io::Error::other("산출물 순번을 잡지 못했습니다"))
}

struct RunUsage {
    name: String,
    at: i64,
    files: usize,
    bytes: u64,
}

/// 한도를 넘으면 오래된 실행 폴더부터 지운다. **안의 일반 파일만** 지우고 빈 폴더를 지운다(재귀·링크 따라가기 없음). 마지막 하나는 남긴다
/// 지금 실행(`current`)의 폴더는 지우지 않는다: 에이전트가 더 새로워 보이는 폴더를 꾸며 앞서 돌려준 산출물을 지우게 할 수 있다(#1794 독립 검토). 항목 하나의 실패는 건너뛴다
fn enforce_limits(root: &OwnedFd, current: &str) -> std::io::Result<()> {
    let mut runs = Vec::new();
    for name in list_dir(root)? {
        let Ok((_, _, at, is_dir)) = stat_at(root, &name) else { continue };
        if !is_dir {
            continue;
        }
        // 링크이거나 열 수 없는 폴더는 세지도 지우지도 않는다
        let Ok(run_dir) = open_dir_at(Some(root), &name) else { continue };
        let (mut files, mut bytes) = (0usize, 0u64);
        for entry in list_dir(&run_dir)? {
            if let Ok((true, size, _, _)) = stat_at(&run_dir, &entry) {
                files += 1;
                bytes += size;
            }
        }
        runs.push(RunUsage { name, at, files, bytes });
    }
    runs.sort_by(|a, b| a.at.cmp(&b.at).then_with(|| a.name.cmp(&b.name)));
    let mut files: usize = runs.iter().map(|run| run.files).sum();
    let mut bytes: u64 = runs.iter().map(|run| run.bytes).sum();
    let mut remaining = runs.len();
    for run in &runs {
        if files <= MAX_ARTIFACTS && bytes <= MAX_ARTIFACT_BYTES as u64 {
            break;
        }
        if remaining <= 1 {
            break;
        }
        if run.name == current {
            continue;
        }
        let Ok(run_dir) = open_dir_at(Some(root), &run.name) else { continue };
        let Ok(entries) = list_dir(&run_dir) else { continue };
        for entry in entries {
            if let Ok((true, ..)) = stat_at(&run_dir, &entry) {
                let _ = unlink_at(&run_dir, &entry, false);
            }
        }
        drop(run_dir);
        // 일반 파일이 아닌 것이 남았으면 폴더는 남는다(빈 폴더만 지워진다)
        let _ = unlink_at(root, &run.name, true);
        files = files.saturating_sub(run.files);
        bytes = bytes.saturating_sub(run.bytes);
        remaining -= 1;
    }
    Ok(())
}

pub(super) fn browser_future(this: EngineGateEffects, request: BrowserRunRequest) -> BrowserFuture {
    Box::pin(async move { this.br_run(request).await })
}

pub(super) fn save_future(this: EngineGateEffects, name: String, data: Vec<u8>) -> SandboxFuture<String> {
    Box::pin(async move { this.br_save(name, data).await })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 실행_식별자는_점만_남으면_run으로_바꾼다() {
        for id in ["", ".", "..", "...", "/", "../", "\u{0}"] {
            assert_eq!(run_segment(id), "run", "{id:?}");
        }
        assert_eq!(run_segment("a/../b"), "a..b");
        assert_eq!(run_segment("run-1_x.y"), "run-1_x.y");
        assert_eq!(run_segment(&"a".repeat(100)).len(), 64);
    }

    #[test]
    fn 파일_이름은_경로_조각이_될_수_없다() {
        for name in ["../../etc/passwd", "/abs/path", "a\\b", "..", ".", "...", "a/b", "\u{0}", "  "] {
            let safe = safe_name(name);
            assert!(!safe.contains(['/', '\\', '\u{0}']), "{name:?} -> {safe:?}");
            assert!(safe != "." && safe != "..", "{name:?} -> {safe:?}");
            assert!(!safe.is_empty());
        }
        assert_eq!(safe_name("홈 화면 1. open /"), "홈-화면-1.-open");
        assert_eq!(safe_name(&"a".repeat(200)).chars().count(), NAME_MAX);
    }

    // ── 독립 검토 지적(#1794) ──

    fn root_of(dir: &std::path::Path) -> std::path::PathBuf {
        dir.join(".git/b-studio/artifacts")
    }

    #[test]
    fn 파일_이름은_바이트로도_파일_시스템_한도_안이다() {
        // 4바이트 글자 80개 + 순번 + 확장자는 255바이트를 넘는다
        let safe = safe_name(&"𠀀".repeat(200));
        assert!(format!("001-{safe}.png").len() <= 255, "{}바이트", safe.len());
        let dir = tempfile::tempdir().unwrap();
        let png = [&PNG_MAGIC[..], b"x"].concat();
        write_artifact(dir.path().to_str().unwrap(), "run", &safe, &png).expect("긴 글자 이름도 저장돼야 한다");
    }

    #[test]
    fn 같은_서술자로_목록을_두_번_읽어도_같다() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("001-a.png"), b"x").unwrap();
        let fd = open_dir_at(None, dir.path().to_str().unwrap()).unwrap();
        assert_eq!(list_dir(&fd).unwrap(), list_dir(&fd).unwrap());
    }

    #[test]
    fn 한도_정리는_지금_실행의_산출물을_지우지_않는다() {
        let dir = tempfile::tempdir().unwrap();
        let state = dir.path().to_str().unwrap();
        let png = [&PNG_MAGIC[..], b"x"].concat();
        let first = write_artifact(state, "cur", "a", &png).unwrap();
        // 에이전트가 쓸 수 있는 폴더에 더 새로워 보이는 실행 폴더를 꾸며 한도를 넘긴다
        let fake = root_of(dir.path()).join("zz");
        std::fs::create_dir(&fake).unwrap();
        for index in 0..=MAX_ARTIFACTS {
            std::fs::write(fake.join(format!("{index:03}-x.png")), b"x").unwrap();
        }
        std::fs::File::open(&fake).unwrap().set_modified(std::time::SystemTime::now() + Duration::from_secs(3600)).unwrap();
        write_artifact(state, "cur", "b", &png).unwrap();
        assert!(root_of(dir.path()).join(&first).exists(), "앞서 돌려준 산출물 {first}이 지워졌다");
    }

    #[test]
    fn 한도_정리가_실패해도_저장은_실패하지_않는다() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let state = dir.path().to_str().unwrap();
        let png = [&PNG_MAGIC[..], b"x"].concat();
        write_artifact(state, "cur", "a", &png).unwrap();
        let old = root_of(dir.path()).join("aa-old");
        std::fs::create_dir(&old).unwrap();
        for index in 0..=MAX_ARTIFACTS {
            std::fs::write(old.join(format!("{index:03}-x.png")), b"x").unwrap();
        }
        std::fs::File::open(&old).unwrap().set_modified(std::time::SystemTime::now() - Duration::from_secs(3600)).unwrap();
        std::fs::set_permissions(&old, std::fs::Permissions::from_mode(0o500)).unwrap();
        let saved = write_artifact(state, "cur", "b", &png);
        std::fs::set_permissions(&old, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert!(saved.is_ok(), "정리 실패가 저장 실패로 번졌다: {saved:?}");
    }

    #[test]
    fn 순번은_가장_큰_번호_다음이다() {
        assert_eq!(next_ordinal(&[]), 1);
        assert_eq!(next_ordinal(&["001-a.png".to_owned(), "007-b.png".to_owned(), "x.png".to_owned(), "12.png".to_owned()]), 8);
    }

    #[test]
    fn 브라우저_실행_파일은_지정한_것이_있으면_그것만이다() {
        let env = |pairs: &[(&str, &str)]| pairs.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect::<Vec<_>>();
        assert_eq!(browser_candidates(&env(&[("JANGSEUNG_BROWSER_EXECUTABLE", "/x/chrome")])), vec!["/x/chrome".to_owned()]);
        assert_eq!(browser_candidates(&env(&[("B_STUDIO_BROWSER_EXECUTABLE", "/old/chrome")])), vec!["/old/chrome".to_owned()]);
        // 새 이름이 빈 글자면 새 이름이 이기고 "없음"으로 읽혀 기본 목록이다
        assert_eq!(browser_candidates(&env(&[("JANGSEUNG_BROWSER_EXECUTABLE", ""), ("B_STUDIO_BROWSER_EXECUTABLE", "/old/chrome")])), browser_candidates(&[]));
    }

    /// 러너에 넣는 스크립트가 TS 원본(`packages/agent/src/browser-check.ts`)과 줄 단위로 같은지: 한쪽만 고치면 어긋난다
    #[test]
    fn 페이지에_넣는_스크립트는_ts_원본의_줄과_같다() {
        let source = include_str!("../../../../packages/agent/src/browser-check.ts");
        for (name, script) in [("viewport_measure", VIEWPORT_SCRIPT), ("media_error_init", MEDIA_ERROR_SCRIPT)] {
            for line in script.lines().filter(|line| !line.trim().is_empty() && !line.contains("var names =")) {
                let in_template = line.replace('\\', "\\\\");
                assert!(source.contains(&in_template), "{name}: 원본에 없는 줄: {line}");
            }
        }
        assert!(VIEWPORT_SCRIPT.trim_end().ends_with("})"));
    }
}
