//! 엔진 어디서나 부르는 세션 효과 도우미(H6a-1, ADR-297): `notice` 이벤트 만들기·내기와 저장 예약.
//! 세션 만들기(`create_run`)·켜기(`boot_run`)·터미널 처리기(`terminal_hooks`)가 각자 조립하던 것을 한 곳으로 꺼냈다. 동작은 그대로다.
//!
//! 저장 예약(`schedulePersist`): Node는 500ms 모아 쓰고 실패해도 세션을 계속한다. 이 엔진은 바로 쓰고(블로킹 작업), 실패는 서버 로그에 남기고 세션을 계속한다(저장은 상태를 되돌리지 않는다).
//! 잠금: 저장은 `LiveBoot`의 `persist_lock` → 세션 표 순서다(`persist_now`). 이 모듈은 어느 잠금도 쥔 채 부르지 않는다.

use std::sync::Arc;

use jangseung_guard::js_json::{object, JsValue};
use jangseung_session::store::TempName;

use super::boot_run::LiveBoot;
use super::cleanup::iso_now;
use super::serve::{locked, Shared};

/// `{ type: 'notice', text, at }`(키 순서는 Node의 `emit(session, { type, text, at })`와 같다)
pub fn notice_event(text: &str, at: &str) -> JsValue {
    object(vec![("type", Some(JsValue::str("notice"))), ("text", Some(JsValue::str(text))), ("at", Some(JsValue::str(at)))])
}

/// 세션의 기록에 `notice`를 쌓고 듣는 쪽에 보낸다. 표에 세션이 없으면 아무것도 하지 않고 `Ok(false)`다(세션이 빠진 뒤의 늦은 알림). 기록에 쌓지 못하면 `Err`다
pub fn emit_notice(shared: &Shared, id: &str, text: &str) -> Result<bool, String> {
    let at = iso_now();
    let event = notice_event(text, &at);
    match locked(shared).entry_mut(id) {
        Some(entry) => entry.emit_event(&event, at).map(|()| true),
        None => Ok(false),
    }
}

/// 세션 저장 파일을 쓰도록 예약한다(`schedulePersist`). 실행 환경 안이면 블로킹 작업으로 띄워 그 작업을 돌려주고(시험이 끝을 기다린다),
/// 밖(시험의 동기 호출)이면 바로 쓰고 `None`이다. 쓰기 실패는 로그에 남긴다
pub fn schedule_persist(boot: &Arc<LiveBoot>, shared: &Shared, id: &str) -> Option<tokio::task::JoinHandle<()>> {
    let (boot, shared, id) = (boot.clone(), shared.clone(), id.to_owned());
    let work = move || {
        if let Err(reason) = boot.persist_now(&shared, &id, TempName::Random) {
            eprintln!("[b-studio] 세션 {id}의 상태를 저장하지 못했습니다: {reason}");
        }
    };
    match tokio::runtime::Handle::try_current() {
        Ok(runtime) => Some(runtime.spawn_blocking(work)),
        Err(_) => {
            work();
            None
        }
    }
}
