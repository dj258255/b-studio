//! 터미널 턴 끝 본체의 게이트 단계(검증 준비·게이트 반복·재시도·소진, H6e-5b-1, ADR-334, #1796). `apps/studio/lib/server/sessions.ts`의 `finishTerminalTurn` 가운데
//! `terminalVerification` 호출부터 `decideGateOutcome`의 갈래(`throw_cancel`·`fail_violation`·`retry`·`exhaust`)까지와 `retryOrClose`, `catch`의 기본 갈래를 옮겼다.
//! **어디에도 잇지 않았다**: 부르는 자리는 `TerminalHooks::stop`(H6e-6)이고 시험이 [`turn_end_gate`]를 직접 부른다. 통과 뒤 저장(`set_phase(Saving)`·`save_checkpoint`·`settle`)과
//! 저장 중 오류의 `landed` 처리는 `turn_save`(e-5b-2, ADR-335)가 한다.
//!
//! **이 조각은 어떤 경우에도 실행을 통과로 닫지 않는다.** 통과는 [`GateStageOutcome::Pass`]로 e-5b-2에 넘기고, `checking` 보호자를 쥔 채 넘긴다(저장이 끝날 때까지).
//!
//! # 순서
//! 검증 준비([`GateStageHost::verification`], 턴 상한 안) → `gate_reached` 세우기(R6) → 게이트 단계 반복(코어 `decide_gate_stage`가 읽으라는 칸을 읽는다: 거절된 경로 → 게이트 → 통과 뒤 바뀐 것)
//! → 결과 판정(코어 `decide_gate_outcome`) → 갈래별 처리. 코어를 읽은 순서대로 따른다. 읽은 값은 판정을 부를 때마다 그 순간 값으로 다시 모은다.
//!
//! # 막는 쪽/여는 쪽 (함수를 부르는 자리마다)
//! 이 모듈의 판정은 모두 **막는 쪽**이다. 여는 갈래는 [`GateStageOutcome::Pass`] 하나이고 아래를 **모두** 확인한 뒤에만 선다.
//! - 게이트 호출이 `Ok(Pass)`로 끝났고 게이트 상태의 마지막 결과도 `Pass`다([`pass_confirmed`]). 게이트·효과의 `Err`·패닉·취소·재지 못한 것은 `Pass`가 아니라 `catch`(실패로 닫기)로 간다.
//! - 거절된 경로가 없고(첫 동기화), 게이트가 도는 동안 바뀐 파일도 없다(통과 뒤 동기화). 둘 다 **읽은** 값이다. 읽지 못하면 `Err`라 `catch`로 간다.
//! - 판정 직전과 통과를 돌려주기 직전에 세션의 미룬 위반·세션 멈춤·실행 취소·턴 상한·실행의 위반을 다시 본다(#1780 조건 6). 하나라도 서 있으면 `Pass`가 아니다.
//! - 알아보지 못한 단계(`pause_failed`·완료 검사 실패·읽지 못한 칸)와 반복 상한(열여섯 번)은 닫는 쪽(알아보지 못한 판정으로 실패로 닫기)이다.
//! - 재시도(`Feedback`)는 실행을 연 채 둔다. 열린 쪽이 아니다: 에이전트가 고친 뒤 턴을 끝내면 이 단계를 처음부터 다시 돈다. 횟수는 `gate.attempts()`(게이트 스냅샷, R5)와 게이트 밖 횟수의 합으로 센다.
//!   **거울(`TerminalRunState.gate_attempts`)로 세지 않는다**: 갱신이 늦으면 상한을 늦게 본다.
//! 시간 상한·취소·세션 멈춤은 [`within`](super::turn_signals::within)이 센다: 시간 안에 끝나고 그동안 아무 신호도 서지 않았을 때만 값이 나온다.
//!
//! # 위반이 사라지지 않는 규칙 (e-3 독립 검토의 조건 1·2)
//! 위반으로 닫는 갈래는 `abandon_for_violation`(`close_for_violation`·`fail_pending`)이다. 위반이 아닌 이유로 닫은 뒤에는 모두 `carry_run_violation`을 부른다(닫힌 실행에 남은 위반이 사라지지 않는다).
//!
//! # Node와 다른 점
//! 1. 판정 직전과 통과 직전에 미룬 위반·세션 멈춤·취소·상한·실행 위반을 다시 본다(Node는 판정 사실의 `cancelled`·`violation`만 본다). 더 막는 쪽이다.
//! 2. 재시도하려는데 실행이 이미 닫혔으면 피드백을 보내지 않는다(Node는 보낸다). 닫는 쪽이다.
//! 3. `gateRepeat` 알림(`noteGateRepeat`, #1568)은 #1816이 옮겼다(`gate_repeat_note`): 돌려보낸 게이트 결과가 같은 실패로 연속 두 번이면 알림 한 번. 알림만이고 판정·돌려보내기·상한은 읽지도 바꾸지도 않는다. 턴 상한 갈래로 닫는 재시도는 알리지 않는다(알리지 않는 쪽).
//! 4. 컨테이너 일시정지(`duringAgentContainerPause`)·완료 검사(카드)는 옮기지 않았다([실험]): `pause_failed`는 늘 거짓, 완료 검사 칸은 "없음"으로 고정한다. 코어가 `PauseFailed`·`DoneTestsFailed`를 내면 알아보지 못한 판정으로 닫는다.
//! 5. 게이트 호출의 오류(`GateRunError`)가 `catch`로 가는 길이 구조를 갖는다: 중단 신호는 신호 종류로, 나머지는 글로 `catch`에 간다. Node는 던져진 값을 `catch`가 읽는다.
//! 6. 통과를 넘길 때 `tracker.tracked()`를 마지막 동기화 직후에 한 번 읽어 함께 넘긴다(R14: 이후 다른 동기화가 표를 바꿔도 저장이 견주는 것은 게이트 뒤 확인한 표다).
//! 7. 이 모듈이 부르는 `catch`의 남은 체크포인트(`landed`)는 늘 "없음"이다(저장 앞이다). 저장 중 오류의 `landed`와 `KeepLanded` 갈래는 `turn_save`가 같은 `catch`에 읽어 넘긴다(H6e-5b-2, ADR-335).
//! 8. `TerminalRunState.gate_attempts`(거울)는 갱신하지 않는다. 판정은 읽지 않으므로 거울이 낡아도 판정은 같다(남은 읽는 쪽은 e-5a의 카드 갈래로 늘 꺼져 있다).

use std::collections::BTreeMap;
use std::future::Future;
use std::sync::Arc;

use jangseung_guard::connection_judge::rejected_change_feedback;
use jangseung_guard::js::{is_js_whitespace, trim, truncate_utf16, trim_end, utf16_len};
use jangseung_guard::js_json::{self, object, JsObject, JsValue};
use jangseung_io::change_tracker::SyncOutcome;
use jangseung_io::change_size::{clean_draft_text, strip_escapes};
use jangseung_io::gate_host::{AbortKind, GateEffects, GateHost, GateHostOptions, GateOutcome, GateRunError, GateSignals};
use jangseung_io::gate_state::{GateSnapshot, Outcome};
use jangseung_session::terminal::turn_end::{decide_gate_outcome, GateFacts, GateKind, GatePath, GateStep};
use jangseung_session::terminal::turn_end_rest::{decide_gate_stage, decide_turn_end_error, ErrorClose, ErrorFacts, GateRead, GateStageFacts, GateStageStep, Landed, Probe, StageFinal, Unsettled};
use jangseung_session::terminal::{EndStatus, Retry};
use jangseung_session::outcome::FinishedStatus;
use jangseung_session::terminal_text::{attempts_exhausted_summary, cli_ended_reason, terminal_result};
use tokio::time::Instant;

use super::close_run::{abandon_terminal_run, settle_terminal_run, Abandon, Settled};
use super::gate_repeat_note::{gate_repeat_notice, step_gate_repeat, GATE_REPEAT_THRESHOLD};
use super::serve::EngineApp;
use super::terminal_core::BoxFut;
use super::terminal_gateway::StopOutcome;
use super::terminal_prompt::clip_text;
use super::terminal_run::ActiveRun;
use super::terminal_verification::{BootFailure, Verification, VerificationError, TERMINAL_MAX_VERIFY_ATTEMPTS};
use super::terminal_watch::WatchRegistry;
use super::turn_signals::retry_route;
use super::turn_front::{close_failed, close_for_violation, fail_pending, live_violation, reply, EngineFrontHost, FrontHost, GateEntry, CANCELLED_REASON};
use super::violation_run::carry_run_violation;

/// 게이트 단계 반복의 상한. 코어는 한 번 읽을 때마다 한 칸씩만 나아가므로(거절 → 게이트 → 바뀜 → 완료 검사) 닫는 쪽으로 정해 둔 넉넉한 값이다
const MAX_STAGE_STEPS: usize = 16;

/// 알아보지 못한 판정으로 닫는 사유(`finishTerminalTurn`의 `default`)
pub const UNKNOWN_VERDICT_REASON: &str = "[jangseung] 검증 결과의 판정을 알아보지 못해 통과시키지 않고 실패로 닫습니다";

/// 게이트가 이번 턴에 낸 결과가 재시도인데 피드백 글이 없을 때(게이트 밖 사유 등) 돌려주는 글
pub const GATE_FAILED_FEEDBACK: &str = "[jangseung 검증 게이트] 검증을 통과하지 못했습니다.";

/// `catch`가 오류로 닫는 사유의 앞머리
pub const VERIFY_FAILED_PREFIX: &str = "검증을 끝내지 못했습니다: ";

/// 세션이 멈춰 닫을 때의 글(`settleTerminalRun`의 `summary`)
pub const STOPPED_SUMMARY: &str = "세션을 멈췄습니다.";

/// 소진 요약에 붙이는 "마지막 실패" 꼬리의 한도(`session-gate-exhaust-reason.ts`)
const REASON_LINES: usize = 3;
const REASON_LINE_CHARS: usize = 100;
const REASON_CHARS: usize = 280;
const BASELINE_NOTE: &str = "변경 전 기준:";
const CHECK_CHARS: usize = 60;
const CHECKS_SHOWN: usize = 3;

// ───────────────────────── 효과 ─────────────────────────

/// 게이트 단계가 세션에서 읽고 만드는 것. 진짜는 [`EngineGateStageHost`], 시험은 가짜를 끼운다
pub trait GateStageHost: Send + Sync {
    /// 앞쪽과 같은 호스트(닫기·위반 접수·미룬 위반·세션 멈춤 신호)
    fn front(&self) -> &dyn FrontHost;
    /// `terminalVerification(session, run)`. 실행마다 한 번 만든다(`run.ensure_verification`)
    fn verification<'a>(&'a self, run: &'a Arc<ActiveRun>) -> BoxFut<'a, Result<Arc<Verification>, VerificationError>>;
    /// 게이트 호스트에 꽂을 효과. 만들지 못하면 `Err`(통과가 아니라 `catch`로 간다)
    fn gate_effects<'a>(&'a self, run: &'a Arc<ActiveRun>) -> BoxFut<'a, Result<Arc<dyn GateEffects>, String>>;
    /// 게이트 호스트 옵션. 신호 셋은 턴 상한이 쥔 것과 **같은 `Arc`**여야 한다(그래야 상한이 게이트 안의 일을 멈춘다).
    /// 만들지 못하면 `Err`(통과가 아니라 `catch`로 간다). 기본은 프로세스의 작업 폴더를 읽는 기본값이고, 진짜 호스트는 [`EngineApp::gate_host_options`]로 샌드박스 설정과 같은 값을 쓴다
    fn gate_options(&self, signals: GateSignals) -> Result<GateHostOptions, String> {
        Ok(GateHostOptions { signals, ..GateHostOptions::default() })
    }
    /// `maxTurnsFor(session.project) ?? 0`의 글
    fn max_turns_text(&self) -> String;
}

// ───────────────────────── 결과 ─────────────────────────

/// 통과를 e-5b-2가 이어 받는 것. **떨어뜨리면 `checking`이 내려간다**: 저장이 끝날 때까지 쥐고 있어야 한다
pub struct PassEntry {
    /// 앞쪽이 넘긴 것(`checking` 보호자·턴 상한·마지막 답)을 그대로 쥔다
    pub entry: GateEntry,
    pub verification: Arc<Verification>,
    /// 통과를 낸 `check()` 직후의 게이트 스냅샷(`attempts`·`report`·`checks`·`passed_stages`·`verified`·`last_outcome`). 트레일러·결과 글은 여기서만 만든다(R5)
    pub gate: GateSnapshot,
    /// 마지막 동기화(통과 뒤 바뀐 것 확인) 직후의 `tracker.tracked()`. 커밋될 내용과 견주는 근거는 이 표다(R14)
    pub tracked: BTreeMap<String, String>,
    /// 게이트 단계를 시작한 시각(`gateMs`)
    pub started: Instant,
    /// 게이트 밖 사유로 돌려보낸 횟수
    pub unsettled_attempts: u32,
    /// 턴 상한에 닿아 게이트만 통과한 실행이다(결과를 `incomplete: max_turns`로 표시한다)
    pub max_turns_reached: bool,
}

/// 게이트 단계의 결과
pub enum GateStageOutcome {
    /// 게이트를 지나 모든 확인이 끝났다. 저장은 부른 쪽(e-5b-2)이 한다. 이 조각은 실행을 닫지 않았다
    Pass(PassEntry),
    /// 이 단계에서 닫았다(닫을 것이 없었거나 이미 닫혀 있었으면 빈 답). `checking`은 내려갔다
    Closed(StopOutcome),
    /// 재시도: 에이전트에게 돌려줄 피드백이 실린 답. 실행은 열려 있다. `checking`은 내려갔다
    Feedback(StopOutcome),
}

impl std::fmt::Debug for GateStageOutcome {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            GateStageOutcome::Pass(pass) => f.debug_struct("Pass").field("attempts", &pass.gate.attempts).field("tracked", &pass.tracked.len()).finish(),
            GateStageOutcome::Closed(reply) => f.debug_tuple("Closed").field(reply).finish(),
            GateStageOutcome::Feedback(reply) => f.debug_tuple("Feedback").field(reply).finish(),
        }
    }
}

/// `catch`로 가는 것: 던져진 오류의 글과, 켜기 실패에서 난 오류면 그 표시
#[derive(Debug, Clone)]
pub(super) struct Thrown {
    pub(super) message: String,
    pub(super) boot: Option<BootFailure>,
}

impl Thrown {
    pub(super) fn plain(message: impl Into<String>) -> Self {
        Thrown { message: message.into(), boot: None }
    }

    fn aborted(kind: AbortKind) -> Self {
        let cause = match kind {
            AbortKind::SessionStop => "세션 중지",
            AbortKind::RunCancel => "실행 취소",
            AbortKind::TurnDeadline => "턴 끝 검증의 시간 상한",
        };
        Thrown::plain(format!("{cause}으로 검증이 중단되었습니다"))
    }

    pub(super) fn cancelled() -> Self {
        Thrown::plain("실행이 취소되어 검증이 중단되었습니다")
    }
}

impl From<VerificationError> for Thrown {
    fn from(error: VerificationError) -> Self {
        Thrown { message: error.message, boot: error.boot }
    }
}

fn gate_error_text(error: &GateRunError) -> Thrown {
    match error {
        GateRunError::Aborted(kind) => Thrown::aborted(*kind),
        GateRunError::Hook(message) | GateRunError::Input(message) => Thrown::plain(message.clone()),
    }
}

/// 안쪽 흐름의 끝. 바깥 [`turn_end_gate`]가 `Threw`를 `catch`로 보낸다
pub(super) enum Inner {
    Pass(PassData),
    Closed(StopOutcome),
    Feedback(StopOutcome),
    Threw(Thrown),
}

pub(super) struct PassData {
    verification: Arc<Verification>,
    gate: GateSnapshot,
    tracked: BTreeMap<String, String>,
    started: Instant,
    unsettled_attempts: u32,
    max_turns_reached: bool,
}

// ───────────────────────── 순수 판정 ─────────────────────────

/// 통과를 받아들이는 조건: 이번 `check()`가 `Pass`로 끝났고 게이트 상태의 마지막 결과도 `Pass`다. 둘 중 하나라도 아니면(상태가 비었거나 다른 결과면) 통과가 아니다(R5, 막는 쪽)
pub fn pass_confirmed(checked: &GateOutcome, last_outcome: Option<Outcome>) -> bool {
    matches!(checked, GateOutcome::Pass) && last_outcome == Some(Outcome::Pass)
}

fn read_of(outcome: &GateOutcome) -> GateRead {
    match outcome {
        GateOutcome::Pass => GateRead::Pass,
        GateOutcome::Retry { .. } => GateRead::Retry,
        GateOutcome::Exhausted { .. } => GateRead::Exhausted,
    }
}

fn kind_of(outcome: &GateOutcome) -> GateKind {
    match outcome {
        GateOutcome::Pass => GateKind::Pass,
        GateOutcome::Retry { .. } => GateKind::Retry,
        GateOutcome::Exhausted { .. } => GateKind::Exhausted,
    }
}

/// `maxTurnsFor(project) ?? 0`의 글. `spec.workflow.maxTurns`가 없거나 `null`이면 `0`이다
pub fn max_turns_text_of(project: &JsValue) -> String {
    let turns = project.prop("spec").and_then(|spec| spec.prop("workflow")).and_then(|workflow| workflow.prop("maxTurns"));
    match turns {
        None | Some(JsValue::Null) => "0".to_owned(),
        Some(value) => value.to_js_string(),
    }
}

fn js_text(value: Option<&JsValue>) -> String {
    value.map_or_else(|| "undefined".to_owned(), JsValue::to_js_string)
}

pub(super) fn truthy(value: Option<&JsValue>) -> bool {
    match value {
        None | Some(JsValue::Null) => false,
        Some(JsValue::Bool(flag)) => *flag,
        Some(JsValue::Num(number)) => *number != 0.0 && !number.is_nan(),
        Some(JsValue::Str(text)) => !text.is_empty(),
        Some(_) => true,
    }
}

fn collapse_whitespace(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut in_space = false;
    for ch in text.chars() {
        if is_js_whitespace(ch) {
            if !in_space {
                out.push(' ');
            }
            in_space = true;
        } else {
            out.push(ch);
            in_space = false;
        }
    }
    out
}

fn clean_line(text: &str) -> String {
    trim(&collapse_whitespace(&clean_draft_text(&strip_escapes(text)))).to_owned()
}

fn clip_line(text: &str, limit: usize) -> String {
    if utf16_len(text) > limit {
        format!("{}…", trim_end(&truncate_utf16(text, limit)))
    } else {
        text.to_owned()
    }
}

/// `describeChecks`: 화면·알림에 낼 검사 이름. 에이전트가 만든 글이 섞일 수 있어 제어 문자·이스케이프를 거르고 줄이며 셋까지만 적는다
fn describe_checks(checks: &[String]) -> String {
    let clean: Vec<String> = checks.iter().map(|check| clean_line(check)).filter(|check| !check.is_empty()).map(|check| clip_line(&check, CHECK_CHARS)).collect();
    let shown = clean.iter().take(CHECKS_SHOWN).cloned().collect::<Vec<_>>().join(", ");
    if clean.len() > CHECKS_SHOWN {
        format!("{shown} 외 {}개", clean.len() - CHECKS_SHOWN)
    } else {
        shown
    }
}

/// 시도 상한으로 실행을 닫을 때 요약에 덧붙일 "마지막으로 실패한 검사와 이유"(`exhaustReasonSuffix`). 표시만 더한다: 판정·되돌리기·시도 상한은 읽지도 바꾸지도 않는다.
/// 틀리는 방향은 "붙이지 않는 쪽"이다(플랫폼 실패이거나 실패한 검사가 없거나 이름을 만들 수 없으면 빈 글)
pub fn exhaust_reason_suffix(checks: &[JsValue], platform_failure: Option<&str>) -> String {
    if platform_failure.is_some_and(|text| !text.is_empty()) {
        return String::new();
    }
    let failed: Vec<&JsValue> = checks.iter().filter(|check| !truthy(check.prop("ok"))).collect();
    let Some(first) = failed.first() else { return String::new() };
    let names = describe_checks(&failed.iter().map(|check| format!("{}/{}", js_text(check.prop("stage")), js_text(check.prop("name")))).collect::<Vec<_>>());
    if names.is_empty() {
        return String::new();
    }
    let detail = match first.prop("detail") {
        None | Some(JsValue::Null) => String::new(),
        Some(value) => value.to_js_string(),
    };
    let lines: Vec<String> = detail.split('\n').map(clean_line).filter(|line| !line.is_empty() && !line.starts_with(BASELINE_NOTE)).take(REASON_LINES).map(|line| clip_line(&line, REASON_LINE_CHARS)).collect();
    let mut why = lines.join(" / ");
    if utf16_len(&why) > REASON_CHARS {
        why = format!("{}…", trim_end(&truncate_utf16(&why, REASON_CHARS)));
    }
    let tail = if why.is_empty() { String::new() } else { format!(" ({why})") };
    format!(" — 마지막 실패: {names}{tail}")
}

// ───────────────────────── 결과 글 ─────────────────────────

/// `terminalResult(run, verification, status, summary, outcome, started)`: 게이트의 결과를 실행 결과의 꼴로 옮긴다.
/// 입력은 실행의 사용량과 게이트 **스냅샷**이다(호출 사이에 게이트가 바뀌어도 한 번에 읽은 값이다)
pub fn terminal_result_of(run: &ActiveRun, verification: &Verification, gate: &GateSnapshot, status: &str, summary: &str, outcome: &str, started: Instant) -> Result<JsValue, String> {
    let used = run.terminal().terminal_usage.clone();
    let mut fields = vec![
        ("status", Some(JsValue::str(status))),
        ("summary", Some(JsValue::str(summary))),
        ("changedFiles", Some(JsValue::Arr(verification.workspace.changed_files().into_iter().map(JsValue::Str).collect()))),
        ("report", gate.report.clone()),
        ("checks", Some(JsValue::Arr(gate.checks.clone()))),
        ("gateOutcome", Some(JsValue::str(outcome))),
        ("passedStages", Some(JsValue::Arr(gate.passed_stages.iter().cloned().map(JsValue::Str).collect()))),
        ("verifyAttempts", Some(JsValue::Num(f64::from(gate.attempts)))),
        ("usage", Some(used.usage.to_js())),
        ("modelCalls", Some(JsValue::Num(f64::from(used.model_calls)))),
        ("gateMs", Some(JsValue::Num((started.elapsed().as_secs_f64() * 1000.0).round()))),
    ];
    // `run.terminalUsage`는 첫 모델 호출이 붙을 때 만들어지므로 호출이 없으면 `usageByModel`이 없다
    if used.model_calls > 0 {
        let mut by_model = JsObject::new();
        for (name, tokens) in &used.usage_by_model {
            by_model.set(name, tokens.to_js());
        }
        fields.push(("usageByModel", Some(JsValue::Obj(by_model))));
    }
    let answer = terminal_result(&js_json::to_native(&object(fields)))?;
    let mut result = js_json::parse_native(&answer)?;
    // 보고서가 없으면 키가 없어야 한다(Node 껍데기는 `report`가 null이면 undefined로 되돌리고, JSON은 undefined 속성을 쓰지 않는다). 세션 이벤트·`session.json`에 `report: null`이 새지 않게 한다
    if let JsValue::Obj(fields) = &mut result {
        if matches!(fields.get("report"), Some(JsValue::Null)) {
            fields.remove("report");
        }
    }
    Ok(result)
}

fn agent_failed(run_id: &str, result: JsValue) -> JsValue {
    object(vec![("type", Some(JsValue::str("agent"))), ("runId", Some(JsValue::str(run_id))), ("event", Some(object(vec![("type", Some(JsValue::str("failed"))), ("result", Some(result))])))])
}

// ───────────────────────── 닫는 길 ─────────────────────────

/// 상한이 지나 닫는다(`closeOnDeadline`): 실패로 닫고 되돌린다. 닫은 뒤 남은 위반은 다음 실행의 몫으로 넘긴다
pub(super) async fn close_on_deadline(front: &dyn FrontHost, run: &Arc<ActiveRun>, entry: &GateEntry) -> StopOutcome {
    close_failed(front, run, &entry.deadline.reason()).await
}

/// 취소된 실행을 통과로 닫지 않는다. 앞쪽의 `settle_done`과 같은 글이다
pub(super) async fn close_cancelled(front: &dyn FrontHost, run: &Arc<ActiveRun>) -> StopOutcome {
    let summary = abandon_terminal_run(front.close(), run, &Abandon { status: EndStatus::Cancelled, reason: Some(CANCELLED_REASON), platform_failure: None, outcome_known: false }).await;
    carry_run_violation(front.violation(), run).await;
    reply(&summary)
}

/// 알아보지 못한 판정이라 통과시키지 않고 실패로 닫는다
pub(super) async fn close_unknown_verdict(front: &dyn FrontHost, run: &Arc<ActiveRun>) -> StopOutcome {
    close_failed(front, run, UNKNOWN_VERDICT_REASON).await
}

/// `noteGateRepeat`(#1568, #1816): 돌려보낸 게이트 결과가 앞의 것과 같은 실패인지 세고, 문턱에 처음 닿으면 세션 알림을 낸다. **알리기만 한다** — 돌려보내는 글·시도 상한은 건드리지 않는다.
/// 알림이 실패해도(이벤트를 쌓지 못함) 돌려보내기는 막히지 않는다(알림이 없는 쪽이 돌려보내기가 막히는 쪽보다 낫다)
fn note_gate_repeat(front: &dyn FrontHost, run: &Arc<ActiveRun>, feedback: &str) {
    let notify = {
        let mut state = run.terminal();
        let (next, notify) = step_gate_repeat(state.gate_repeat.take(), feedback, GATE_REPEAT_THRESHOLD);
        state.gate_repeat = next;
        notify
    };
    if let Some(notify) = notify {
        front.close().notice(&gate_repeat_notice(&notify));
    }
}

/// `retryOrClose`: 검사가 재시도로 끝났다. 피드백을 돌려주고 실행을 연 채 둔다. 다만 검사가 도는 동안 CLI가 끝났다면(미뤄 둔 표시) 피드백을 받을 CLI가 없으므로 실패로 닫고 되돌린다(ADR-210).
/// 실행이 이미 닫혔으면 피드백을 보내지 않는다(Node와 다른 점 2)
pub(super) async fn retry_or_close(front: &dyn FrontHost, run: &Arc<ActiveRun>, feedback: String) -> Inner {
    run.terminal().last_feedback = Some(feedback.clone());
    let state = front.close().run_host().state();
    if state.terminal_run_closed(run.ticket) {
        carry_run_violation(front.violation(), run).await;
        return Inner::Closed(StopOutcome::default());
    }
    if retry_route(state, run) == Retry::Feedback {
        return Inner::Feedback(StopOutcome { feedback: Some(feedback), message: None });
    }
    let reason = cli_ended_reason(&clip_text(&feedback, 4000));
    Inner::Closed(close_failed(front, run, &reason).await)
}

/// 소진: 요약을 만들고 `failed` 이벤트를 낸 뒤 실패로 닫고 되돌린다. 플랫폼 실패가 적힌 게이트면 그 글도 넘긴다
#[allow(clippy::too_many_arguments)]
pub(super) async fn exhaust(
    host: &dyn GateStageHost,
    run: &Arc<ActiveRun>,
    verification: &Arc<Verification>,
    outcome: &GateOutcome,
    unsettled_summary: Option<String>,
    max_turns: bool,
    attempts: bool,
    started: Instant,
) -> StopOutcome {
    let front = host.front();
    let gate = &verification.gate;
    // 닫는 글·결과·플랫폼 실패는 한 스냅샷에서 읽는다
    let snapshot = gate.snapshot();
    // 게이트가 이번 턴에 직접 상한으로 닫은 결과일 때만 마지막 실패 검사와 이유를 덧붙인다. 앞 시도·게이트 밖 사유의 결과를 싣지 않는다
    let last_failure = if matches!(outcome, GateOutcome::Exhausted { .. }) && snapshot.last_outcome == Some(Outcome::Exhausted) { exhaust_reason_suffix(&snapshot.checks, snapshot.platform_failure.as_deref()) } else { String::new() };
    let retry_feedback = match outcome {
        GateOutcome::Retry { feedback } => feedback.as_str(),
        _ => "",
    };
    let summary = if max_turns {
        format!("최대 턴 수({})를 넘었습니다", host.max_turns_text())
    } else if attempts {
        let base = unsettled_summary.unwrap_or_else(|| attempts_exhausted_summary(f64::from(snapshot.attempts), f64::from(run.terminal().unsettled_attempts), &clip_text(retry_feedback, 800), f64::from(TERMINAL_MAX_VERIFY_ATTEMPTS)));
        format!("{base}{last_failure}")
    } else if let GateOutcome::Exhausted { summary } = outcome {
        format!("{summary}{last_failure}")
    } else {
        unsettled_summary.unwrap_or_else(|| "검증을 통과하지 못했습니다".to_owned())
    };
    match terminal_result_of(run, verification, &snapshot, "failed", &summary, "exhausted", started) {
        Ok(result) => front.close().run_host().emit(&agent_failed(&run.id, result)),
        Err(error) => eprintln!("[b-studio] 실패 결과를 만들지 못했습니다: {error}"),
    }
    let closed = abandon_terminal_run(front.close(), run, &Abandon { status: EndStatus::Failed, reason: Some(&summary), platform_failure: snapshot.platform_failure.as_deref(), outcome_known: false }).await;
    carry_run_violation(front.violation(), run).await;
    reply(&closed)
}

// ───────────────────────── 게이트 단계 ─────────────────────────

/// 턴 상한 안에서 기다린다. `Ok(None)`은 상한이 지났다는 것이고, 세션 멈춤·실행 취소는 `catch`로 간다
async fn timed<T, F: Future<Output = T>>(entry: &GateEntry, work: F) -> Result<Option<T>, Thrown> {
    match entry.deadline.within(work).await {
        Ok(value) => Ok(Some(value)),
        Err(AbortKind::TurnDeadline) => Ok(None),
        Err(kind) => Err(Thrown::aborted(kind)),
    }
}

/// 통과를 돌려주기 직전의 재확인(#1780 조건 6): 세션의 미룬 위반 → 세션 멈춤 → 실행 취소 → 턴 상한 → 실행의 위반. 하나라도 서 있으면 통과가 아니다.
/// 확인과 반환 사이에 기다림이 없다. 이후(저장 앞)의 같은 확인은 e-5b-2의 몫이다
pub(super) async fn recheck_before_pass(front: &dyn FrontHost, run: &Arc<ActiveRun>, entry: &GateEntry) -> Option<Inner> {
    if front.pending_violation_set() {
        return Some(Inner::Closed(fail_pending(front, run).await));
    }
    if front.session_stop().is_cancelled() {
        return Some(Inner::Threw(Thrown::cancelled()));
    }
    if run.cancel.is_cancelled() {
        return Some(Inner::Closed(close_cancelled(front, run).await));
    }
    if run.deadline.is_cancelled() || entry.deadline.signals().turn_deadline.is_cancelled() {
        return Some(Inner::Closed(close_on_deadline(front, run, entry).await));
    }
    if run.terminal().violation.is_some() {
        return Some(Inner::Closed(close_for_violation(front, run, &live_violation(run), false).await));
    }
    // 다른 길로 이미 닫힌 실행은 저장으로 넘기지 않는다(#1799 독립 검토). 닫은 쪽이 가져가지 않은 위반은 다음 실행으로 넘긴다
    if front.close().run_host().state().terminal_run_closed(run.ticket) {
        carry_run_violation(front.violation(), run).await;
        return Some(Inner::Closed(StopOutcome::default()));
    }
    None
}

async fn gate_inner(host: &dyn GateStageHost, run: &Arc<ActiveRun>, entry: &GateEntry) -> Inner {
    let front = host.front();

    // 검증 준비: 샌드박스 켜기·변경 전 기준 잡기가 모두 턴 상한 안에 끝나야 한다
    let verification = match timed(entry, host.verification(run)).await {
        Err(thrown) => return Inner::Threw(thrown),
        Ok(None) => return Inner::Closed(close_on_deadline(front, run, entry).await),
        Ok(Some(Err(error))) => return Inner::Threw(error.into()),
        Ok(Some(Ok(verification))) => verification,
    };
    // `state.gate = gate`: 게이트까지 갔다(R6). 변경 전 기준을 만들었다는 것과 다르다
    run.terminal().gate_reached = true;
    let started = Instant::now();
    let (tracker, gate) = (verification.tracker.clone(), verification.gate.clone());

    // 게이트 단계: 코어가 읽으라는 칸을 읽고 같은 판정을 다시 부른다
    let mut deadline_exceeded = false;
    let (mut rejected, mut gate_read, mut moved, mut done_tests) = (Probe::Unread, GateRead::Unread, Probe::Unread, Probe::Unread);
    let mut checked: Option<GateOutcome> = None;
    let (mut rejected_paths, mut moved_paths): (Vec<String>, Vec<String>) = (Vec::new(), Vec::new());
    let mut tracked: Option<BTreeMap<String, String>> = None;
    let mut gate_host: Option<GateHost> = None;
    let mut steps = 0;
    let ended = loop {
        steps += 1;
        if steps > MAX_STAGE_STEPS {
            return Inner::Closed(close_unknown_verdict(front, run).await);
        }
        let facts = GateStageFacts { deadline_exceeded, pause_failed: false, rejected, gate: gate_read, moved, done_tests };
        match decide_gate_stage(&facts) {
            GateStageStep::NeedRejected => {
                // 게이트가 다룰 수 없는 경로(비밀 파일·생성물·링크)가 바뀌었는가. 건너뛰면 검증하지 않은 파일이 체크포인트에 들어간다
                match timed(entry, tracker.sync()).await {
                    Err(thrown) => return Inner::Threw(thrown),
                    Ok(None) => deadline_exceeded = true,
                    Ok(Some(Err(error))) => return Inner::Threw(Thrown::plain(error)),
                    Ok(Some(Ok(SyncOutcome { rejected: paths, .. }))) => {
                        rejected = if paths.is_empty() { Probe::Clear } else { Probe::Found };
                        rejected_paths = paths;
                    }
                }
            }
            GateStageStep::NeedGate => {
                if gate_host.is_none() {
                    match timed(entry, host.gate_effects(run)).await {
                        Err(thrown) => return Inner::Threw(thrown),
                        Ok(None) => {
                            deadline_exceeded = true;
                            continue;
                        }
                        Ok(Some(Err(error))) => return Inner::Threw(Thrown::plain(error)),
                        Ok(Some(Ok(effects))) => match host.gate_options(entry.deadline.signals().clone()) {
                            Ok(options) => gate_host = Some(GateHost::new(gate.clone(), effects, options)),
                            Err(error) => return Inner::Threw(Thrown::plain(error)),
                        },
                    }
                }
                let Some(gate_host) = gate_host.as_ref() else { return Inner::Closed(close_unknown_verdict(front, run).await) };
                match timed(entry, gate_host.check()).await {
                    Err(thrown) => return Inner::Threw(thrown),
                    Ok(None) => deadline_exceeded = true,
                    Ok(Some(Err(GateRunError::Aborted(AbortKind::TurnDeadline)))) => deadline_exceeded = true,
                    Ok(Some(Err(error))) => return Inner::Threw(gate_error_text(&error)),
                    Ok(Some(Ok(outcome))) => {
                        gate_read = read_of(&outcome);
                        checked = Some(outcome);
                    }
                }
            }
            GateStageStep::NeedMoved => {
                // 게이트는 수 초에서 수 분을 돈다. 그동안 파일이 바뀌었으면 게이트가 본 것과 지금이 다르다
                match timed(entry, tracker.sync()).await {
                    Err(thrown) => return Inner::Threw(thrown),
                    Ok(None) => deadline_exceeded = true,
                    Ok(Some(Err(error))) => return Inner::Threw(Thrown::plain(error)),
                    Ok(Some(Ok(SyncOutcome { changed, rejected: now_rejected }))) => {
                        moved_paths = changed.into_iter().chain(now_rejected).collect();
                        moved = if moved_paths.is_empty() { Probe::Clear } else { Probe::Found };
                        // 마지막 동기화 직후의 표를 한 번 읽어 둔다(R14)
                        tracked = Some(tracker.tracked());
                    }
                }
            }
            // 완료 검사는 카드(작업 분해 레인)의 것이라 옮기지 않았다([실험]): 열기가 `scope_bound`를 거절하므로 없다. 사실을 "없음"으로 고정한다
            GateStageStep::NeedDoneTests => done_tests = Probe::Clear,
            GateStageStep::Final(done) => break done,
        }
    };

    // 읽은 결과 → 게이트 결과(`outcome`)와 게이트 밖 사유의 글(`unsettled_summary`)
    let (outcome, unsettled_summary): (GateOutcome, Option<String>) = match ended {
        StageFinal::Deadline => return Inner::Closed(close_on_deadline(front, run, entry).await),
        StageFinal::Pass | StageFinal::Gate(_) => {
            // 통과는 모든 확인이 끝난 뒤의 한 칸뿐이다. 게이트가 돌려보냈거나 소진했으면 그 결과 그대로다
            if matches!(ended, StageFinal::Gate(GateRead::Unknown | GateRead::Unread | GateRead::Pass)) {
                return Inner::Closed(close_unknown_verdict(front, run).await);
            }
            let Some(outcome) = checked.take() else { return Inner::Closed(close_unknown_verdict(front, run).await) };
            if read_of(&outcome) != gate_read || (matches!(ended, StageFinal::Pass) && !pass_confirmed(&outcome, gate.last_outcome())) {
                return Inner::Closed(close_unknown_verdict(front, run).await);
            }
            (outcome, None)
        }
        StageFinal::Unsettled(Unsettled::Rejected) => {
            let shown = rejected_paths.iter().take(5).cloned().collect::<Vec<_>>().join(", ");
            unsettled(run, format!("게이트가 검증할 수 없는 경로가 남아 통과시키지 않았습니다: {shown}"), rejected_change_feedback(&rejected_paths))
        }
        StageFinal::Unsettled(Unsettled::Moved) => moved_unsettled(run, &moved_paths),
        // 컨테이너 일시정지·완료 검사는 옮기지 않았다: 코어가 이 칸을 내면 알아보지 못한 판정이다(닫는 쪽)
        StageFinal::Unsettled(Unsettled::PauseFailed | Unsettled::DoneTestsFailed) => return Inner::Closed(close_unknown_verdict(front, run).await),
    };

    // 판정 직전: 세션에 미뤄 둔 위반이 있으면 결과가 무엇이든 위반으로 닫는다(#1780 조건 6)
    if front.pending_violation_set() {
        return Inner::Closed(fail_pending(front, run).await);
    }
    // 게이트 뒤 판정: 취소 → 턴 상한 → 통과면 위반 → 재시도·소진. 사실은 한꺼번에 읽는다. 시도 횟수는 게이트 스냅샷에서 직접 읽는다(R5)
    let facts = {
        let state = run.terminal();
        GateFacts {
            path: GatePath::Gate,
            outcome: kind_of(&outcome),
            cancelled: run.cancel.is_cancelled() || front.session_stop().is_cancelled(),
            max_turns_limit: state.limit_reason == Some("max_turns"),
            violation: state.violation.is_some(),
            unsettled_attempts: state.unsettled_attempts,
            gate_attempts: gate.attempts(),
            max_attempts: TERMINAL_MAX_VERIFY_ATTEMPTS,
        }
    };
    match decide_gate_outcome(&facts) {
        GateStep::ThrowCancel => Inner::Threw(Thrown::cancelled()),
        // 게이트가 도는 동안 위반이 왔으면 통과시키지 않는다
        GateStep::FailViolation => Inner::Closed(close_for_violation(front, run, &live_violation(run), false).await),
        GateStep::Retry => {
            // 판정 사실의 취소는 실행 취소·세션 멈춤만 본다. 그 뒤에 턴 상한이 섰으면 피드백으로 실행을 연 채 두지 않고 상한으로 닫는다(#1799 독립 검토)
            if run.deadline.is_cancelled() || entry.deadline.signals().turn_deadline.is_cancelled() {
                return Inner::Closed(close_on_deadline(front, run, entry).await);
            }
            let feedback = match &outcome {
                GateOutcome::Retry { feedback } => {
                    note_gate_repeat(front, run, feedback);
                    feedback.clone()
                }
                _ => GATE_FAILED_FEEDBACK.to_owned(),
            };
            retry_or_close(front, run, feedback).await
        }
        GateStep::Exhaust { max_turns, attempts } => Inner::Closed(exhaust(host, run, &verification, &outcome, unsettled_summary, max_turns, attempts, started).await),
        GateStep::Pass => {
            if let Some(blocked) = recheck_before_pass(front, run, entry).await {
                return blocked;
            }
            let Some(tracked) = tracked else { return Inner::Closed(close_unknown_verdict(front, run).await) };
            let (unsettled_attempts, max_turns_reached) = {
                let state = run.terminal();
                (state.unsettled_attempts, state.limit_reason == Some("max_turns"))
            };
            Inner::Pass(PassData { verification: verification.clone(), gate: gate.snapshot(), tracked, started, unsettled_attempts, max_turns_reached })
        }
        // 알아보지 못한 결과다. 열린 채 두지 않고 실패로 닫는다
        GateStep::Unknown => Inner::Closed(close_unknown_verdict(front, run).await),
    }
}

/// `moved(files)`: 검증하는 동안(또는 통과시킨 뒤 커밋하기 전에) 파일이 바뀌어 통과시키지 않았다. 게이트 밖 사유 한 번을 센다. 게이트 단계와 저장 뒤 `Moved`가 같은 글을 쓴다
pub(super) fn moved_unsettled(run: &ActiveRun, paths: &[String]) -> (GateOutcome, Option<String>) {
    let shown = paths.iter().take(5).cloned().collect::<Vec<_>>().join(", ");
    let mut lines = vec!["[jangseung 검증 게이트] 검증하는 동안 바뀐 파일이 있어 통과로 인정하지 않았습니다.".to_owned()];
    lines.extend(paths.iter().take(20).map(|file| format!("- {file}")));
    lines.push("뒤에서 파일을 바꾸는 명령이 돌고 있으면 끝낸 뒤 턴을 끝내세요.".to_owned());
    unsettled(run, format!("검증하는 동안 파일이 계속 바뀌어 통과시키지 않았습니다: {shown}"), lines.join("\n"))
}

/// 게이트 밖 사유로 통과시키지 않았다. 센 뒤 돌려준다(상한에 닿았는지는 게이트 쪽 횟수와 합쳐 코어가 정한다). 상한에 닿았을 때 쓸 글을 결과에 붙여 둔다
fn unsettled(run: &ActiveRun, summary: String, feedback: String) -> (GateOutcome, Option<String>) {
    run.terminal().unsettled_attempts += 1;
    (GateOutcome::Retry { feedback }, Some(summary))
}

/// 패닉을 값으로 바꾸는 Future 감싸개(`gate_host`의 것과 같은 모양)
pub(super) struct CatchPanic<F>(pub(super) std::pin::Pin<Box<F>>);

impl<F: Future> Future for CatchPanic<F> {
    type Output = Result<F::Output, String>;

    fn poll(mut self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>) -> std::task::Poll<Self::Output> {
        match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| self.0.as_mut().poll(cx))) {
            Ok(std::task::Poll::Ready(value)) => std::task::Poll::Ready(Ok(value)),
            Ok(std::task::Poll::Pending) => std::task::Poll::Pending,
            Err(payload) => std::task::Poll::Ready(Err(payload.downcast_ref::<&str>().map(|text| (*text).to_owned()).or_else(|| payload.downcast_ref::<String>().cloned()).unwrap_or_else(|| "알 수 없는 패닉".to_owned()))),
        }
    }
}

/// 터미널 턴 끝의 게이트 단계. 앞쪽이 넘긴 [`GateEntry`]를 받아 끝까지 쥔다: `Closed`·`Feedback`이면 돌려주기 전에 떨어져 `checking`이 내려가고, `Pass`는 [`PassEntry`]에 담아 넘긴다.
/// `run.serial`을 쥔 채 부른다. 던지지 않는다: 오류·중단은 안에서 `catch`(실패 또는 취소로 닫기)로 보낸다
pub async fn turn_end_gate(host: &dyn GateStageHost, run: &Arc<ActiveRun>, entry: GateEntry) -> GateStageOutcome {
    // 안에서 패닉하면 실행이 닫히지도 통과하지도 않은 채 남는다: 잡아서 `catch`(실패로 닫기)로 보낸다(#1799 독립 검토)
    let inner = match CatchPanic(Box::pin(gate_inner(host, run, &entry))).await {
        Ok(inner) => inner,
        Err(message) => Inner::Threw(Thrown::plain(format!("검증 중 비정상 종료: {message}"))),
    };
    match inner {
        Inner::Pass(data) => GateStageOutcome::Pass(PassEntry {
            entry,
            verification: data.verification,
            gate: data.gate,
            tracked: data.tracked,
            started: data.started,
            unsettled_attempts: data.unsettled_attempts,
            max_turns_reached: data.max_turns_reached,
        }),
        Inner::Closed(answer) => GateStageOutcome::Closed(answer),
        Inner::Feedback(answer) => GateStageOutcome::Feedback(answer),
        Inner::Threw(thrown) => GateStageOutcome::Closed(catch(host, run, &entry, thrown, &Landing::none()).await),
    }
}

/// 앞쪽이 `Threw`로 돌려준 오류(2단계의 바뀐 파일 읽기 실패)를 잡는다. 실패로 닫고 `entry`를 떨어뜨려 `checking`을 내린다(#1780 조건 7)
pub async fn turn_end_threw(host: &dyn GateStageHost, run: &Arc<ActiveRun>, entry: GateEntry, error: &str) -> StopOutcome {
    catch(host, run, &entry, Thrown::plain(error), &Landing::none()).await
}

/// 저장이 남긴 체크포인트를 알아본 결과(`landedCheckpoint`). 게이트 단계의 오류는 저장 앞이라 늘 "없음"이고, 저장 중 오류는 [`super::turn_save`]가 읽어 채운다
pub(super) struct Landing {
    pub(super) state: Landed,
    /// `state`가 `Yes`일 때 그 체크포인트의 짧은 sha(`checkpoint.shortSha`)
    pub(super) short_sha: Option<String>,
}

impl Landing {
    pub(super) fn none() -> Self {
        Landing { state: Landed::No, short_sha: None }
    }
}

/// `catch`(멈춤 → 남은 체크포인트 → 취소 → 시간 상한 → 플랫폼 실패 → 오류). 분류는 코어(`decide_turn_end_error`)가 한다. 사실은 이 순간의 신호로 읽는다.
/// 남은 체크포인트(`landed`)는 부르는 쪽이 읽어 넘긴다: 게이트 단계는 늘 "없음", 저장 단계는 `on_committed`로 받은 sha로 읽은 결과다(R9)
pub(super) async fn catch(host: &dyn GateStageHost, run: &Arc<ActiveRun>, entry: &GateEntry, thrown: Thrown, landing: &Landing) -> StopOutcome {
    let front = host.front();
    let stopped = front.session_stop().is_cancelled();
    let close = decide_turn_end_error(&ErrorFacts {
        stopped,
        landed: landing.state,
        run_cancelled: run.cancel.is_cancelled(),
        deadline_exceeded: run.deadline.is_cancelled() || entry.deadline.signals().turn_deadline.is_cancelled(),
        // 플랫폼 실패는 이번 오류가 이번 실행에서 샌드박스를 켜지 못해 난 오류일 때만 인정한다
        boot_platform_failure: thrown.boot.as_ref().is_some_and(|boot| boot.platform),
    });
    match close {
        ErrorClose::Stopped => {
            settle_terminal_run(front.close(), run, &Settled { status: FinishedStatus::Cancelled, summary: STOPPED_SUMMARY, incomplete: None, unguarded_writes: false }).await;
            carry_run_violation(front.violation(), run).await;
            StopOutcome::default()
        }
        ErrorClose::Cancelled => {
            let summary = abandon_terminal_run(front.close(), run, &Abandon { status: EndStatus::Cancelled, reason: None, platform_failure: None, outcome_known: false }).await;
            carry_run_violation(front.violation(), run).await;
            reply(&summary)
        }
        ErrorClose::Deadline => close_on_deadline(front, run, entry).await,
        ErrorClose::Platform => {
            eprintln!("[b-studio] 터미널 실행의 검증 실패: {}", thrown.message);
            let reason = format!("{VERIFY_FAILED_PREFIX}{}", thrown.message);
            let platform = format!("샌드박스를 켜지 못했습니다: {}", thrown.boot.as_ref().map_or(thrown.message.as_str(), |boot| boot.reason.as_str()));
            let summary = abandon_terminal_run(front.close(), run, &Abandon { status: EndStatus::Error, reason: Some(&reason), platform_failure: Some(&platform), outcome_known: false }).await;
            carry_run_violation(front.violation(), run).await;
            reply(&summary)
        }
        ErrorClose::KeepLanded => {
            // 체크포인트를 남긴 뒤(또는 남기는 도중 커밋이 끝난 뒤)에 던졌으면 그 체크포인트는 이미 검증을 지난 내용이다. 낡은 기준으로 되돌리지 않고 알리고 실행만 닫는다(S14)
            eprintln!("[b-studio] 체크포인트를 남긴 뒤 단계가 실패했습니다: {}", thrown.message);
            let short = landing.short_sha.as_deref().unwrap_or("(알 수 없음)");
            let summary = format!("검증을 통과해 체크포인트 {short}를 남겼지만 그 뒤 단계에서 오류가 나 실행을 실패로 닫습니다. 체크포인트와 작업 복사본은 되돌리지 않았습니다: {}", thrown.message);
            front.close().notice(&format!("[jangseung] {summary}"));
            settle_terminal_run(front.close(), run, &Settled { status: FinishedStatus::Failed, summary: &summary, incomplete: None, unguarded_writes: false }).await;
            carry_run_violation(front.violation(), run).await;
            reply(&summary)
        }
        ErrorClose::Failure { landed_unknown } => {
            eprintln!("[b-studio] 터미널 실행의 검증 실패: {}", thrown.message);
            // 체크포인트가 남았는지 Git에서 읽지 못했으면 그 사실을 사유에 적는다(남았다고 보지 않고 지금까지처럼 닫는다)
            let note = if landed_unknown { " (저장이 남긴 체크포인트가 있는지 Git에서 읽지 못해 확인하지 못했습니다)" } else { "" };
            let reason = format!("{VERIFY_FAILED_PREFIX}{}{note}", thrown.message);
            let summary = abandon_terminal_run(front.close(), run, &Abandon { status: EndStatus::Error, reason: Some(&reason), platform_failure: None, outcome_known: false }).await;
            carry_run_violation(front.violation(), run).await;
            reply(&summary)
        }
    }
}

// ───────────────────────── 엔진 연결 ─────────────────────────

/// 진짜 세션의 게이트 단계 효과. 앞쪽 호스트에 변경 전 기준 만들기와 게이트 효과 만들기를 더한다
pub struct EngineGateStageHost {
    front: EngineFrontHost,
    app: Arc<EngineApp>,
    id: String,
}

impl GateStageHost for EngineGateStageHost {
    fn front(&self) -> &dyn FrontHost {
        &self.front
    }

    fn verification<'a>(&'a self, run: &'a Arc<ActiveRun>) -> BoxFut<'a, Result<Arc<Verification>, VerificationError>> {
        Box::pin(async move { self.app.terminal_verification(&self.id, run).await })
    }

    fn gate_effects<'a>(&'a self, run: &'a Arc<ActiveRun>) -> BoxFut<'a, Result<Arc<dyn GateEffects>, String>> {
        Box::pin(async move { self.app.terminal_gate_effects(&self.id, run).await.map(|effects| Arc::new(effects) as Arc<dyn GateEffects>) })
    }

    fn gate_options(&self, signals: GateSignals) -> Result<GateHostOptions, String> {
        self.app.gate_host_options(signals)
    }

    fn max_turns_text(&self) -> String {
        max_turns_text_of(&self.front.boot().project())
    }
}

impl EngineApp {
    /// 세션 하나의 턴 끝 게이트 단계 호스트. 이 엔진이 만든 세션이 아니거나 만드는 중이면 없다(`Err`). 어디에도 잇지 않았다.
    /// `watches`는 앞쪽 호스트와 같다(`None`이면 감시를 읽을 수 없는 것이라 앞쪽이 실행을 실패로 닫는다)
    pub async fn terminal_gate_stage_host(self: &Arc<Self>, id: &str, watches: Option<Arc<WatchRegistry>>) -> Result<EngineGateStageHost, String> {
        let front = self.terminal_front_host(id, watches).await?;
        Ok(EngineGateStageHost { front, app: self.clone(), id: id.to_owned() })
    }
}
