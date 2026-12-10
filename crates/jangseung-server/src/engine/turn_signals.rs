//! 턴 끝의 신호·시간 상한·상태 토대(H6e-1, ADR-327). 옛 TS는 `apps/studio/lib/server/sessions.ts`의 `finishTerminalTurn`이 쓰던 `run.deadline`·`session.stop`·`run.cancel`·`state.checking`·`session.pendingViolation`이다.
//!
//! **어디에도 잇지 않았다.** 부르는 자리는 턴 끝 본체(H6e-5)와 위반 접수(H6e-3)이고 연결은 H6e-6이다. 시험이 이 모듈의 함수를 직접 부른다.
//!
//! 넷을 둔다.
//! - [`gate_signals`]: 세션 멈춤·실행 취소·턴 상한 셋을 게이트 호스트의 `GateSignals`로 만든다. **복사본이 아니라 같은 `Arc`다.** 전달 작업으로 거울을 만들면 신호가 서고 거울이 설 때까지 틈이 생겨 그 사이 게이트가 새 일을 시작한다.
//! - [`within`]: 턴 시간 상한. 시간 안에 끝나면 값, 상한이 먼저 오면 상한 신호를 세우고 Future를 버린다. **값을 돌려주는 길은 "아무 신호도 서지 않았고 상한도 지나지 않은 채 끝났다" 하나뿐이다.**
//! - [`PendingViolation`]: 열린 실행이 없을 때 감시가 찾은 위반. 다음 실행이 한 번만 가져간다. 잠금은 하나다.
//! - [`CheckingGuard`]: `state.checking`을 세우고 반드시 내리는 `Drop` 보호자.
//!
//! 이 모듈의 판정마다 막는 쪽/여는 쪽: 모두 **막는 쪽**이다. 신호가 섰으면(또는 모르면) 값을 쓰지 않고 중단으로 읽는다. 여는 쪽(값을 돌려주는 갈래)은 `within`의 한 갈래뿐이고 위 조건을 모두 확인한 뒤에만 선다.

use std::future::Future;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use jangseung_io::container_verify::Cancel;
use jangseung_io::gate_host::{AbortKind, GateSignals};
use jangseung_session::status::SessionState;
use jangseung_session::terminal::Retry;

use super::terminal_run::ActiveRun;

/// 세션 멈춤 신호와 이 실행의 취소·상한 신호를 게이트 호스트에 줄 `GateSignals`로 만든다. 셋 모두 같은 `Arc`를 가리킨다
pub fn gate_signals(session_stop: &Arc<Cancel>, run: &ActiveRun) -> GateSignals {
    GateSignals { session_stop: session_stop.clone(), run_cancel: run.cancel.clone(), turn_deadline: run.deadline.clone() }
}

/// 어느 신호가 서 있는가(`GateSignals::aborted`와 같은 순서). 없으면 `None`
fn aborted(signals: &GateSignals) -> Option<AbortKind> {
    signals.aborted()
}

/// 신호가 서기를 기다린다. 서 있는 것이 있으면 곧바로 끝난다
async fn first_signal(signals: &GateSignals) -> AbortKind {
    tokio::select! {
        biased;
        () = signals.session_stop.cancelled() => AbortKind::SessionStop,
        () = signals.run_cancel.cancelled() => AbortKind::RunCancel,
        () = signals.turn_deadline.cancelled() => AbortKind::TurnDeadline,
    }
}

/// 턴 시간 상한(`startTurnDeadline`의 대응). `limit` 안에 `fut`가 끝나고 그동안 아무 신호도 서지 않았으면 `Ok(값)`.
///
/// - 이미 선 신호(세션 멈춤·실행 취소·턴 상한)가 있으면 `fut`를 한 번도 부르지 않고 그 신호를 돌려준다.
/// - 상한이 먼저 오면 **턴 상한 신호를 세우고**(게이트 호스트·도구가 같은 신호로 일을 멈춘다) `fut`를 버린다. 돌려주는 값은 `Err(TurnDeadline)`다.
/// - 도는 중에 취소·세션 멈춤이 오면 `fut`를 버리고 그 신호를 돌려준다(상한 신호는 세우지 않는다: 원인을 바꿔 적지 않는다).
/// - `fut`가 끝난 뒤에도 신호가 서 있거나 시계가 상한을 넘었으면 값을 버린다: 상한과 같은 순간에 끝났거나, 몸통이 시계를 못 본 채 오래 막혔다 끝난 값은 통과가 아니다.
pub async fn within<T, F: Future<Output = T>>(signals: &GateSignals, limit: Duration, fut: F) -> Result<T, AbortKind> {
    if let Some(kind) = aborted(signals) {
        return Err(kind);
    }
    let started = tokio::time::Instant::now();
    let value = tokio::select! {
        biased;
        kind = first_signal(signals) => return Err(kind),
        () = tokio::time::sleep(limit) => {
            signals.turn_deadline.cancel();
            return Err(aborted(signals).unwrap_or(AbortKind::TurnDeadline));
        }
        value = fut => value,
    };
    // 끝난 뒤의 재확인: 값을 내는 그 순간에 신호가 섰거나 상한을 넘겼으면 값을 쓰지 않는다
    if let Some(kind) = aborted(signals) {
        return Err(kind);
    }
    if started.elapsed() >= limit {
        signals.turn_deadline.cancel();
        return Err(aborted(signals).unwrap_or(AbortKind::TurnDeadline));
    }
    Ok(value)
}

/// 열린 실행이 없을 때 감시가 찾은 위반(`session.pendingViolation`). 잠금은 이것 하나뿐이고 쥔 채 다른 잠금을 잡지 않는다.
///
/// Node와 같은 규칙: 이미 담긴 것이 있으면 **새것이 덮는다**(`session.pendingViolation = reason`, 사유 하나만 남는다). 덮이는 쪽의 사유는 [`PendingViolation::put`]이 돌려줘 부른 쪽이 로그에 남길 수 있다.
/// Node는 한 스레드라 읽고 지우기가 쪼개지지 않지만 여기서는 [`PendingViolation::take`]가 한 잠금에서 읽고 비운다: 두 실행이 같은 위반을 가져가지 못한다.
#[derive(Default)]
pub struct PendingViolation {
    reason: Mutex<Option<String>>,
}

impl PendingViolation {
    /// 담는다. 앞에 담긴 것이 있으면 돌려준다(덮였다)
    pub fn put(&self, reason: &str) -> Option<String> {
        self.reason.lock().unwrap_or_else(PoisonError::into_inner).replace(reason.to_owned())
    }

    /// 가져가며 비운다
    pub fn take(&self) -> Option<String> {
        self.reason.lock().unwrap_or_else(PoisonError::into_inner).take()
    }

    pub fn is_set(&self) -> bool {
        self.reason.lock().unwrap_or_else(PoisonError::into_inner).is_some()
    }

    pub fn clear(&self) {
        *self.reason.lock().unwrap_or_else(PoisonError::into_inner) = None;
    }
}

/// `state.checking`을 세우고 놓을 때 반드시 내리는 보호자(`finishTerminalTurn`의 `state.checking = true … finally state.checking = false`).
/// 정상 반환·`?`·패닉·Future 버림 어디서든 `Drop`이 내린다. 상태 잠금이 독이 되어 있어도 내린다.
///
/// 이미 `checking`이 서 있으면 들어가지 못한다(`None`): 턴 끝 검증은 한 줄로 세워 한 번에 하나라(`serial`) 겹치는 쪽이 있으면 그것이 잘못이고,
/// 들어가지 못한 쪽이 남의 표시를 내리면 도는 검사의 취소 처리(`checking`이 서 있으면 검증이 마무리한다)가 어긋난다. 이 갈래는 Node에 없는 더 막는 쪽이다.
pub struct CheckingGuard {
    run: Arc<ActiveRun>,
}

impl CheckingGuard {
    pub fn enter(run: &Arc<ActiveRun>) -> Option<CheckingGuard> {
        let mut state = run.terminal();
        if state.checking {
            return None;
        }
        state.checking = true;
        drop(state);
        Some(CheckingGuard { run: run.clone() })
    }
}

impl Drop for CheckingGuard {
    fn drop(&mut self) {
        self.run.terminal().checking = false;
    }
}

/// 검사가 재시도로 끝났다: 피드백을 돌려줄지 닫을지(`terminal_retry`)를 읽고, **피드백이면 같은 잠금에서 `checking`을 내린다**(#1780 조건 3).
/// 돌려주기로 정한 뒤에도 `checking`이 서 있으면 그 틈에 온 CLI 종료·턴 실패가 "검사 중"으로 읽어 미룸만 남기고, 그 미룸을 읽을 검사는 이미 끝났다(실행이 열린 채 남는다).
/// 이 잠금(`run.terminal()`)은 CLI 종료·턴 실패가 `checking`을 읽고 판정하는 잠금과 같다: 이쪽이 먼저면 그쪽은 `checking`이 내려간 것을 보고 직접 닫고, 그쪽이 먼저면 미룸이 서 있어 이쪽이 닫는다.
/// 닫는 갈래(미룸이 서 있다)는 `checking`을 내리지 않는다(부른 쪽이 닫고 `CheckingGuard`가 내린다)
pub fn retry_route(state: &SessionState, run: &ActiveRun) -> Retry {
    let mut terminal = run.terminal();
    let route = state.terminal_retry(run.ticket);
    if route == Retry::Feedback {
        terminal.checking = false;
    }
    route
}
