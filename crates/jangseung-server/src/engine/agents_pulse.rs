//! 에이전트 목록이 바뀌었을 수 있다는 신호(`apps/studio/lib/server/agents-pulse.ts`의 `notifyAgentsChanged`, #923, ADR-341).
//! 세션 이벤트·훅·터미널 표시가 바뀌는 자리에서 부르고, 목록 통로(`GET /api/agents/stream`)가 듣고 목록을 다시 계산한다.
//! 무엇이 바뀌었는지는 싣지 않는다: 받는 쪽이 목록을 다시 만들어 앞과 견준다. 듣는 쪽이 없으면 아무 일도 하지 않는다.
//!
//! **화면용 신호다. 막는 쪽도 여는 쪽도 아니다.** 신호를 놓쳐도 통로는 5초마다 다시 본다. Node처럼 프로세스에 하나다.

use std::sync::OnceLock;

use tokio::sync::watch;

fn sender() -> &'static watch::Sender<u64> {
    static PULSE: OnceLock<watch::Sender<u64>> = OnceLock::new();
    PULSE.get_or_init(|| watch::channel(0).0)
}

/// 목록이 바뀌었을 수 있다. 듣는 쪽이 없어도 된다
pub fn notify() {
    sender().send_modify(|count| *count = count.wrapping_add(1));
}

/// 신호를 듣는다. 받은 쪽은 `changed()`로 기다린다(여러 번 와도 한 번으로 모인다)
pub fn subscribe() -> watch::Receiver<u64> {
    sender().subscribe()
}
