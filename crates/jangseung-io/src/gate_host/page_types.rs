//! 화면 확인(H6c-3a, ADR-317)이 효과 trait에 주고받는 값. 호스트의 판정·상한·주소 확인은 `page.rs`가 한다.

use std::future::Future;
use std::pin::Pin;

use jangseung_guard::js_json::JsValue;

use super::SandboxFailure;

/// 브라우저 러너에 넘기는 한 번의 실행(TS `BrowserRunner(url, options)`). `href`는 호스트가 출처를 확인한 값이고 러너는 그 글자 그대로 연다
#[derive(Debug, Clone, PartialEq)]
pub struct BrowserRunRequest {
    pub href: String,
    /// 선언한 `viewport`(`{width, height}`) 그대로. 없으면 러너의 기본이다
    pub viewport: Option<JsValue>,
    /// `expectInViewport`: 첫 화면에 온전히 보여야 하는 글자. 넘기면 결과에 `viewportTexts`를 담아야 한다
    pub viewport_texts: Option<Vec<String>>,
    /// 선언한 `steps` 그대로
    pub steps: Option<JsValue>,
    /// 로드 예산을 적은 확인만 잰다
    pub measure_load: bool,
    /// 스크린샷을 저장할 곳이 있을 때만 찍는다
    pub capture: bool,
    /// 이 페이지가 요청해도 되는 출처(세션 서비스의 출처). 러너는 이 밖으로 나가는 요청을 막아야 하고(막은 것은 `blocked_requests`에 담는다), 허용 출처를 지키는 장치를 세우지 못하면 `Unavailable`로 돌려준다
    pub allowed_origins: Vec<String>,
}

/// 단계 하나의 결과와 스크린샷(PNG 바이트)
#[derive(Debug, Clone, PartialEq)]
pub struct BrowserStep {
    pub label: String,
    pub ok: bool,
    pub detail: Option<String>,
    pub screenshot: Option<Vec<u8>>,
}

/// 러너가 끝까지 돌고 낸 결과. `fields`는 판정이 읽는 값(`status`·`text`·`pageErrors`·`consoleErrors`·`failedRequests`·`mediaErrors`·`horizontalOverflowPx`·`viewportTexts`?·`loadMs`?)을 담은 객체다.
/// `blockedRequests`·`steps`는 객체에 넣지 않고 아래 필드로 따로 준다(호스트가 단계는 `{label, ok}`로 줄여 판정에 넘긴다)
#[derive(Debug, Clone, PartialEq)]
pub struct BrowserRunOutput {
    pub fields: JsValue,
    pub blocked_requests: Vec<String>,
    pub steps: Vec<BrowserStep>,
}

/// 러너의 실패. `Unavailable`만 `fallbackProbe`로 갈 수 있다(TS `BrowserUnavailableError`). 나머지는 확인의 실패다
#[derive(Debug, Clone, PartialEq)]
pub enum BrowserFailure {
    Unavailable(String),
    /// 단계 실패: 그때까지의 단계(실패한 단계의 스크린샷 포함)를 함께 준다(TS `StepFailedError`)
    StepFailed { message: String, steps: Vec<BrowserStep> },
    Failed(SandboxFailure),
}

impl BrowserFailure {
    /// 효과를 꽂지 않았다(기본 구현이 낸다)
    pub fn missing() -> Self {
        Self::Failed(SandboxFailure::missing("헤드리스 브라우저로 화면 열기"))
    }
}

pub type BrowserFuture = Pin<Box<dyn Future<Output = Result<BrowserRunOutput, BrowserFailure>> + Send>>;
