//! 세션 표(`sessions.ts`의 `store.sessions`와 `archived`): 살아 있는 세션과 이전 프로세스가 남긴 보관 세션(ADR-254).
//!
//! 두 표는 `Map`처럼 넣은 순서를 지킨다(목록은 살아 있는 세션 다음에 보관 세션이고, 같은 `updatedAt`이면 이 순서가 남는다).

use bstudio_guard::js_json::JsValue;
use bstudio_session::SessionRecord;
use std::path::{Path, PathBuf};

use super::snapshot::SnapshotView;

/// 표의 세션 하나
pub struct Entry {
    id: String,
    /// 보관 세션을 읽어 온 폴더(`<root>/<항목 이름>`). 살아 있는 세션은 없다
    home: Option<PathBuf>,
    snapshot: JsValue,
    /// 살아 있는 세션은 `session.updatedAt`(글자), 보관 세션은 저장 파일의 `savedAt`(읽은 그대로. 글자가 아닐 수 있고, 없을 수 있다)
    updated_at: Option<JsValue>,
    record: SessionRecord,
    /// 보관 세션이 읽은 저장 상태에서 `history`를 뺀 것(`entry.data`). 뒤 조각(이어받기·지우기·저장)이 쓴다
    data: Option<JsValue>,
}

impl Entry {
    /// 살아 있는 세션. 스냅샷은 객체이고 `id`가 글자여야 한다
    pub fn live(snapshot: JsValue, record: SessionRecord, updated_at: String) -> Option<Self> {
        let id = SnapshotView::new(&snapshot)?.id()?.to_owned();
        Some(Self { id, home: None, snapshot, updated_at: Some(JsValue::Str(updated_at)), record, data: None })
    }

    pub(super) fn archived(id: String, home: PathBuf, snapshot: JsValue, data: JsValue, updated_at: Option<JsValue>, record: SessionRecord) -> Self {
        Self { id, home: Some(home), snapshot, updated_at, record, data: Some(data) }
    }

    pub fn id(&self) -> &str {
        &self.id
    }

    pub fn home(&self) -> Option<&Path> {
        self.home.as_deref()
    }

    pub fn snapshot(&self) -> &JsValue {
        &self.snapshot
    }

    /// 스냅샷의 보기. 표에 넣을 때 객체임을 확인했으므로 늘 있다
    pub fn view(&self) -> Option<SnapshotView<'_>> {
        SnapshotView::new(&self.snapshot)
    }

    pub fn updated_at(&self) -> Option<&JsValue> {
        self.updated_at.as_ref()
    }

    pub fn record(&self) -> &SessionRecord {
        &self.record
    }

    pub fn data(&self) -> Option<&JsValue> {
        self.data.as_ref()
    }
}

/// 세션 표. 아직 어디에도 연결하지 않았다(ADR-254)
#[derive(Default)]
pub struct Engine {
    live: Vec<Entry>,
    archived: Vec<Entry>,
}

impl Engine {
    pub fn new() -> Self {
        Self::default()
    }

    /// 살아 있는 세션을 넣는다. 같은 id가 이미 있으면 넣지 않고 `false`다(`createSession`의 "세션 id가 이미 쓰이고 있어" 검사)
    pub fn insert_live(&mut self, entry: Entry) -> bool {
        if self.contains(entry.id()) {
            return false;
        }
        self.live.push(entry);
        true
    }

    pub(super) fn insert_archived(&mut self, entry: Entry) {
        self.archived.push(entry);
    }

    /// `store.sessions.has(id) || archived.has(id)`
    pub fn contains(&self, id: &str) -> bool {
        self.get(id).is_some()
    }

    /// `store.sessions.get(id) ?? archived.get(id)`: 살아 있는 세션이 먼저다
    pub fn get(&self, id: &str) -> Option<&Entry> {
        self.live.iter().find(|entry| entry.id() == id).or_else(|| self.archived.iter().find(|entry| entry.id() == id))
    }

    /// 살아 있는 세션 다음에 보관 세션, 각각 넣은 순서
    pub fn entries(&self) -> impl Iterator<Item = &Entry> {
        self.live.iter().chain(self.archived.iter())
    }

    pub fn len(&self) -> usize {
        self.live.len() + self.archived.len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    pub fn archived_len(&self) -> usize {
        self.archived.len()
    }
}
