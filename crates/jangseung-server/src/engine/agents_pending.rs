//! desk 사이드바가 세션마다 보이는 "바뀐 파일 수"의 기억(`apps/studio/lib/server/session-pending-count.ts`·`sessions.ts`의 `pendingFilesCache`, #1675, ADR-341).
//! 세션 목록은 에이전트가 일하는 동안 자주 다시 만들어지는데, 그때마다 세션마다 git을 부르면 세션이 많을수록 비싸다. 그래서 값을 5초 동안 기억하고,
//! 읽기는 동시에 2개까지만 돌리며, 목록을 만드는 쪽은 기다리지 않는다(`get`은 늘 바로 답한다: 기억한 값, 없으면 모름).
//!
//! **화면용 값이다. 막는 쪽도 여는 쪽도 아니다.** 틀리는 방향은 "모름"이다: 읽지 못했거나 모른다고 답한 읽기는 0이 아니라 `None`이고, 앞서 알던 값도 낡았으므로 버린다.
//! 값이 바뀔 때만 목록을 다시 만들게 알린다(같은 값에 알리면 알림이 읽기를 부르고 읽기가 알림을 부르는 고리가 된다).
//!
//! 옮기지 않은 것: `invalidate`·`refresh`(체크포인트 기준이 바뀌었을 때 기억을 바로 버리는 길). 이 엔진은 체크포인트를 남긴 뒤 기억을 버리지 않으므로 값이 최대 5초 낡을 수 있다(그 뒤 다시 읽는다).
//! 멈춘 세션은 읽지 않는다(`session.stop.signal.aborted`).

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use jangseung_guard::js_json::JsValue;

use super::serve::{locked, Shared};
use super::terminal_verification::session_repo;

/// 한 번 읽은 값을 쓰는 시간
const TTL: Duration = Duration::from_secs(5);
/// 동시에 읽는 수
const CONCURRENCY: usize = 2;
/// 이 배수만큼 오래 부르지 않은 세션의 기억은 지운다
const FORGET_AFTER_TTLS: u32 = 60;

#[derive(Default)]
struct Slot {
    value: Option<u64>,
    read_at: Option<Instant>,
    asked_at: Option<Instant>,
}

#[derive(Default)]
struct Inner {
    slots: HashMap<String, Slot>,
    queue: VecDeque<String>,
    running: HashSet<String>,
}

#[derive(Default)]
pub struct PendingFiles {
    inner: Mutex<Inner>,
}

/// 코드 화면에서 빼는 경로(`isDeniedPath`, 거부 목록이라 넓게). 구간 하나라도 생성물 폴더·`.env` 계열·작업 공간이 숨기는 이름·릴레이 임시 이름이면 뺀다
pub fn is_denied_path(file: &str) -> bool {
    const GENERATED: [&str; 7] = [".git", "node_modules", ".next", "build", ".gradle", ".venv", "__pycache__"];
    const RELAY_PREFIX: &str = ".b-studio-relay-";
    file.split(['\\', '/']).any(|segment| {
        // `/^\.env(\..*)?$/`: `.`은 줄 끝 글자를 건너뛰지 못한다
        let env_name = segment == ".env" || segment.strip_prefix(".env.").is_some_and(|rest| !rest.contains(['\n', '\r', '\u{2028}', '\u{2029}']));
        GENERATED.contains(&segment) || env_name || jangseung_guard::workspace_guard::is_denied(segment) || segment.contains(RELAY_PREFIX)
    })
}

impl PendingFiles {
    /// 기억한 값(없거나 모르면 `None`). 낡았으면 뒤에서 다시 읽게 예약한다. tokio 실행 안에서 불러야 한다
    pub fn get(self: &Arc<Self>, id: &str, shared: &Shared) -> Option<u64> {
        let now = Instant::now();
        let (value, spawn) = {
            let mut inner = self.inner.lock().unwrap_or_else(PoisonError::into_inner);
            let stale: Vec<String> = inner
                .slots
                .iter()
                .filter(|(key, slot)| slot.asked_at.is_some_and(|at| now.duration_since(at) > TTL * FORGET_AFTER_TTLS) && !inner.running.contains(*key) && !inner.queue.contains(key))
                .map(|(key, _)| key.clone())
                .collect();
            for key in stale {
                inner.slots.remove(&key);
            }
            let slot = inner.slots.entry(id.to_owned()).or_default();
            slot.asked_at = Some(now);
            let value = slot.value;
            let due = slot.read_at.is_none_or(|at| now.duration_since(at) >= TTL);
            if due && !inner.running.contains(id) && !inner.queue.iter().any(|queued| queued == id) {
                inner.queue.push_back(id.to_owned());
            }
            (value, true)
        };
        if spawn {
            self.drain(shared);
        }
        value
    }

    /// 읽을 차례가 있고 자리가 있으면 읽기를 띄운다
    fn drain(self: &Arc<Self>, shared: &Shared) {
        loop {
            let id = {
                let mut inner = self.inner.lock().unwrap_or_else(PoisonError::into_inner);
                if inner.running.len() >= CONCURRENCY {
                    return;
                }
                let Some(id) = inner.queue.pop_front() else { return };
                inner.running.insert(id.clone());
                id
            };
            let (this, shared) = (self.clone(), shared.clone());
            tokio::spawn(async move {
                let read = read_one(&shared, &id).await;
                // 읽기가 패닉해도 차례를 풀어야 한다: 여기까지 오면 값은 모름이다
                this.finish(&id, read);
                this.drain(&shared);
            });
        }
    }

    fn finish(&self, id: &str, value: Option<u64>) {
        let changed = {
            let mut inner = self.inner.lock().unwrap_or_else(PoisonError::into_inner);
            inner.running.remove(id);
            match inner.slots.get_mut(id) {
                Some(slot) => {
                    let before = slot.value;
                    slot.value = value;
                    slot.read_at = Some(Instant::now());
                    before != value
                }
                None => false,
            }
        };
        if changed {
            super::agents_pulse::notify();
        }
    }
}

/// `read`: 멈춘 세션·없는 세션은 모름이다. 읽지 못해도 모름이다(0이 아니다)
async fn read_one(shared: &Shared, id: &str) -> Option<u64> {
    let state_dir = {
        let table = locked(shared);
        let entry = table.get(id)?;
        let boot = entry.live_boot()?;
        if boot.is_cancelled() {
            return None;
        }
        boot.state_dir().to_owned()
    };
    let mut repo = session_repo(&state_dir);
    let changes = jangseung_io::checkpoint_changes::pending_changes(&mut repo).await.ok()?;
    Some(changes.iter().filter(|change| !is_denied_path(&change.file)).count() as u64)
}

/// 목록이 읽는 쪽에서 `JsValue`로 쓴다
pub fn to_value(count: u64) -> JsValue {
    JsValue::Num(count as f64)
}
