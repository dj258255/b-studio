//! 터미널 텔레메트리(`/v1/logs`) 처리기의 판정과 귀속(H7a, ADR-290, #1629). `apps/studio/lib/server/sessions.ts`의 `terminalTelemetry`·`attributeRunUsage`·`checkTerminalLimits`와
//! 그 아래의 사람 몫 원장(`chargeTerminalOwnerUsage`·`flushOwnerUnsaved`·`RunLedger`)을 옮겼다.
//! 판정은 새로 짜지 않았다: 본문 해석(`parse_model_calls` = `modelCallsFromOtlp`)·요청 하나의 처리(`decide_usage`)·턴 상한 전이(`decide_limit` = `decideTurnLimit`)·
//! 토큰 한도(`limits::judge` = `judgeLimits`)·중단 글(`limit_abort_message`)·CLI에 Esc(`TerminalCore::interrupt`)는 이미 있는 것을 부른다. 이 모듈이 하는 일은 **사실을 읽고 효과를 묶는 것**이다.
//!
//! **어디에도 잇지 않았다**: 처리기(`TerminalHooks::telemetry`)는 만들었지만 열기(`terminal_route`의 501)는 그대로다. 시험만 이 처리기를 부른다.
//!
//! # 막는 쪽/여는 쪽
//! 이 모듈의 판정은 한도의 **입력**이다. **덜 세는 쪽이 여는 쪽이다.** 그래서
//! - 읽지 못한 레코드(`defects`)가 있으면 열린 실행의 `usage_incomplete`를 세운다(0으로 접지 않는다). 쓰기 직전 판정이 토큰 한도가 있을 때 그 실행의 쓰기를 막는다.
//! - 요청 번호가 없으면 중복을 가릴 수 없어 그대로 센다. 번호가 있고 이미 셌으면 한 번만 센다.
//! - 토큰을 일부 못 읽은 호출은 읽은 것만 더하고(내려잡은 값) 열린 실행을 `usage_incomplete`로 표시한다.
//! - 사람 몫을 파일에 쓰지 못한 양은 이 실행의 원장 누적이 센다(저장을 마친 몫에서만 빼므로 한도에 센다, ADR-209). 다음 텔레메트리가 다시 쓴다(ADR-213, U1).
//! - 한도를 판정하지 못하면(설정 오류·사용량 파일 읽기 실패·세션 한도 값이 글) `usage_unreadable`로 **멈춘다**.
//! - 사용량 끊김 표시는 **요청이 하나라도 왔을 때만** 푼다(읽지 못한 본문·빈 본문은 풀지 않는다). `telemetry_seen`은 요청이 실제로 붙은 **열린 실행**에만 세운다(ADR-216, U2).
//!
//! # 같은 세션의 텔레메트리는 한 줄로 돈다
//! Node는 한 스레드이고 사람 몫 저장이 이 스레드에서 끝나 "판정과 효과 사이"에 끼는 것이 없다. 이 엔진은 같은 세션의 텔레메트리가 진짜 동시에 온다.
//! 사람 몫 쓰기는 기다리는 일(잠금·디스크)이라, 한 묶음 전체(해석 뒤의 모든 단계)를 세션마다 하나인 `tokio::sync::Mutex`(`TelemetryMemory::turn`) 아래서 돈다.
//! 그러면 같은 번호의 중복 가리기·원장·못 쓴 몫 다시 쓰기가 서로 끼지 않고, 한도 판정은 **더한 뒤의** 합계로 한다(더하기 → 사람 몫 → 판정이 한 줄이다).
//! 세션 합계 더하기 자체는 세션 표 잠금 아래의 읽고-쓰기 한 번이다. 훅 쪽의 다른 처리(쓰기 직전)는 이 잠금을 쓰지 않고 값을 한 번에 읽는다.
//! 한도로 멈출 때의 순서는 "`limit_reason`·`limit_kind`를 먼저 쓰고 → 점유 단계를 취소 중으로 → 취소 신호 → CLI에 Esc"다. 쓰기 직전이 신호를 보면 사유도 이미 서 있다.
//!
//! # Node와 다르게 한 점
//! 1. **실행을 닫지 않는다.** 취소 신호를 올릴 뿐이다. 신호를 듣고 닫는 쪽(H6)이 아직 없다(Node도 신호를 듣는 쪽이 닫는다).
//! 2. **막 닫힌 실행(`session.terminalRun`)**은 닫는 쪽(H6)이 `TelemetryMemory::note_closed_run`으로 적는다. 적힌 것이 없으면 "닫힌 실행 창에 드는 요청"은 없다: 세션 합계에는 더하고 실행에는 붙이지 않는다(덜 붙이는 것이지 덜 세는 것이 아니다).
//! 3. **한 묶음 안에서 오류가 나도 나머지 요청을 센다**(Node는 던져서 나머지를 버린다). 오류는 모아 마지막에 `Err`로 돌려준다(훅 서버가 5xx로 답한다). 사용량 설정이 틀려 사람 몫을 못 쓰는 경우도 세션 합계와 한도 판정은 한다(판정이 `usage_unreadable`로 멈춘다).
//! 4. `startedAt`(ISO) 대신 실행이 열린 시각(`opened_ms`)을 창의 시작으로 쓴다(몇 ms 앞선다. 더 일찍 시작하는 창이라 더 붙이는 쪽).
//! 5. 턴 상한 값이 숫자가 아니면 0으로 읽는다(Node는 비교가 거짓이라 상한이 없는 것과 같다). 프로젝트 파일 검사가 숫자만 받으므로 닿지 않는 자리이고, 닿으면 막는 쪽으로 기운다.
//! 6. 한도를 읽는 값은 이 엔진의 실행 상태이므로 `limit_kind`가 없는 `budget`(상태만 있고 종류가 없다)은 쓰기 직전이 글 없이 "판정하지 못해 막았습니다"로 막는다(`terminal_pretool`).
//! 7. 옮기지 않은 것(화면용, 한도·판정에 닿지 않음): 에이전트 내역(`agentSignalsFromOtlp`·`noteAgentUsage`·`agentLedger`), 사용량 화면 통계(`spendStore`), Codex 문맥(`refreshCodexContext`),
//!    사람 기다림 표시 지우기(`clearSettledTerminalAttention`)·화면의 마지막 소식 시각(`noteActivityPing`), 저장 예약(`schedulePersist`), 한도 단계 알림(`noteLimitStages`: 50%·80%에 알리기만 하고 판정을 읽지도 바꾸지도 않는다).

use std::collections::{BTreeMap, HashSet, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use jangseung_guard::js_json::{self, object, JsValue};
use jangseung_session::limits::{judge, Input, UserShare, Verdict};
use jangseung_session::terminal::limit::{decide_limit, LimitFacts, LimitReason};
use jangseung_session::terminal::telemetry::{parse_model_calls, ModelCall};
use jangseung_session::terminal::usage::{decide_usage, RunTarget, UsageFacts, EARLY_USAGE_MS, LATE_USAGE_MS};
use jangseung_session::terminal_text::limit_abort_message;
use jangseung_session::claim::Phase;

use super::serve::locked;
use super::terminal_core::{BoxFut, TerminalCore};
use super::terminal_prompt::{describe_window, format_token_count, local_date, period_key, total_tokens, usage_dir, user_limit_setting, PromptHost, UsageSource, UsageWindow};
use super::terminal_run::{note_terminal_activity, open_terminal_run, ActiveRun, EngineRunHost};
use crate::auth::Env;

/// 같은 요청 번호를 두 번 세지 않게 기억하는 개수(`TERMINAL_SEEN_USAGE_LIMIT`). 세션마다 이만큼만 최근 것을 기억한다
pub const SEEN_USAGE_LIMIT: usize = 2_000;

// ───────────────────────── 값 ─────────────────────────

/// 토큰 네 값(`AgentUsage`). JS의 수와 같은 f64다
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Tokens {
    pub input_tokens: f64,
    pub output_tokens: f64,
    pub cache_read_tokens: f64,
    pub cache_write_tokens: f64,
}

impl Tokens {
    pub(super) fn of(call: &ModelCall) -> Tokens {
        Tokens { input_tokens: call.input_tokens, output_tokens: call.output_tokens, cache_read_tokens: call.cache_read_tokens, cache_write_tokens: call.cache_write_tokens }
    }

    /// 네 값의 합(`totalTokens`)
    pub fn total(&self) -> f64 {
        self.input_tokens + self.output_tokens + self.cache_read_tokens + self.cache_write_tokens
    }

    /// `hasTokens`: 더할 것이 있다(합이 0보다 크다)
    pub fn has_tokens(&self) -> bool {
        self.total() > 0.0
    }

    /// `addTokens`
    pub fn plus(&self, other: &Tokens) -> Tokens {
        Tokens {
            input_tokens: self.input_tokens + other.input_tokens,
            output_tokens: self.output_tokens + other.output_tokens,
            cache_read_tokens: self.cache_read_tokens + other.cache_read_tokens,
            cache_write_tokens: self.cache_write_tokens + other.cache_write_tokens,
        }
    }

    pub fn to_js(&self) -> JsValue {
        object(vec![
            ("inputTokens", Some(JsValue::Num(self.input_tokens))),
            ("outputTokens", Some(JsValue::Num(self.output_tokens))),
            ("cacheReadTokens", Some(JsValue::Num(self.cache_read_tokens))),
            ("cacheWriteTokens", Some(JsValue::Num(self.cache_write_tokens))),
        ])
    }
}

/// `addTokens(session.snapshot.tokens, usage)`: 스냅샷의 합계에 더한 새 값. 없거나 `null`인 칸은 0이다. **수가 아닌 칸은 NaN으로 읽는다**(`total_tokens`와 같다: 한도 판정이 넘은 것으로 본다)
pub fn plus_snapshot_tokens(base: Option<&JsValue>, usage: &Tokens) -> JsValue {
    let read = |key: &str| match base.and_then(|base| base.prop(key)) {
        None | Some(JsValue::Null) => 0.0,
        Some(JsValue::Num(number)) => *number,
        Some(_) => f64::NAN,
    };
    object(vec![
        ("inputTokens", Some(JsValue::Num(read("inputTokens") + usage.input_tokens))),
        ("outputTokens", Some(JsValue::Num(read("outputTokens") + usage.output_tokens))),
        ("cacheReadTokens", Some(JsValue::Num(read("cacheReadTokens") + usage.cache_read_tokens))),
        ("cacheWriteTokens", Some(JsValue::Num(read("cacheWriteTokens") + usage.cache_write_tokens))),
    ])
}

/// 한 실행이 사람 몫에 더한 양(`RunLedger`). `accum`은 더하려 한 양, `saved`는 그중 파일에 쓰기가 끝난 양이다
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct RunLedger {
    pub accum: f64,
    pub saved: f64,
}

/// 이 실행에 붙은 사용량의 합(`run.terminalUsage`)
#[derive(Clone, Debug, Default, PartialEq)]
pub struct RunUsage {
    pub usage: Tokens,
    pub usage_by_model: BTreeMap<String, Tokens>,
    pub model_calls: u32,
}

// ───────────────────────── 세션의 기억 ─────────────────────────

/// 막 닫힌 실행(`session.terminalRun`). 닫는 쪽(H6)이 적는다
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ClosedRun {
    pub run_id: String,
    pub started_ms: i64,
    pub ended_ms: i64,
}

#[derive(Default)]
struct IdSet {
    order: VecDeque<String>,
    members: HashSet<String>,
}

impl IdSet {
    fn has(&self, id: &str) -> bool {
        self.members.contains(id)
    }

    /// JS `Set.add` 뒤 `if (size > LIMIT) delete(first)`: 이미 있으면 순서를 바꾸지 않는다
    fn add(&mut self, id: &str) {
        if self.members.insert(id.to_owned()) {
            self.order.push_back(id.to_owned());
            if self.order.len() > SEEN_USAGE_LIMIT {
                if let Some(oldest) = self.order.pop_front() {
                    self.members.remove(&oldest);
                }
            }
        }
    }
}

#[derive(Default)]
struct Inner {
    /// 한도 계산용으로 이미 센 요청 번호(`session.countedUsageIds`)
    counted: IdSet,
    /// 실행에 이미 붙인 요청 번호(`session.seenUsageIds`)
    seen: IdSet,
    closed: Option<ClosedRun>,
    /// 사람 몫에 쓰지 못한 양(`session.ownerUnsaved`). 키는 그 양을 센 원장을 가진 실행의 id다(원장이 없으면 `None`)
    unsaved: Vec<(Option<String>, Tokens)>,
}

/// 세션마다 하나. 텔레메트리 처리가 기억하는 것(`LiveBoot`가 쥔다)
#[derive(Default)]
pub struct TelemetryMemory {
    /// 한 묶음 전체를 한 줄로 세운다(위 "같은 세션의 텔레메트리는 한 줄로 돈다")
    turn: tokio::sync::Mutex<()>,
    inner: Mutex<Inner>,
}

impl TelemetryMemory {
    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// 막 닫힌 실행을 적는다(`session.terminalRun = { runId, startedMs, endedMs }`). 닫는 쪽(H6)이 부른다
    pub fn note_closed_run(&self, run_id: &str, started_ms: i64, ended_ms: i64) {
        self.lock().closed = Some(ClosedRun { run_id: run_id.to_owned(), started_ms, ended_ms });
    }

    /// 시험이 읽는다: 센 요청 번호의 수
    pub fn counted_len(&self) -> usize {
        self.lock().counted.members.len()
    }

    /// 시험이 읽는다: 실행에 붙인 요청 번호의 수
    pub fn seen_len(&self) -> usize {
        self.lock().seen.members.len()
    }

    /// 시험이 읽는다: 사람 몫에 쓰지 못해 남은 양의 합
    pub fn unsaved_total(&self) -> f64 {
        self.lock().unsaved.iter().map(|(_, tokens)| tokens.total()).sum()
    }
}

// ───────────────────────── 호스트·효과 ─────────────────────────

/// 텔레메트리가 세션에서 읽고 쓰는 것(`PromptHost`에 더해). 모두 기다리지 않는다
pub trait TelemetryHost: PromptHost {
    fn memory(&self) -> &TelemetryMemory;
    /// `maxTurnsFor(session.project)`: 턴 상한(`workflow.maxTurns`). 없으면 턴을 보지 않는다
    fn max_turns(&self) -> Option<f64>;
    /// `session.terminalUsageSilent = undefined`
    fn clear_usage_silent(&self);
    /// `session.snapshot.tokens = addTokens(session.snapshot.tokens, usage)`: 읽고 더해 쓰는 것이 한 번(쪼개지지 않는다). 더한 뒤의 합계를 돌려준다
    fn add_session_tokens(&self, usage: &Tokens) -> Result<JsValue, String>;
    /// `noteAgentUsage((session.agentLedger ??= newAgentLedger()), request)`: 세션 합계에 더한 요청을 에이전트 장부에도 넣는다(화면용 기록, #1816). 한도·판정은 읽지 않는다
    fn note_agent_usage(&self, _call: &ModelCall) {}
    /// `noteActivityPing(session.terminalActivity, Date.now())`: CLI가 모델에 요청했다(도구 훅이 없는 긴 생각도 CLI의 소식이다). 화면의 마지막 소식 시각만 옮긴다(#955)
    fn note_activity_ping(&self) {}
    /// `session.snapshot.cancelling = 'budget'`
    fn mark_cancelling_budget(&self);
}

/// 텔레메트리가 부르는 바깥 효과
pub trait TelemetryEffects: Send + Sync {
    /// CLI에 하던 일을 멈추라고 알린다(Esc). 실행을 닫는 일은 중단 신호를 듣는 쪽이 한다
    fn interrupt(&self);
    /// 사람 몫 파일에 더한다. 돌아왔다는 것은 파일에 쓰였다는 뜻이다. 잠금을 못 얻거나 파일을 못 읽거나 쓰지 못하면 `Err`다(쓰지 않았다)
    fn add_user_usage<'a>(&'a self, user: &'a str, window: UsageWindow, usage: &'a Tokens) -> BoxFut<'a, Result<(), String>>;
}

// ───────────────────────── 토큰 한도 판정 ─────────────────────────

/// `judgeRunLimits`의 결과. 판정하지 못하면 `UsageUnreadable`이다(멈추는 쪽)
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RunVerdict {
    Ok,
    Session,
    User,
    UsageUnreadable,
}

impl RunVerdict {
    /// `run.limitKind`
    pub fn kind(self) -> Option<&'static str> {
        match self {
            Self::Ok => None,
            Self::Session => Some("session"),
            Self::User => Some("user"),
            Self::UsageUnreadable => Some("usage_unreadable"),
        }
    }
}

/// `judgeRunLimits`: 세션 한도가 먼저(그때는 파일을 읽지 않는다), 사람 한도는 설정 → 파일의 사람 합계 순이다. **읽지 못하는 것은 모두 `UsageUnreadable`**(한도가 조용히 꺼지지 않는다).
/// 사람 몫 = 파일 합계 − 이 실행이 저장을 마친 몫 + 이 실행 누적(`limits::judge`)
fn judge_run_limits(host: &dyn TelemetryHost, usage: &dyn UsageSource, by: Option<&str>, ledger: Option<RunLedger>) -> RunVerdict {
    let read = || -> Result<RunVerdict, String> {
        let session_total = total_tokens(host.tokens().as_ref());
        let session_limit = host.session_token_limit()?;
        if judge(&Input { session_total, session_limit, user: None }) == Verdict::Session {
            return Ok(RunVerdict::Session);
        }
        let get = |name: &str| host.env_var(name);
        let Some(setting) = user_limit_setting(&get, by)? else { return Ok(RunVerdict::Ok) };
        let Some(by) = by else { return Ok(RunVerdict::Ok) };
        let (year, month, day) = local_date(host.now_ms())?;
        let file_total = usage.user_tokens(by, &period_key(setting.window, year, month, day))?;
        let ledger = ledger.unwrap_or_default();
        let share = UserShare { limit: setting.limit, file_total, saved: ledger.saved, accum: ledger.accum };
        Ok(match judge(&Input { session_total, session_limit, user: Some(share) }) {
            Verdict::Within => RunVerdict::Ok,
            Verdict::Session => RunVerdict::Session,
            Verdict::User => RunVerdict::User,
        })
    };
    read().unwrap_or(RunVerdict::UsageUnreadable)
}

/// `limitReason(run, limit)`: 한도로 멈췄을 때 어느 한도인지 알리는 글(쓰기 직전이 거절 글에 쓴다). 사람 한도 설정이 틀렸으면 `Err`다
pub fn limit_reason_text(kind: &str, get: &dyn Fn(&str) -> Option<String>, by: Option<&str>, session_limit: Option<f64>) -> Result<String, String> {
    match kind {
        "usage_unreadable" => Ok("사람별 토큰 사용량 기록을 읽지 못해".to_owned()),
        "user" => {
            let personal = user_limit_setting(get, by)?;
            let (window, limit) = personal.map_or((UsageWindow::Day, 0.0), |setting| (setting.window, setting.limit));
            Ok(format!("{} 쓸 수 있는 토큰 한도({})에 도달해", describe_window(window), format_token_count(limit)?))
        }
        _ => Ok(format!("세션 토큰 한도({})에 도달해", format_token_count(session_limit.unwrap_or(0.0))?)),
    }
}

/// `checkTerminalLimits`: 사용량이 더해진 뒤 한도를 본다. 턴 상한에 닿았으면 그 실행의 쓰기 도구를 막고(`max_turns`), 세션·사람 토큰 한도를 넘었으면 그 실행을 멈춘다(`budget`).
/// 멈추는 순서: 사유·종류 → 점유 단계 → 취소 신호 → CLI에 Esc. 실행을 닫는 일은 하지 않는다
fn check_terminal_limits(host: &dyn TelemetryHost, effects: &dyn TelemetryEffects, usage: &dyn UsageSource, run: &Arc<ActiveRun>, early: bool) {
    let (by, ledger) = {
        let mut state = run.terminal();
        let reason = match state.limit_reason {
            None => LimitReason::None,
            Some(text) => LimitReason::parse(text),
        };
        let turns = decide_limit(&LimitFacts { reason, max_turns: host.max_turns().map(|cap| if cap.is_finite() { cap } else { 0.0 }), model_calls: state.model_calls, aborted: run.cancel.is_cancelled() });
        state.limit_reason = match turns.reason {
            LimitReason::None => None,
            LimitReason::MaxTurns => Some("max_turns"),
            LimitReason::Budget => Some("budget"),
        };
        if !turns.check_budget {
            return;
        }
        // 사람 몫 쓰기를 기다리기 전의 판정은 기다림 없이 되는 것만 본다(턴 상한·세션 한도). 사람 한도는 쓰기 뒤의 판정이 본다
        if early { (None, None) } else { (run.by.clone(), state.user_ledger) }
    };
    let verdict = judge_run_limits(host, usage, by.as_deref(), ledger);
    let Some(kind) = verdict.kind() else { return };
    {
        let mut state = run.terminal();
        state.stop_reason = Some("budget");
        state.limit_kind = Some(kind);
        state.limit_reason = Some("budget");
        state.abort_message = Some(limit_abort_message(kind));
    }
    host.mark_cancelling_budget();
    host.state().set_phase(run.ticket, Phase::Cancelling);
    host.emit(&object(vec![("type", Some(JsValue::str("run_cancelling"))), ("runId", Some(JsValue::str(run.id.clone()))), ("reason", Some(JsValue::str("budget")))]));
    run.cancel.cancel();
    effects.interrupt();
}

// ───────────────────────── 사람 몫 원장 ─────────────────────────

/// 그 키의 원장이 세션에 걸려 있는 실행의 것이면 그 원장(취소 중인 실행도 원장은 그대로 이어 센다)
fn with_ledger<T>(host: &dyn TelemetryHost, key: &Option<String>, change: impl FnOnce(&mut RunLedger) -> T) -> Option<T> {
    let run = host.runs().current()?;
    if key.as_deref() != Some(run.id.as_str()) {
        return None;
    }
    let mut state = run.terminal();
    state.user_ledger.as_mut().map(change)
}

/// `retryUserUsage`: 앞서 쓰지 못한 몫을 다시 쓴다. 그 몫은 이미 그때 원장의 누적에 들어 있어 누적은 다시 늘리지 않고, 쓰기가 성공했을 때만 저장을 마친 몫을 늘린다
async fn retry_user_usage(host: &dyn TelemetryHost, effects: &dyn TelemetryEffects, by: &str, window: UsageWindow, key: &Option<String>, usage: &Tokens) -> bool {
    if !usage.has_tokens() {
        return true;
    }
    match effects.add_user_usage(by, window, usage).await {
        Ok(()) => {
            with_ledger(host, key, |ledger| ledger.saved += usage.total());
            true
        }
        Err(error) => {
            eprintln!("[b-studio] 사람별 토큰 사용량을 다시 기록하지 못했습니다: {error}");
            false
        }
    }
}

/// `flushOwnerUnsaved`: 앞서 쓰지 못한 터미널 사용량을 사람 몫에 다시 쓴다. 쓰지 못하면 그대로 둔다. 사람 한도를 정하지 않았으면 쓸 곳이 없으니 기억을 비운다.
/// 설정이 틀렸으면 `Err`다(기억은 그대로 둔다)
async fn flush_owner_unsaved(host: &dyn TelemetryHost, effects: &dyn TelemetryEffects) -> Result<(), String> {
    let pending = host.memory().lock().unsaved.clone();
    if pending.is_empty() {
        return Ok(());
    }
    let by = host.owner();
    let get = |name: &str| host.env_var(name);
    let setting = user_limit_setting(&get, by.as_deref())?;
    let (Some(by), Some(setting)) = (by, setting) else {
        host.memory().lock().unsaved.clear();
        return Ok(());
    };
    for (key, usage) in pending {
        if retry_user_usage(host, effects, &by, setting.window, &key, &usage).await {
            let mut inner = host.memory().lock();
            if let Some(at) = inner.unsaved.iter().position(|(held, held_usage)| *held == key && *held_usage == usage) {
                inner.unsaved.remove(at);
            }
        }
    }
    Ok(())
}

/// `chargeTerminalOwnerUsage`: 받은 만큼을 세션 주인 몫으로 더한다(터미널 실행의 `by`도 주인이다). 사람 한도를 정했을 때만 기록한다.
/// 열린 실행이 있고 그 실행의 사람이 주인이면 그 실행의 원장에 센다(ADR-209). 쓰지 못하면 한도 판정은 그 원장의 누적이 세고(파일에는 없다) 다음에 다시 쓴다
async fn charge_owner_usage(host: &dyn TelemetryHost, effects: &dyn TelemetryEffects, usage: &Tokens) -> Result<(), String> {
    let by = host.owner();
    let get = |name: &str| host.env_var(name);
    let (Some(by), Some(setting)) = (by.clone(), user_limit_setting(&get, by.as_deref())?) else { return Ok(()) };
    // 앞서 쓰지 못한 몫이 있으면 먼저 다시 쓴다(ADR-213, U1)
    let flushed = flush_owner_unsaved(host, effects).await;
    let open = open_terminal_run(host);
    let key = open.as_ref().filter(|run| run.by.as_deref() == Some(by.as_str())).map(|run| run.id.clone());
    if let Some(run) = open.as_ref().filter(|run| key.as_deref() == Some(run.id.as_str())) {
        run.terminal().user_ledger.get_or_insert_with(RunLedger::default);
    }
    // `chargeUserUsage`: 더하려 한 양은 먼저 누적에 넣고, 파일에 쓰기가 **성공한 뒤에만** 저장을 마친 몫에 넣는다
    if usage.has_tokens() {
        with_ledger(host, &key, |ledger| ledger.accum += usage.total());
        match effects.add_user_usage(&by, setting.window, usage).await {
            Ok(()) => {
                with_ledger(host, &key, |ledger| ledger.saved += usage.total());
            }
            Err(error) => {
                eprintln!("[b-studio] 사람별 토큰 사용량을 기록하지 못했습니다: {error}");
                let mut inner = host.memory().lock();
                match inner.unsaved.iter_mut().find(|(held, _)| *held == key) {
                    Some((_, held)) => *held = held.plus(usage),
                    None => inner.unsaved.push((key, *usage)),
                }
            }
        }
    }
    flushed
}

// ───────────────────────── 요청 하나 ─────────────────────────

fn emit_run_usage(host: &dyn TelemetryHost, run_id: &str, call: &ModelCall, usage: &Tokens) {
    host.emit(&object(vec![
        ("type", Some(JsValue::str("run_usage"))),
        ("runId", Some(JsValue::str(run_id))),
        ("model", Some(JsValue::str(call.model.clone()))),
        ("usage", Some(usage.to_js())),
        ("costUsd", call.cost_usd.map(JsValue::Num)),
        ("durationMs", call.duration_ms.map(JsValue::Num)),
    ]));
}

/// `attributeRunUsage`: 꺼낸 사용량 하나를 처리한다. 한도 계산(세션 합계·사람 몫)과 실행 귀속(`run_usage`·실행 합계·턴 수)을 나눈다.
/// 한도 계산은 붙든 안 붙든 받은 사용량을 받은 순서대로 더하기로만 바꾼다. 실행 귀속은 붙은 실행이 있을 때만 붙이고 붙인 것만 기억한다
async fn attribute_run_usage(host: &dyn TelemetryHost, effects: &dyn TelemetryEffects, usage_source: &dyn UsageSource, call: &ModelCall) -> Result<(), String> {
    let open = open_terminal_run(host);
    let usage = Tokens::of(call);
    let id = call.request_id.as_deref();
    let at = call.at_ms;
    let (counted, attached, closed) = {
        let inner = host.memory().lock();
        (id.is_some_and(|id| inner.counted.has(id)), id.is_some_and(|id| inner.seen.has(id)), inner.closed.clone())
    };
    let (opened_by_tool, started_ms) = match &open {
        Some(run) => {
            let state = run.terminal();
            (state.opened_by_tool, i64::try_from(state.opened_ms).unwrap_or(i64::MAX))
        }
        None => (false, 0),
    };
    let step = decide_usage(&UsageFacts {
        has_request_id: id.is_some(),
        counted,
        attached,
        open_run: open.is_some(),
        in_open_window: open.is_some() && at >= started_ms,
        in_early_slack: open.is_some() && at < started_ms && at >= started_ms.saturating_sub(EARLY_USAGE_MS),
        opened_by_tool,
        in_closed_run: closed.as_ref().is_some_and(|last| at >= last.started_ms && at <= last.ended_ms),
        in_closed_late: closed.as_ref().is_some_and(|last| at > last.ended_ms && at <= last.ended_ms.saturating_add(LATE_USAGE_MS)),
    });

    // 이 요청이 실제로 붙은 실행에만 사용량 소식이 왔다고 표시한다(U2, ADR-216). 앞 실행의 늦은 사용량이 새 실행의 끊김 판정을 끄지 않게 한다
    if let Some(run) = &open {
        if step.marks_telemetry_seen() {
            run.terminal().telemetry_seen = true;
        }
        // 토큰을 읽지 못한 호출은 세션 합계에 읽은 것만 더해진다(내려잡은 값). 지금 열린 실행의 토큰 한도는 확인할 수 없다
        if step.count && !call.tokens_complete {
            run.terminal().usage_incomplete = true;
        }
    }

    // 1) 한도 계산: 같은 요청 번호를 다시 받으면 더하지 않는다(요청 번호가 없으면 가릴 수 없어 그대로 더한다)
    let mut session_tokens: Option<JsValue> = None;
    if step.count {
        // 더하기가 **성공한 뒤에** 센 것으로 기억한다: 더하지 못한 번호를 기억하면 다시 와도 영영 세지 않는다
        match host.add_session_tokens(&usage) {
            Ok(total) => session_tokens = Some(total),
            Err(error) => {
                // 세지 못한 사용량이 있다: 이 실행의 토큰 한도는 확인할 수 없다
                if let Some(run) = &open {
                    run.terminal().usage_incomplete = true;
                }
                return Err(error);
            }
        }
        if let Some(id) = id {
            host.memory().lock().counted.add(id);
        }
        // 에이전트 내역(#843)에도 세션 합계와 같은 요청만 넣는다. 그래서 내역의 합이 받은 터미널 사용량과 맞는다
        host.note_agent_usage(call);
    }

    // 2) 실행 귀속
    let run_id = match step.target {
        RunTarget::Open => open.as_ref().map(|run| run.id.clone()),
        RunTarget::Closed => closed.as_ref().map(|last| last.run_id.clone()),
        RunTarget::None => None,
    };
    // 붙이기로 한 것만 기억한다. 실행 밖으로 버린 것은 기억하지 않아야 한다 — 지금 기억해 두면 나중에 같은 번호가 맞는 실행 창 안에서 와도 중복으로 보고 놓친다
    if let (Some(_), Some(id)) = (&run_id, id) {
        host.memory().lock().seen.add(id);
    }
    if let Some(run_id) = &run_id {
        emit_run_usage(host, run_id, call, &usage);
        // 알림이 닫기를 건드렸을 수 있으니 열린 실행을 다시 읽는다. 열린 실행에 붙는 것은 그 실행의 합계에도 더해, 닫힐 때 `run_finished`에 실리게 한다
        if let Some(still) = open_terminal_run(host).filter(|still| step.count_turn && still.id == *run_id) {
            {
                let mut state = still.terminal();
                let totals = &mut state.terminal_usage;
                totals.usage = totals.usage.plus(&usage);
                let by_model = totals.usage_by_model.entry(call.model.clone()).or_default();
                *by_model = by_model.plus(&usage);
                totals.model_calls += 1;
                // 터미널 실행의 "턴"은 그 실행에 붙은 모델 호출 수다. 턴 상한과 정체 감시가 이 값을 본다
                state.model_calls += 1;
            }
            note_terminal_activity(host, &still);
        }
    }

    // 3) 같은 요청 번호를 다시 받았으면(이미 셌으면) 사람 몫·합계 알림·한도 판정을 건너뛴다
    let Some(session_tokens) = session_tokens else { return Ok(()) };
    // 사람 몫을 먼저 저장한 뒤 한도를 판정한다. 못 쓴 양은 이 실행의 원장이 세고(ADR-209) 다음에 다시 쓴다(ADR-213). 설정이 틀려 못 쓴 것은 판정이 `usage_unreadable`로 멈춘다
    // 쓰기를 기다리는 사이에도 합계는 이미 올라 있다: 기다리기 전에 기다림 없이 되는 판정(턴 상한·세션 한도)으로 멈춤 표시를 먼저 세운다.
    // 쓰기 직전 처리기는 열린 실행의 한도를 스스로 판정하지 않고 선 표시만 읽는다
    if step.check_limits {
        if let Some(still) = open_terminal_run(host) {
            check_terminal_limits(host, effects, usage_source, &still, true);
        }
    }
    let charged = charge_owner_usage(host, effects, &usage).await;
    // 화면이 세션 합계를 맞추도록 알린다. 붙은 실행이 있으면 그 실행 id로, 없으면 빈 id로
    host.emit(&object(vec![
        ("type", Some(JsValue::str("tokens"))),
        ("runId", Some(JsValue::str(run_id.clone().unwrap_or_default()))),
        ("usage", Some(usage.to_js())),
        ("sessionTokens", Some(session_tokens)),
    ]));
    // 한도를 넘었으면 열린 실행이 있을 때 그 실행을 멈춘다. 없으면 다음 요청 시작이 막히는 것으로 충분하다.
    // 사람 몫을 쓰는 사이와 알림 뒤에 실행이 닫혔을 수 있어 열린 실행을 다시 읽는다. 더한 **뒤의** 값으로 판정한다
    if step.check_limits {
        if let Some(still) = open_terminal_run(host) {
            check_terminal_limits(host, effects, usage_source, &still, false);
        }
    }
    charged
}

// ───────────────────────── 한 묶음 ─────────────────────────

/// `terminalTelemetry`: 터미널의 CLI가 보낸 텔레메트리 한 묶음. 모델 요청을 꺼내 그 요청이 속한 실행에 붙이고, 붙든 안 붙든 받은 사용량을 한도 계산에도 더한다.
/// 같은 세션의 묶음은 한 줄로 돈다. 한 요청에서 오류가 나도 나머지 요청은 센다. 오류는 모아 마지막에 돌려준다
pub async fn terminal_telemetry(host: Arc<dyn TelemetryHost>, effects: Arc<dyn TelemetryEffects>, usage: Arc<dyn UsageSource>, body: JsValue) -> Result<(), String> {
    let (host, effects, usage): (&dyn TelemetryHost, &dyn TelemetryEffects, &dyn UsageSource) = (&*host, &*effects, &*usage);
    // 본문 해석은 코어가 한다(ADR-216): 모양이 틀린 모델 요청도 한 호출로 세고, 엉뚱한 시각은 받은 시각으로 바꾸고, 읽지 못한 자리는 센다
    let now = i64::try_from(host.now_ms()).unwrap_or(i64::MAX);
    let parsed = parse_model_calls(&js_json::stringify(&body), now);
    let _turn = host.memory().turn.lock().await;
    // 호출이 있었는지 알 수 없는 본문은 그 실행의 토큰을 확인할 수 없는 것이다(토큰 한도가 있는 세션만 막는다)
    if parsed.defects > 0 {
        if let Some(open) = open_terminal_run(host) {
            open.terminal().usage_incomplete = true;
        }
    }
    let mut first_error: Option<String> = None;
    let mut note = |error: String| {
        first_error.get_or_insert(error);
    };
    if !parsed.calls.is_empty() {
        // 사용량이 흐르는 세션이다(ADR-213, U2): 세션 단위 끊김 표시는 푼다. 앞 실행의 늦은 사용량도 소식이 흐른다는 증거다.
        // 실행의 "소식이 왔다"(`telemetry_seen`)는 여기서 세우지 않는다. 그 요청이 실제로 붙은 실행에만 세운다(`attribute_run_usage`, ADR-216)
        host.clear_usage_silent();
        // 앞서 사람 몫에 쓰지 못한 것이 있으면, 이번 묶음이 이미 센 것뿐이어도 다시 쓴다(ADR-213, U1)
        if let Err(error) = flush_owner_unsaved(host, effects).await {
            note(error);
        }
        host.note_activity_ping();
    }
    // 레코드를 받은 순서대로 처리한다
    for call in &parsed.calls {
        if let Err(error) = attribute_run_usage(host, effects, usage, call).await {
            note(error);
        }
    }
    first_error.map_or(Ok(()), Err)
}

// ───────────────────────── 엔진 연결 ─────────────────────────

impl TelemetryHost for EngineRunHost {
    fn memory(&self) -> &TelemetryMemory {
        self.boot().telemetry_memory()
    }

    fn max_turns(&self) -> Option<f64> {
        let project = self.boot().project();
        let turns = project.prop("spec").and_then(|spec| spec.prop("workflow")).and_then(|workflow| workflow.prop("maxTurns"));
        match turns {
            None | Some(JsValue::Null) => None,
            Some(JsValue::Num(number)) => Some(*number),
            // 숫자가 아닌 값은 읽지 못한 것이다: 0으로 읽어 막는 쪽으로 기운다(위 5)
            Some(_) => Some(0.0),
        }
    }

    fn clear_usage_silent(&self) {
        self.boot().set_usage_silent(false);
    }

    fn add_session_tokens(&self, usage: &Tokens) -> Result<JsValue, String> {
        let mut table = locked(self.shared());
        let Some(entry) = table.entry_mut(self.session_id()) else { return Err("세션이 표에 없어 사용량을 더하지 못했습니다".to_owned()) };
        let JsValue::Obj(snapshot) = entry.snapshot_mut() else { return Err("세션 스냅샷을 읽지 못해 사용량을 더하지 못했습니다".to_owned()) };
        let next = plus_snapshot_tokens(snapshot.get("tokens"), usage);
        snapshot.set("tokens", next.clone());
        Ok(next)
    }

    fn note_agent_usage(&self, call: &ModelCall) {
        self.boot().note_agent_usage(call);
    }

    fn note_activity_ping(&self) {
        self.boot().activity().note_ping(i64::try_from(super::terminal_run::RunHost::now_ms(self)).unwrap_or(i64::MAX));
    }

    fn mark_cancelling_budget(&self) {
        let mut table = locked(self.shared());
        if let Some(JsValue::Obj(snapshot)) = table.entry_mut(self.session_id()).map(|entry| entry.snapshot_mut()) {
            snapshot.set("cancelling", JsValue::str("budget"));
        }
    }
}

/// 진짜 세션의 바깥 효과: 터미널의 CLI에 Esc, 사람 몫 파일에 더하기
pub struct EngineTelemetryEffects {
    terminals: TerminalCore,
    id: String,
    env: Env,
}

impl EngineTelemetryEffects {
    pub fn new(terminals: TerminalCore, id: &str, env: Env) -> Self {
        EngineTelemetryEffects { terminals, id: id.to_owned(), env }
    }
}

impl TelemetryEffects for EngineTelemetryEffects {
    fn interrupt(&self) {
        if let Err(error) = self.terminals.interrupt(&self.id) {
            eprintln!("[b-studio] 한도에 닿은 세션의 CLI에 멈추라고 알리지 못했습니다 {}: {error:?}", self.id);
        }
    }

    fn add_user_usage<'a>(&'a self, user: &'a str, window: UsageWindow, usage: &'a Tokens) -> BoxFut<'a, Result<(), String>> {
        Box::pin(async move {
            let dir = usage_dir(&self.env)?;
            let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |elapsed| u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX));
            let (year, month, day) = local_date(now)?;
            let period = period_key(window, year, month, day);
            let amount = jangseung_session::usage::Usage::checked(usage.input_tokens, usage.output_tokens, usage.cache_read_tokens, usage.cache_write_tokens)?;
            let user = user.to_owned();
            // 잠금을 얻을 때까지 기다리는 쓰기라 실행 스레드를 막지 않게 따로 돌린다
            let written = tokio::task::spawn_blocking(move || jangseung_session::usage::add(&dir, &period, &user, &amount, jangseung_session::usage::DEFAULT_LOCK_WAIT)).await;
            match written {
                Ok(result) => result.map(|_| ()),
                Err(_) => Err("사람별 사용량 쓰기가 비정상으로 끝났습니다".to_owned()),
            }
        })
    }
}
