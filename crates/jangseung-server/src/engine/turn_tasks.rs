//! 훅 연결이 끊겨도 끝까지 도는 닫기 태스크(턴 끝·턴 실패·CLI 종료)의 추적기(H6e-6, ADR-336, #1802).
//! `TerminalHooks`가 닫기를 `tokio::spawn`으로 돌리면 훅 요청이 끊겨도 태스크는 끝까지 돈다(조건 4·5). 그 대신 서버가 종료 신호를 받을 때 남은 태스크가 있다.
//! 이 추적기는 돌고 있는 태스크 수만 센다: 태스크가 시작될 때 [`TurnTasks::enter`]로 표를 받아 태스크 안에 옮기고, 끝나거나 패닉으로 버려지면 표가 떨어져 수가 줄어든다.
//! 종료 때 [`TurnTasks::wait_idle`]이 상한을 두고 기다린다. 상한이 지나면 남은 수를 돌려주고 기다림을 멈춘다(영원히 기다리지 않는다).
//!
//! 막는 쪽/여는 쪽: 이 추적기는 판정이 아니라 기다림이다. 기다림이 틀려도(너무 빨리 끝남) 실행은 열린 채 남을 뿐 통과로 닫히지 않는다.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::Notify;

/// 돌고 있는 닫기 태스크의 수
#[derive(Default)]
pub struct TurnTasks {
    running: AtomicUsize,
    idle: Notify,
}

/// 태스크가 돌고 있다는 표. 떨어지면 수가 줄고 기다리는 쪽을 깨운다(정상 끝·패닉·버려짐 모두)
pub struct TurnTaskTicket {
    tasks: Arc<TurnTasks>,
}

impl TurnTasks {
    /// 태스크를 띄우기 **전에** 부른다(띄운 뒤에 세면 그 사이의 종료가 놓친다)
    pub fn enter(self: &Arc<Self>) -> TurnTaskTicket {
        self.running.fetch_add(1, Ordering::SeqCst);
        TurnTaskTicket { tasks: self.clone() }
    }

    /// 지금 돌고 있는 태스크 수
    pub fn running(&self) -> usize {
        self.running.load(Ordering::SeqCst)
    }

    /// 모두 끝나기를 `limit`까지 기다린다. 끝났으면 0, 상한이 지났으면 남은 수
    pub async fn wait_idle(&self, limit: Duration) -> usize {
        let deadline = tokio::time::Instant::now() + limit;
        loop {
            // 알림을 먼저 받아 두고 수를 읽는다: 읽은 뒤 깨우는 신호를 놓치지 않는다
            let notified = self.idle.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            let running = self.running();
            if running == 0 {
                return 0;
            }
            if tokio::time::timeout_at(deadline, notified).await.is_err() {
                return self.running();
            }
        }
    }
}

impl Drop for TurnTaskTicket {
    fn drop(&mut self) {
        if self.tasks.running.fetch_sub(1, Ordering::SeqCst) == 1 {
            self.tasks.idle.notify_waiters();
        }
    }
}
