//! 체크포인트 뒤 병합 미리보기의 엔진 쪽 접착(`scheduleMergePreview`·`previewParty`·`forgetMergePreviewPeer`, H6d-3b, ADR-323).
//! 옛 TS는 `apps/studio/lib/server/sessions.ts`다. 계획(짝 고르기·기억·상한·알림 글·항목)은 `jangseung_io::merge_preview_plan`, 재생(git)은 `jangseung_io::merge_preview`다.
//!
//! **어디에도 잇지 않았다**: 새 체크포인트 뒤에 부르는 자리는 체크포인트를 만드는 쪽(H6d-2b)이고 연결은 H6e다. 시험이 [`spawn_merge_preview`]를 직접 부른다.
//! 이어 둔 것은 하나다: 멈추기([`super::stop_run`])가 [`forget_on_stop`]을 부른다(Node의 `stopSession`과 같은 자리). 지금은 어디서도 항목을 만들지 않아 아무 일도 하지 않지만, 항목을 만드는 쪽이 이어지는 날 멈춘 세션이 남지 않게 먼저 둔다.
//! 지우기(`deleteSession`)에 해당하는 길은 이 엔진에 없다(살아 있는 세션의 지우기는 501이고 "failed면 먼저 멈춤"은 멈추기를 부른다). 종료 정리(`cleanup`·`shutdown`)는 Node도 항목을 고치지 않는다.
//!
//! **기다리지 않는다**: [`spawn_merge_preview`]는 일을 따로 띄우고 바로 돌아온다. 체크포인트·게이트·세션 응답은 이 결과와 상관없다. 도는 사이 새 체크포인트가 생기면(다시 부르면) 끝난 뒤 한 번 더 돈다.
//! 어떤 실패도 세션에 번지지 않는다(서버 로그에만 남긴다): 한 번의 일이 패닉해도 "도는 중" 표시는 풀린다.
//!
//! Node와 다른 것:
//! ① "도는 중"·"한 번 더" 표시는 한 잠금 안에서 다룬다. Node는 한 스레드라 `while (again)` 검사와 `busy = false` 사이에 끼어드는 호출이 없지만, 여기서는 그 사이에 다른 스레드의 호출이 "한 번 더"만 세우고 돌아가면 요청이 사라진다.
//! ② `notifyAgentsChanged()`는 부르지 않는다. 이 엔진에는 그 소식 통로가 아직 없다(desk 갱신은 H6e에서 연결한다).
//! ③ 항목이 비면 스냅샷의 `mergePreview` 키를 지운다(Node는 `undefined`를 넣어 키가 남지만 JSON에는 나가지 않는다). 키가 다시 생기면 Node와 달리 객체 맨 끝에 놓인다(JSON 키 순서만 다르다).
//! ④ 스냅샷의 항목 가운데 모양이 맞지 않는 것은 읽지 않고 건너뛴다(그 세션의 다음 `set_entries`가 걸러진 목록으로 다시 쓴다).
//!
//! 잠금: 표 전체의 잠금(`locked(shared)`)은 짧게만 든다(재생·저장·알림을 하는 동안 들지 않는다). 항목을 쓴 뒤 저장 예약(`schedule_persist`)은 표 잠금을 놓은 뒤에 부른다.
//! 이 모듈의 "도는 중" 잠금은 잎이다(쥔 채 다른 잠금을 잡지 않는다).

use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::{Arc, Mutex, PoisonError};

use jangseung_guard::js_json::{object, JsValue};
use jangseung_io::merge_preview_plan::{entries_same, forget_peer, preview_after_checkpoint, Book, Detail, Entry, GitReplay, Head, Limiter, PreviewInput, PreviewParty, Replay, CONCURRENCY, PEER_LIMIT, TIMEOUT_MS};

use super::boot_run::LiveBoot;
use super::cleanup::iso_now;
use super::session_effects::{emit_notice, schedule_persist};
use super::serve::{locked, Shared};
use super::terminal_verification::session_repo;

/// 서버 전체가 나눠 쓰는 것: 재생한 쌍의 기억(`mergePreviewBook`)과 동시 재생 상한(`replayLimiter`). 세션마다가 아니라 서버마다 하나다
pub struct PreviewWorld {
    book: Book,
    limiter: Limiter,
}

impl PreviewWorld {
    pub fn new() -> Self {
        PreviewWorld { book: Book::new(), limiter: Limiter::new(CONCURRENCY) }
    }

    pub fn book(&self) -> &Book {
        &self.book
    }
}

impl Default for PreviewWorld {
    fn default() -> Self {
        Self::new()
    }
}

/// 체크포인트 저장이 병합 미리보기를 띄울 때 쓰는 것: 서버 전체의 기억·상한과 재생 방법(H6d-5, ADR-325). 저장 효과가 쥔다
#[derive(Clone)]
pub struct MergePreviewWire {
    pub world: Arc<PreviewWorld>,
    pub replay: Arc<dyn Replay>,
}

/// 세션 하나의 "도는 중"·"한 번 더" 표시(`session.mergePreviewBusy`·`mergePreviewAgain`). 메모리에만 있다
#[derive(Default)]
pub struct PreviewSlot {
    state: Mutex<SlotState>,
}

#[derive(Default)]
struct SlotState {
    busy: bool,
    again: bool,
}

impl PreviewSlot {
    /// 불린 쪽이 일을 시작해야 하면 `true`다. 이미 도는 중이면 "한 번 더"만 세우고 `false`다
    fn request(&self) -> bool {
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        if state.busy {
            state.again = true;
            return false;
        }
        state.busy = true;
        state.again = false;
        true
    }

    /// 한 번 돈 뒤 부른다. 한 번 더 돌아야 하면(세워졌고 종료 신호가 없다) 표시를 지우고 `true`, 아니면 "도는 중"을 풀고 `false`다. 검사와 풀기는 한 잠금 안이다(위 ①)
    fn again_or_release(&self, cancelled: bool) -> bool {
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        if state.again && !cancelled {
            state.again = false;
            true
        } else {
            state.busy = false;
            false
        }
    }

    /// 시험용: (도는 중, 한 번 더)
    pub fn flags(&self) -> (bool, bool) {
        let state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        (state.busy, state.again)
    }
}

// ───────────────────────── 세션 → 당사자 ─────────────────────────

/// 엔진 세션 표의 세션을 [`PreviewParty`]로 읽는다(옛 `previewParty(session)`). 이름·소유자·저장소 위치는 만들 때 한 번 읽고, 체크포인트·살아 있음·항목은 부를 때마다 표에서 읽는다
pub struct EnginePreviewParty {
    shared: Shared,
    boot: Arc<LiveBoot>,
    id: String,
    project_id: Option<String>,
    owner: Option<String>,
    label: Option<String>,
    git_dir: String,
}

impl EnginePreviewParty {
    /// 표에 있는 이 프로세스가 만든 세션만 만든다
    pub fn of(shared: &Shared, id: &str) -> Option<Self> {
        let table = locked(shared);
        let entry = table.get(id)?;
        let boot = entry.live_boot()?;
        let view = entry.view()?;
        let truthy_str = |value: Option<&JsValue>| value.filter(|value| value.truthy()).and_then(JsValue::as_str).map(str::to_owned);
        Some(EnginePreviewParty {
            shared: shared.clone(),
            id: id.to_owned(),
            project_id: view.project_id().and_then(JsValue::as_str).map(str::to_owned),
            owner: truthy_str(view.owner()),
            label: truthy_str(view.label()),
            git_dir: session_repo(boot.state_dir()).git_dir_path(),
            boot,
        })
    }
}

/// 살아 있는 세션 전부(`store.sessions`의 모든 세션을 `previewParty`로)
pub fn engine_parties(shared: &Shared) -> Vec<Arc<dyn PreviewParty>> {
    let ids: Vec<String> = locked(shared).entries().filter(|entry| entry.live_boot().is_some()).map(|entry| entry.id().to_owned()).collect();
    ids.iter().filter_map(|id| EnginePreviewParty::of(shared, id)).map(|party| Arc::new(party) as Arc<dyn PreviewParty>).collect()
}

fn entry_to_js(entry: &Entry) -> JsValue {
    let mut pairs: Vec<(&str, Option<JsValue>)> = vec![("peer", Some(JsValue::str(&entry.peer)))];
    if let Some(label) = &entry.peer_label {
        pairs.push(("peerLabel", Some(JsValue::str(label))));
    }
    pairs.push(("mine", Some(JsValue::str(&entry.mine))));
    pairs.push(("theirs", Some(JsValue::str(&entry.theirs))));
    pairs.push(("at", Some(JsValue::str(&entry.at))));
    pairs.push(("state", Some(JsValue::str(entry.state()))));
    match &entry.detail {
        Detail::Clean => {}
        Detail::Conflict { files, total } => {
            pairs.push(("files", Some(JsValue::Arr(files.iter().map(JsValue::str).collect()))));
            pairs.push(("total", Some(JsValue::Num(*total as f64))));
        }
        Detail::Unknown { reason } => pairs.push(("reason", Some(JsValue::str(reason)))),
    }
    object(pairs)
}

fn entry_from_js(value: &JsValue) -> Option<Entry> {
    let text = |key: &str| value.prop(key)?.as_str().map(str::to_owned);
    let detail = match value.prop("state")?.as_str()? {
        "clean" => Detail::Clean,
        "conflict" => {
            let JsValue::Arr(files) = value.prop("files")? else { return None };
            let files = files.iter().map(|file| file.as_str().map(str::to_owned)).collect::<Option<Vec<_>>>()?;
            let JsValue::Num(total) = value.prop("total")? else { return None };
            if !(total.is_finite() && *total >= 0.0 && total.fract() == 0.0) {
                return None;
            }
            Detail::Conflict { files, total: *total as usize }
        }
        "unknown" => Detail::Unknown { reason: text("reason")? },
        _ => return None,
    };
    let peer_label = match value.prop("peerLabel") {
        None => None,
        Some(label) => Some(label.as_str()?.to_owned()),
    };
    Some(Entry { peer: text("peer")?, peer_label, mine: text("mine")?, theirs: text("theirs")?, at: text("at")?, detail })
}

impl PreviewParty for EnginePreviewParty {
    fn id(&self) -> &str {
        &self.id
    }

    fn project_id(&self) -> Option<&str> {
        self.project_id.as_deref()
    }

    fn owner(&self) -> Option<&str> {
        self.owner.as_deref()
    }

    fn label(&self) -> Option<&str> {
        self.label.as_deref()
    }

    fn git_dir(&self) -> &str {
        &self.git_dir
    }

    /// `session.snapshot.checkpoints[0]`
    fn head(&self) -> Option<Head> {
        let table = locked(&self.shared);
        let snapshot = table.get(&self.id)?.snapshot();
        let JsValue::Arr(list) = snapshot.prop("checkpoints")? else { return None };
        let latest = list.first()?;
        Some(Head { sha: latest.prop("sha")?.as_str()?.to_owned(), at: latest.prop("createdAt").and_then(JsValue::as_str).unwrap_or("").to_owned() })
    }

    /// 멈추거나 지워졌거나 켜지 못한 세션은 비교하지 않고, 도는 사이 그렇게 되면 늦은 결과를 버린다
    fn alive(&self) -> bool {
        let table = locked(&self.shared);
        let Some(entry) = table.get(&self.id) else { return false };
        let same_session = entry.live_boot().is_some_and(|boot| Arc::ptr_eq(&boot, &self.boot));
        same_session && !self.boot.is_cancelled() && !matches!(entry.view().and_then(|view| view.status()).and_then(JsValue::as_str), Some("stopped" | "failed"))
    }

    fn entries(&self) -> Vec<Entry> {
        let table = locked(&self.shared);
        match table.get(&self.id).and_then(|entry| entry.snapshot().prop("mergePreview")) {
            Some(JsValue::Arr(list)) => list.iter().filter_map(entry_from_js).collect(),
            _ => Vec::new(),
        }
    }

    /// 바뀐 것이 없으면 아무것도 하지 않는다(시각만 바뀐 항목으로 저장을 되풀이하지 않는다). 바뀌었으면 스냅샷을 고치고 저장을 예약한다
    fn set_entries(&self, entries: Vec<Entry>) {
        {
            let mut table = locked(&self.shared);
            let Some(entry) = table.entry_mut(&self.id) else { return };
            let before: Vec<Entry> = match entry.snapshot().prop("mergePreview") {
                Some(JsValue::Arr(list)) => list.iter().filter_map(entry_from_js).collect(),
                _ => Vec::new(),
            };
            if entries_same(&before, &entries) {
                return;
            }
            if let JsValue::Obj(snapshot) = entry.snapshot_mut() {
                if entries.is_empty() {
                    snapshot.remove("mergePreview");
                } else {
                    snapshot.set("mergePreview", JsValue::Arr(entries.iter().map(entry_to_js).collect()));
                }
            }
        }
        schedule_persist(&self.boot, &self.shared, &self.id);
    }

    fn notice(&self, text: &str) {
        if let Err(reason) = emit_notice(&self.shared, &self.id, text) {
            eprintln!("[b-studio] 세션 {}의 알림을 기록하지 못했습니다: {reason}", self.id);
        }
    }
}

// ───────────────────────── 돌리기 ─────────────────────────

/// 새 체크포인트가 생긴 직후 병합 미리보기를 따로 띄우고 바로 돌아온다(`scheduleMergePreview`). 이미 도는 중이면 끝난 뒤 한 번 더 돌도록만 세우고 `None`이다.
/// 돌려준 작업은 시험이 끝을 기다리는 데만 쓴다. 한 번의 일이 패닉해도 로그만 남기고 "도는 중"은 풀린다
pub fn spawn_merge_preview(world: Arc<PreviewWorld>, replay: Arc<dyn Replay>, shared: Shared, boot: Arc<LiveBoot>, id: &str) -> Option<tokio::task::JoinHandle<()>> {
    if !boot.merge_preview_slot().request() {
        return None;
    }
    let id = id.to_owned();
    Some(tokio::spawn(async move {
        loop {
            let (world, replay, shared, id) = (world.clone(), replay.clone(), shared.clone(), id.clone());
            // 일마다 따로 띄워 패닉을 가둔다: 패닉하면 결과는 JoinHandle에만 남고 이 줄의 "도는 중" 풀기는 그대로 돈다
            let once = tokio::spawn(async move { preview_once(&world, replay.as_ref(), &shared, &id).await });
            if let Err(error) = once.await {
                eprintln!("[b-studio] 병합 미리 재생에 실패했습니다: {error}");
            }
            if !boot.merge_preview_slot().again_or_release(boot.is_cancelled()) {
                break;
            }
        }
    }))
}

/// 한 번의 재생(`previewAfterCheckpoint`에 이 세션과 모든 살아 있는 세션을 넘긴다)
async fn preview_once(world: &PreviewWorld, replay: &dyn Replay, shared: &Shared, id: &str) {
    let Some(me) = EnginePreviewParty::of(shared, id) else { return };
    let all = engine_parties(shared);
    preview_after_checkpoint(PreviewInput { me: &me, all: &all, book: &world.book, replay, limit: PEER_LIMIT, now: &iso_now, limiter: &world.limiter, alternatives: None }).await;
}

/// 진짜 재생(`git`)
pub fn git_replay(git_bin: &str) -> Arc<dyn Replay> {
    Arc::new(GitReplay { git_bin: git_bin.to_owned(), timeout_ms: TIMEOUT_MS })
}

// ───────────────────────── 멈출 때 ─────────────────────────

/// 멈추기가 부른다(`session.snapshot.mergePreview = undefined; forgetMergePreviewPeer(id)`): 이 세션의 표시를 지우고 다른 세션의 항목에서도 이 세션을 뺀다.
/// 도는 재생의 늦은 결과는 `alive()`가 버린다. 알림 기능이라 실패해도 멈추기를 막지 않는다: 패닉은 잡아 로그만 남긴다
pub(super) fn forget_on_stop(shared: &Shared, id: &str) {
    if let Some(entry) = locked(shared).entry_mut(id) {
        if let JsValue::Obj(snapshot) = entry.snapshot_mut() {
            snapshot.remove("mergePreview");
        }
    }
    forget_guarded(&engine_parties(shared), id);
}

/// [`forget_peer`]를 부르되 패닉은 잡아 로그만 남긴다
pub fn forget_guarded(parties: &[Arc<dyn PreviewParty>], id: &str) {
    if let Err(panic) = catch_unwind(AssertUnwindSafe(|| forget_peer(parties, id))) {
        let reason = panic.downcast_ref::<&str>().map(|text| (*text).to_owned()).or_else(|| panic.downcast_ref::<String>().cloned()).unwrap_or_else(|| "알 수 없는 패닉".to_owned());
        eprintln!("[b-studio] 병합 미리 재생 항목을 정리하지 못했습니다: {reason}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Panicking;

    impl PreviewParty for Panicking {
        fn id(&self) -> &str {
            "pppp0001"
        }
        fn project_id(&self) -> Option<&str> {
            None
        }
        fn owner(&self) -> Option<&str> {
            None
        }
        fn label(&self) -> Option<&str> {
            None
        }
        fn git_dir(&self) -> &str {
            ""
        }
        fn head(&self) -> Option<Head> {
            None
        }
        fn alive(&self) -> bool {
            true
        }
        fn entries(&self) -> Vec<Entry> {
            panic!("시험이 시킨 패닉")
        }
        fn set_entries(&self, _entries: Vec<Entry>) {}
        fn notice(&self, _text: &str) {}
    }

    #[test]
    fn 잊기_도중_패닉해도_멈추기로_번지지_않는다() {
        forget_guarded(&[Arc::new(Panicking) as Arc<dyn PreviewParty>], "other");
    }

    #[test]
    fn 도는_중_표시는_한_번_더를_세우고_종료_신호가_있으면_다시_돌지_않는다() {
        let slot = PreviewSlot::default();
        assert!(slot.request());
        assert!(!slot.request());
        assert_eq!(slot.flags(), (true, true));
        assert!(slot.again_or_release(false), "세워졌으면 한 번 더");
        assert_eq!(slot.flags(), (true, false));
        assert!(!slot.again_or_release(false));
        assert_eq!(slot.flags(), (false, false));
        assert!(slot.request());
        assert!(!slot.request());
        assert!(!slot.again_or_release(true), "종료 신호가 있으면 더 돌지 않고 푼다");
        assert_eq!(slot.flags().0, false);
        assert!(slot.request(), "풀린 뒤에는 다시 시작할 수 있다");
    }

    #[test]
    fn 항목은_쓴_그대로_읽힌다() {
        let entry = Entry { peer: "p".into(), peer_label: Some("이름".into()), mine: "m".into(), theirs: "t".into(), at: "2026-01-01T00:00:00.000Z".into(), detail: Detail::Conflict { files: vec!["a".into(), "b".into()], total: 7 } };
        assert_eq!(entry_from_js(&entry_to_js(&entry)), Some(entry.clone()));
        assert_eq!(jangseung_guard::js_json::stringify(&entry_to_js(&entry)), entry.to_json().to_string());
        let unknown = Entry { peer_label: None, detail: Detail::Unknown { reason: "r".into() }, ..entry };
        assert_eq!(jangseung_guard::js_json::stringify(&entry_to_js(&unknown)), unknown.to_json().to_string());
        assert_eq!(entry_from_js(&JsValue::str("x")), None);
    }
}
