//! 병합 미리보기의 계획(짝 고르기·결과 기억·동시 상한·알림 글·항목 만들기·글 정리, H6d-3b, ADR-323). 옛 TS는 `apps/studio/lib/server/merge-preview.ts`(ADR-267)다.
//! 재생(git)은 [`crate::merge_preview::merge_preview`]가 한다(세션 저장소에서 git을 돌리지 않고 임시 bare 저장소 + 읽기 전용 객체 연결, 그대로 쓴다). 이 모듈은 **누구와 재생할지 고르고 결과를 세션에 싣는 일**만 한다.
//! 엔진 쪽 접착(세션 표에서 [`PreviewParty`]를 만들고 기다리지 않고 돌리기)은 `jangseung-server`의 `engine::merge_preview_run`이다.
//!
//! **알림만 한다**(막는 검사 아님): 게이트 판정·체크포인트·완료의 뜻은 이 결과로 바뀌지 않는다. 확인하지 못한 것(git 실패·시간 초과·상한 초과)은 `Unknown`이고 "충돌 없음"으로 세지 않는다.
//! 틀리는 방향은 "알림이 없는 쪽"이다: 대체 관계 조회가 실패하면 짝을 짓지 않고, 재생하는 사이 상태가 바뀌었으면 늦은 결과를 버린다.
//!
//! **글 거르기는 옛 TS와 같은 규칙이다**(넓히거나 좁히지 않는다): [`plain_text`]는 에이전트가 쓴 글(파일 이름)과 사람이 붙인 글(세션 이름)이 알림·스냅샷·SSE로 나가기 전에
//! C0·DEL·C1, 너비 없는 글자·방향 표시(U+200B–200F), 줄·문단 구분과 bidi 제어(U+2028–202E), 단어 결합·보이지 않는 연산자·bidi 격리(U+2060–2069), BOM을 `?`로 바꾸고 200 UTF-16 코드 단위로 줄인다.
//! 시험이 **모든 코드 포인트**를 옛 TS 결과와 견준다(규칙 목록을 따로 베끼지 않는다).
//!
//! Node와 일부러 다른 것:
//! ① 길이를 UTF-16 코드 단위로 센다(옛 `String.length`·`slice`와 같다). 서로게이트 쌍의 가운데를 자르면 옛 TS는 짝 없는 서로게이트를 남기지만 Rust 문자열에는 없어 그 자리는 U+FFFD다(벡터에는 넣지 않고 Rust 시험이 고정한다).
//! ② 체크포인트 시각(`at`)은 `toISOString` 꼴(`YYYY-MM-DDTHH:mm:ss.sssZ`)만 읽는다. 읽지 못한 시각은 **가장 오래된 것**으로 센다(옛 `Date.parse`는 NaN이 되어 비교가 id 순서로 떨어지는데, 그 비교는 전순서가 아니라 Rust 정렬이 패닉할 수 있다).
//! ③ 같은 시각끼리의 id 순서는 바이트 순서다(옛 `localeCompare`). 세션 id는 소문자 영숫자라 같다.
//! ④ 옛 코드는 한 스레드라 `peer.head()!`가 늘 있다. 여기서는 다른 스레드가 그 사이 지웠을 수 있어 없으면 그 상대를 건너뛴다(싣지 않는다: 알림이 없는 쪽).

use std::collections::{HashMap, HashSet, VecDeque};
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex, PoisonError};

use jangseung_guard::js;
use serde_json::{json, Map, Value};
use tokio::sync::Semaphore;

use crate::checkpoint_remote::parse_iso_ms;
use crate::merge_preview::{MergePreview, Side};

pub type BoxFut<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// 재생 결과(재생 부품의 [`MergePreview`]와 같다)
pub type ReplayResult = MergePreview;

/// 한 번에 재생하는 상대 세션 수의 상한. 넘은 만큼은 재생하지 않고 `Unknown`으로 남긴다
pub const PEER_LIMIT: usize = 8;
/// 재생 하나의 시간 상한(ms). git 호출 전체에 건다
pub const TIMEOUT_MS: u64 = 15_000;
/// 서버 전체에서 동시에 도는 재생 수의 상한. 세션마다만 직렬화하면 세션 수만큼 git이 동시에 돈다
pub const CONCURRENCY: usize = 2;
/// 결과를 기억하는 쌍의 수(오래된 것부터 버린다). 알린 쌍 기록은 이것의 4배다
pub const BOOK_LIMIT: usize = 1_000;
/// 알림·스냅샷에 싣는 글의 길이 상한(UTF-16 코드 단위)
pub const PLAIN_TEXT_MAX: usize = 200;
/// 충돌 알림에 이름을 늘어놓는 파일 수
const NOTICE_FILES: usize = 5;

// ───────────────────────── 글 정리 ─────────────────────────

/// 옛 `UNSAFE_TEXT`(U+0000–001F, 007F–009F, 200B–200F, 2028–202E, 2060–2069, FEFF)
fn is_unsafe(c: char) -> bool {
    matches!(c, '\u{0000}'..='\u{001f}' | '\u{007f}'..='\u{009f}' | '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2060}'..='\u{2069}' | '\u{feff}')
}

/// 옛 `plainText`: 제어·형식 문자를 `?`로 바꾸고 200 UTF-16 코드 단위를 넘으면 자르고 `…`을 붙인다
pub fn plain_text(text: &str) -> String {
    let clean: String = text.chars().map(|c| if is_unsafe(c) { '?' } else { c }).collect();
    if js::utf16_len(&clean) > PLAIN_TEXT_MAX {
        format!("{}…", js::truncate_utf16(&clean, PLAIN_TEXT_MAX))
    } else {
        clean
    }
}

// ───────────────────────── 항목 ─────────────────────────

/// 스냅샷 `mergePreview`의 항목 하나(`MergePreviewEntry`)
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Entry {
    /// 상대 세션 id
    pub peer: String,
    /// 상대 세션에 사람이 붙인 이름(정리한 값)
    pub peer_label: Option<String>,
    /// 이 세션의 체크포인트 sha(재생한 것)
    pub mine: String,
    /// 상대 세션의 체크포인트 sha(재생한 것)
    pub theirs: String,
    pub at: String,
    pub detail: Detail,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Detail {
    Clean,
    /// 충돌한 파일 이름(정리한 값, 최대 50개)과 충돌한 파일 수
    Conflict { files: Vec<String>, total: usize },
    /// 확인하지 못한 까닭(정리한 값)
    Unknown { reason: String },
}

impl Entry {
    pub fn state(&self) -> &'static str {
        match self.detail {
            Detail::Clean => "clean",
            Detail::Conflict { .. } => "conflict",
            Detail::Unknown { .. } => "unknown",
        }
    }

    /// `JSON.stringify(entry)`와 같은 키 순서: peer, peerLabel?, mine, theirs, at, state, files·total 또는 reason
    pub fn to_json(&self) -> Value {
        let mut out = Map::new();
        out.insert("peer".into(), json!(self.peer));
        if let Some(label) = &self.peer_label {
            out.insert("peerLabel".into(), json!(label));
        }
        out.insert("mine".into(), json!(self.mine));
        out.insert("theirs".into(), json!(self.theirs));
        out.insert("at".into(), json!(self.at));
        out.insert("state".into(), json!(self.state()));
        match &self.detail {
            Detail::Clean => {}
            Detail::Conflict { files, total } => {
                out.insert("files".into(), json!(files));
                out.insert("total".into(), json!(total));
            }
            Detail::Unknown { reason } => {
                out.insert("reason".into(), json!(reason));
            }
        }
        Value::Object(out)
    }

    /// 읽는다. 모양이 맞지 않으면 `None`이다(엉뚱한 항목을 읽어 낸 것으로 만들지 않는다)
    pub fn from_json(value: &Value) -> Option<Entry> {
        let text = |key: &str| value.get(key)?.as_str().map(str::to_owned);
        let detail = match value.get("state")?.as_str()? {
            "clean" => Detail::Clean,
            "conflict" => {
                let files = value.get("files")?.as_array()?.iter().map(|file| file.as_str().map(str::to_owned)).collect::<Option<Vec<_>>>()?;
                Detail::Conflict { files, total: usize::try_from(value.get("total")?.as_u64()?).ok()? }
            }
            "unknown" => Detail::Unknown { reason: text("reason")? },
            _ => return None,
        };
        let peer_label = match value.get("peerLabel") {
            None => None,
            Some(label) => Some(label.as_str()?.to_owned()),
        };
        Some(Entry { peer: text("peer")?, peer_label, mine: text("mine")?, theirs: text("theirs")?, at: text("at")?, detail })
    }
}

/// 옛 `setEntries`가 "같다"고 보는 것: `at`과 `files`는 보지 않는다(시각만 바뀐 항목으로 저장·알림을 되풀이하지 않는다)
pub fn entries_same(a: &[Entry], b: &[Entry]) -> bool {
    fn key(entry: &Entry) -> (&str, &str, &str, &str, Option<usize>, Option<&str>, Option<&str>) {
        let (total, reason) = match &entry.detail {
            Detail::Clean => (None, None),
            Detail::Conflict { total, .. } => (Some(*total), None),
            Detail::Unknown { reason } => (None, Some(reason.as_str())),
        };
        (&entry.peer, &entry.mine, &entry.theirs, entry.state(), total, reason, entry.peer_label.as_deref())
    }
    a.len() == b.len() && a.iter().zip(b).all(|(x, y)| key(x) == key(y))
}

/// 옛 `entryOf(peer, mine, theirs, result, at)`: 항목은 JSON·`/api/agents`·SSE로 나가므로 이름은 정리한 값만 싣는다
pub fn entry_of(peer: &dyn PreviewParty, mine: &str, theirs: &str, result: &ReplayResult, at: &str) -> Entry {
    let peer_label = peer.label().filter(|label| !label.is_empty()).map(plain_text);
    let detail = match result {
        MergePreview::Clean => Detail::Clean,
        MergePreview::Conflict { files, total } => Detail::Conflict { files: files.iter().map(|file| plain_text(file)).collect(), total: *total },
        MergePreview::Unknown { reason } => Detail::Unknown { reason: plain_text(reason) },
    };
    Entry { peer: peer.id().to_owned(), peer_label, mine: mine.to_owned(), theirs: theirs.to_owned(), at: at.to_owned(), detail }
}

// ───────────────────────── 기억 ─────────────────────────

/// 재생한 쌍과 이미 알린 쌍의 기억(`MergePreviewBook`). 쌍은 두 체크포인트 sha(순서 없음)다: 같은 쌍은 다시 재생하지도 다시 알리지도 않고, 어느 쪽이든 새 체크포인트가 생기면 새 쌍이라 다시 본다.
/// 확인하지 못한 결과(`Unknown`)는 기억하지 않아 다음에 다시 재생한다. 잠금은 잎이다(쥔 채 다른 잠금을 잡지 않는다)
#[derive(Default)]
pub struct Book {
    inner: Mutex<BookInner>,
}

#[derive(Default)]
struct BookInner {
    results: HashMap<String, ReplayResult>,
    result_order: VecDeque<String>,
    told: HashSet<String>,
    told_order: VecDeque<String>,
}

impl Book {
    pub fn new() -> Self {
        Self::default()
    }

    /// 옛 `pairKey`: 두 글을 UTF-16 코드 단위 순서(JS 문자열 비교)로 놓고 `:`으로 잇는다
    pub fn pair_key(a: &str, b: &str) -> String {
        if js::cmp_utf16(a, b).is_lt() {
            format!("{a}:{b}")
        } else {
            format!("{b}:{a}")
        }
    }

    pub fn result(&self, key: &str) -> Option<ReplayResult> {
        self.lock().results.get(key).cloned()
    }

    /// 확인하지 못한 결과는 기억하지 않는다. 다시 기억하면 가장 새것이 된다. 상한([`BOOK_LIMIT`])을 넘으면 오래된 것부터 버린다
    pub fn remember(&self, key: &str, result: &ReplayResult) {
        if matches!(result, MergePreview::Unknown { .. }) {
            return;
        }
        let mut inner = self.lock();
        if inner.results.remove(key).is_some() {
            inner.result_order.retain(|existing| existing != key);
        }
        inner.results.insert(key.to_owned(), result.clone());
        inner.result_order.push_back(key.to_owned());
        while inner.results.len() > BOOK_LIMIT {
            let Some(oldest) = inner.result_order.pop_front() else { break };
            inner.results.remove(&oldest);
        }
    }

    /// 처음 알리는 것이면 `true`다. 알렸다고 적는다(상한은 [`BOOK_LIMIT`]의 4배)
    pub fn tell(&self, key: &str) -> bool {
        let mut inner = self.lock();
        if !inner.told.insert(key.to_owned()) {
            return false;
        }
        inner.told_order.push_back(key.to_owned());
        while inner.told.len() > BOOK_LIMIT * 4 {
            let Some(oldest) = inner.told_order.pop_front() else { break };
            inner.told.remove(&oldest);
        }
        true
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, BookInner> {
        self.inner.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

// ───────────────────────── 세션과 재생 ─────────────────────────

/// 한 세션의 지금 최신 체크포인트
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Head {
    pub sha: String,
    /// 체크포인트를 만든 시각(`createdAt`, ISO)
    pub at: String,
}

/// 재생에 필요한 세션 쪽의 것(옛 `PreviewParty`). 읽는 값은 부를 때마다 지금 값이다(재생하는 사이 바뀔 수 있다)
pub trait PreviewParty: Send + Sync {
    fn id(&self) -> &str;
    fn project_id(&self) -> Option<&str>;
    /// 세션을 만든 사람(인증을 켠 서버). 없으면 인증을 끈 모드다. 같을 때(둘 다 없음 포함)만 짝을 짓는다: 다른 사용자의 세션에 알림·표시를 쓰지 않는다
    fn owner(&self) -> Option<&str>;
    /// 사람이 붙인 이름. 없으면 id를 보인다
    fn label(&self) -> Option<&str>;
    /// 체크포인트 저장소의 git 디렉터리(절대 경로)
    fn git_dir(&self) -> &str;
    /// 지금 최신 체크포인트. 없으면 비교하지 않는다
    fn head(&self) -> Option<Head>;
    /// 멈추지도 지워지지도 않았다
    fn alive(&self) -> bool;
    fn entries(&self) -> Vec<Entry>;
    fn set_entries(&self, entries: Vec<Entry>);
    fn notice(&self, text: &str);
}

/// 두 세션의 병합을 재생한다. 진짜는 [`GitReplay`], 시험은 가짜다
pub trait Replay: Send + Sync {
    fn replay<'a>(&'a self, a: Side<'a>, b: Side<'a>) -> BoxFut<'a, ReplayResult>;
}

/// [`crate::merge_preview::merge_preview`]로 재생한다
pub struct GitReplay {
    pub git_bin: String,
    pub timeout_ms: u64,
}

impl Replay for GitReplay {
    fn replay<'a>(&'a self, a: Side<'a>, b: Side<'a>) -> BoxFut<'a, ReplayResult> {
        Box::pin(async move { crate::merge_preview::merge_preview(&self.git_bin, &a, &b, self.timeout_ms).await })
    }
}

/// 동시에 `max`개까지만 돌리는 줄. 먼저 온 순서로 자리를 받는다. 자리를 쥔 일이 끝나거나 패닉하거나 버려져도 자리가 돌아온다
#[derive(Clone)]
pub struct Limiter(Arc<Semaphore>);

impl Limiter {
    pub fn new(max: usize) -> Self {
        Limiter(Arc::new(Semaphore::new(max)))
    }

    /// 자리를 받는다. 돌려준 값을 놓으면 자리가 돌아간다
    pub async fn acquire(&self) -> tokio::sync::OwnedSemaphorePermit {
        // 이 줄은 닫는 곳이 없다(닫혀야 오류가 난다)
        match self.0.clone().acquire_owned().await {
            Ok(permit) => permit,
            Err(_) => unreachable!("병합 미리보기 줄은 닫지 않는다"),
        }
    }
}

/// 서로 대체하는 세션인가(같은 Fleet의 후보들)를 묻는 조회. 오류면 짝을 짓지 않는다. 엔진에는 Fleet이 없어 비어 있다
pub type Alternatives<'a> = Option<&'a (dyn Fn(&str, &str) -> Result<bool, String> + Sync)>;

fn are_alternatives(lookup: Alternatives<'_>, a: &str, b: &str) -> bool {
    let Some(lookup) = lookup else { return false };
    match lookup(a, b) {
        Ok(answer) => answer,
        Err(reason) => {
            eprintln!("[b-studio] 병합 미리 재생의 대체 관계 조회가 실패해 짝을 짓지 않았습니다 {reason}");
            true
        }
    }
}

// ───────────────────────── 글 ─────────────────────────

fn describe(party: &dyn PreviewParty) -> String {
    let label = party.label().map(js::trim).filter(|label| !label.is_empty());
    plain_text(label.unwrap_or_else(|| party.id()))
}

fn conflict_text(other: &dyn PreviewParty, files: &[String], total: usize) -> String {
    let shown = files.iter().take(NOTICE_FILES).map(|file| plain_text(file)).collect::<Vec<_>>().join(", ");
    let more = if total > NOTICE_FILES { format!(" 외 {}개", total - NOTICE_FILES) } else { String::new() };
    format!("세션 {}의 최신 체크포인트와 합치면 충돌하는 것으로 보입니다({total}개 파일: {shown}{more}). 미리 재생한 추정이며 아무것도 바꾸지 않았습니다", describe(other))
}

fn unknown_text(other: &dyn PreviewParty, reason: &str) -> String {
    format!("세션 {}와 합치면 충돌하는지 확인하지 못했습니다(충돌 없음이 아닙니다): {}", describe(other), plain_text(reason))
}

fn limit_reason(limit: usize) -> String {
    format!("한 번에 확인하는 세션 수({limit}개)를 넘어 재생하지 않았습니다")
}

fn clean_text(other: &dyn PreviewParty) -> String {
    format!("세션 {}와 합쳐도 이제 충돌하지 않습니다", describe(other))
}

// ───────────────────────── 짝 고르기와 재생 ─────────────────────────

/// `at`을 밀리초로. 읽지 못하면 가장 오래된 것으로 센다(위 ②)
fn at_ms(head: &Head) -> i64 {
    parse_iso_ms(&head.at).unwrap_or(i64::MIN)
}

pub struct PreviewInput<'a> {
    pub me: &'a dyn PreviewParty,
    pub all: &'a [Arc<dyn PreviewParty>],
    pub book: &'a Book,
    pub replay: &'a dyn Replay,
    /// 한 번에 재생하는 상대 수의 상한([`PEER_LIMIT`])
    pub limit: usize,
    pub now: &'a (dyn Fn() -> String + Sync),
    pub limiter: &'a Limiter,
    pub alternatives: Alternatives<'a>,
}

/// 같은 프로젝트·같은 소유자의 다른 살아 있는 세션(최신 체크포인트가 있는 것만, 서로 대체하는 것은 뺀다)을 가장 최근에 체크포인트를 남긴 순서로 고른다.
/// 검사 순서는 옛 코드와 같다(대체 관계 조회는 앞의 검사를 모두 통과한 상대에게만 부른다)
pub fn pick_peers(me: &dyn PreviewParty, all: &[Arc<dyn PreviewParty>], alternatives: Alternatives<'_>) -> Vec<Arc<dyn PreviewParty>> {
    let mut peers: Vec<(i64, Arc<dyn PreviewParty>)> = Vec::new();
    for party in all {
        let party_ref: &dyn PreviewParty = party.as_ref();
        if party_ref.id() == me.id() || party_ref.project_id() != me.project_id() || party_ref.owner() != me.owner() || are_alternatives(alternatives, me.id(), party_ref.id()) || !party_ref.alive() {
            continue;
        }
        let Some(head) = party_ref.head() else { continue };
        peers.push((at_ms(&head), party.clone()));
    }
    peers.sort_by(|(x_at, x), (y_at, y)| y_at.cmp(x_at).then_with(|| x.id().as_bytes().cmp(y.id().as_bytes())));
    peers.into_iter().map(|(_, party)| party).collect()
}

/// `me`에 새 체크포인트가 생긴 직후 부른다. 같은 프로젝트의 다른 살아 있는 세션 최대 `limit`개와 재생하고, 넘는 상대는 `Unknown`으로 남긴다.
/// 결과는 양쪽 세션의 항목에 싣고 충돌이 처음 알려질 때 양쪽에 알림을 낸다. 재생이 도는 사이 어느 쪽이든 멈췄거나 새 체크포인트가 생겼으면 그 상대의 늦은 결과는 버린다(새 체크포인트가 다시 부른다)
pub async fn preview_after_checkpoint(input: PreviewInput<'_>) {
    let PreviewInput { me, all, book, replay, limit, now, limiter, alternatives } = input;
    let Some(start) = me.head() else { return };
    if !me.alive() {
        return;
    }
    let peers = pick_peers(me, all, alternatives);

    let mut mine_entries: Vec<Entry> = Vec::new();
    let mut overflow = 0usize;
    for (index, peer) in peers.iter().enumerate() {
        let peer: &dyn PreviewParty = peer.as_ref();
        let Some(theirs_start) = peer.head() else { continue };
        let key = Book::pair_key(&start.sha, &theirs_start.sha);
        let result = if index >= limit {
            MergePreview::Unknown { reason: limit_reason(limit) }
        } else {
            let result = match book.result(&key) {
                Some(cached) => cached,
                None => {
                    // 전역 상한에서 기다리는 동안 상태가 바뀔 수 있다. 자리를 받은 뒤 다시 보고, 바뀌었으면 돌리지 않는다(아래 늦은 결과 확인이 버린다)
                    let _slot = limiter.acquire().await;
                    let unchanged = me.alive() && me.head().is_some_and(|head| head.sha == start.sha) && peer.alive() && peer.head().is_some_and(|head| head.sha == theirs_start.sha);
                    if !unchanged {
                        if !me.alive() || me.head().is_none_or(|head| head.sha != start.sha) {
                            return;
                        }
                        continue;
                    }
                    replay.replay(Side { git_dir: me.git_dir(), head: &start.sha }, Side { git_dir: peer.git_dir(), head: &theirs_start.sha }).await
                }
            };
            book.remember(&key, &result);
            result
        };
        // 늦은 결과: 재생하는 사이 어느 쪽이든 멈췄거나 최신 체크포인트가 바뀌었으면 싣지 않는다
        if !me.alive() || me.head().is_none_or(|head| head.sha != start.sha) {
            return;
        }
        if !peer.alive() || peer.head().is_none_or(|head| head.sha != theirs_start.sha) {
            continue;
        }
        let at = now();
        mine_entries.push(entry_of(peer, &start.sha, &theirs_start.sha, &result, &at));
        // 옛 `peer.entries().find((entry) => entry.peer === me.id)`: 처음 맞는 항목만 본다
        let previous_conflict = peer.entries().iter().find(|entry| entry.peer == me.id()).is_some_and(|entry| matches!(entry.detail, Detail::Conflict { .. }));
        let theirs = entry_of(me, &theirs_start.sha, &start.sha, &result, &at);
        let mut peer_entries: Vec<Entry> = peer.entries().into_iter().filter(|entry| entry.peer != me.id()).collect();
        peer_entries.push(theirs);
        peer.set_entries(peer_entries);
        if index >= limit {
            overflow += 1;
            continue;
        }
        match &result {
            MergePreview::Conflict { files, total } if book.tell(&format!("{key}:conflict")) => {
                me.notice(&conflict_text(peer, files, *total));
                peer.notice(&conflict_text(me, files, *total));
            }
            MergePreview::Unknown { reason } if book.tell(&unknown_key(me.id(), peer.id(), reason)) => {
                // 확인하지 못한 것은 재생을 시작한 쪽에만 알린다(상대 세션의 대화를 확인 못 한 일로 채우지 않는다). 상대 쪽은 스냅샷 표시에 있다.
                // 같은 두 세션이 같은 까닭으로 계속 모를 때는 체크포인트마다 알리지 않는다(까닭이 바뀌면 다시 알린다)
                me.notice(&unknown_text(peer, reason));
            }
            MergePreview::Clean if previous_conflict && book.tell(&format!("{key}:clean")) => {
                me.notice(&clean_text(peer));
                peer.notice(&clean_text(me));
            }
            _ => {}
        }
    }
    if overflow > 0 && book.tell(&format!("{}:{}:limit", me.id(), start.sha)) {
        me.notice(&format!("같은 프로젝트의 다른 세션 {}개 가운데 {overflow}개는 {}. 충돌 없음이 아니라 모름으로 표시했습니다", peers.len(), limit_reason(limit)));
    }
    // 이 세션이 가진 항목은 이번에 본 상대들로 다시 만든다(사라진 세션의 항목은 떨어진다). 재생이 끝난 뒤의 상태를 한 번에 바꾼다
    if me.alive() && me.head().is_some_and(|head| head.sha == start.sha) {
        me.set_entries(mine_entries);
    }
}

/// `${[me.id, peer.id].sort().join('+')}:unknown:${reason}`(JS `sort()`는 UTF-16 순서다)
fn unknown_key(a: &str, b: &str, reason: &str) -> String {
    let (first, second) = if js::cmp_utf16(a, b).is_gt() { (b, a) } else { (a, b) };
    format!("{first}+{second}:unknown:{reason}")
}

/// 세션 하나가 멈추거나 지워질 때 다른 세션의 항목에서 그 세션을 뺀다(`forgetPeer`)
pub fn forget_peer(all: &[Arc<dyn PreviewParty>], id: &str) {
    for party in all {
        if party.id() == id {
            continue;
        }
        let entries = party.entries();
        let kept: Vec<Entry> = entries.iter().filter(|entry| entry.peer != id).cloned().collect();
        if kept.len() != entries.len() {
            party.set_entries(kept);
        }
    }
}
