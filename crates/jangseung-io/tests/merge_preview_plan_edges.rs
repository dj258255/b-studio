//! 병합 미리보기 계획(`jangseung_io::merge_preview_plan`, H6d-3b, ADR-323)의 Rust만의 사례: 벡터에 쓸 수 없는 것(짝 없는 서로게이트, 전역 상한에서 기다리는 사이의 변화, 읽지 못한 시각)과 항목 읽기.
//! 재생은 가짜다. 파일·git·docker를 쓰지 않는다.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use jangseung_io::merge_preview::{MergePreview, Side};
use jangseung_io::merge_preview_plan::{entries_same, forget_peer, pick_peers, plain_text, preview_after_checkpoint, BoxFut, Book, Detail, Entry, Head, Limiter, PreviewInput, PreviewParty, Replay, ReplayResult, PEER_LIMIT};
use serde_json::json;

struct Party {
    id: String,
    project: String,
    git_dir: String,
    state: Mutex<(bool, Option<Head>, Vec<Entry>)>,
    notices: Mutex<Vec<String>>,
}

impl Party {
    fn new(id: &str, sha: &str, at: &str) -> Arc<Party> {
        Arc::new(Party { id: id.to_owned(), project: "p".to_owned(), git_dir: format!("/git/{id}"), state: Mutex::new((true, Some(Head { sha: sha.to_owned(), at: at.to_owned() }), Vec::new())), notices: Mutex::new(Vec::new()) })
    }
    fn set_head(&self, sha: &str) {
        self.state.lock().unwrap().1 = Some(Head { sha: sha.to_owned(), at: "2026-01-01T00:00:00.000Z".to_owned() });
    }
    fn entries_now(&self) -> Vec<Entry> {
        self.state.lock().unwrap().2.clone()
    }
}

impl PreviewParty for Party {
    fn id(&self) -> &str {
        &self.id
    }
    fn project_id(&self) -> Option<&str> {
        Some(&self.project)
    }
    fn owner(&self) -> Option<&str> {
        None
    }
    fn label(&self) -> Option<&str> {
        None
    }
    fn git_dir(&self) -> &str {
        &self.git_dir
    }
    fn head(&self) -> Option<Head> {
        self.state.lock().unwrap().1.clone()
    }
    fn alive(&self) -> bool {
        self.state.lock().unwrap().0
    }
    fn entries(&self) -> Vec<Entry> {
        self.entries_now()
    }
    fn set_entries(&self, entries: Vec<Entry>) {
        self.state.lock().unwrap().2 = entries;
    }
    fn notice(&self, text: &str) {
        self.notices.lock().unwrap().push(text.to_owned());
    }
}

struct Counting(AtomicUsize, ReplayResult);

impl Replay for Counting {
    fn replay<'a>(&'a self, _a: Side<'a>, _b: Side<'a>) -> BoxFut<'a, ReplayResult> {
        self.0.fetch_add(1, Ordering::SeqCst);
        let result = self.1.clone();
        Box::pin(async move { result })
    }
}

fn now() -> String {
    "2026-02-02T00:00:00.000Z".to_owned()
}

fn all(parties: &[&Arc<Party>]) -> Vec<Arc<dyn PreviewParty>> {
    parties.iter().map(|party| (*party).clone() as Arc<dyn PreviewParty>).collect()
}

#[test]
fn 자르는_자리가_서로게이트_쌍_가운데면_u_fffd로_바뀐다() {
    // 옛 TS는 짝 없는 서로게이트를 남긴다. Rust 문자열에는 없어 U+FFFD다(모듈 머리말 ①)
    let text = format!("{}😀tail", "a".repeat(199));
    assert_eq!(plain_text(&text), format!("{}\u{FFFD}…", "a".repeat(199)));
    // 쌍이 온전히 들어가면 그대로 둔다
    let fits = format!("{}😀", "a".repeat(198));
    assert_eq!(plain_text(&format!("{fits}x")), format!("{fits}…"));
    assert_eq!(plain_text(&fits), fits);
}

#[tokio::test]
async fn 전역_상한에서_기다리는_사이_상태가_바뀌면_재생하지_않고_늦은_결과를_싣지_않는다() {
    let limiter = Limiter::new(1);
    let held = limiter.acquire().await;
    let (me, peer) = (Party::new("aaaa0001", "sha-a1", "2026-01-01T00:00:01.000Z"), Party::new("bbbb0002", "sha-b1", "2026-01-01T00:00:02.000Z"));
    let parties = all(&[&me, &peer]);
    let book = Arc::new(Book::new());
    let replay = Arc::new(Counting(AtomicUsize::new(0), MergePreview::Conflict { files: vec!["x".to_owned()], total: 1 }));
    let task = {
        let (me, parties, book, replay, limiter) = (me.clone(), parties.clone(), book.clone(), replay.clone(), limiter.clone());
        tokio::spawn(async move {
            let now = now;
            preview_after_checkpoint(PreviewInput { me: me.as_ref(), all: &parties, book: &book, replay: replay.as_ref(), limit: PEER_LIMIT, now: &now, limiter: &limiter, alternatives: None }).await;
        })
    };
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(!task.is_finished(), "자리가 없어 기다려야 한다");
    peer.set_head("sha-b2");
    drop(held);
    task.await.unwrap();
    assert_eq!(replay.0.load(Ordering::SeqCst), 0, "상대의 체크포인트가 바뀌었으면 돌리지 않는다");
    // 상대는 건너뛰어 항목이 없고, 알림도 없다
    assert!(me.entries_now().is_empty() && peer.entries_now().is_empty());
    assert!(me.notices.lock().unwrap().is_empty() && peer.notices.lock().unwrap().is_empty());
    // 기다리는 사이 내 체크포인트가 바뀌어도 돌리지 않고 아무것도 싣지 않는다
    let held = limiter.acquire().await;
    let task = {
        let (me, parties, book, replay, limiter) = (me.clone(), parties.clone(), book.clone(), replay.clone(), limiter.clone());
        tokio::spawn(async move {
            let now = now;
            preview_after_checkpoint(PreviewInput { me: me.as_ref(), all: &parties, book: &book, replay: replay.as_ref(), limit: PEER_LIMIT, now: &now, limiter: &limiter, alternatives: None }).await;
        })
    };
    tokio::time::sleep(Duration::from_millis(50)).await;
    me.set_head("sha-a2");
    drop(held);
    task.await.unwrap();
    assert_eq!(replay.0.load(Ordering::SeqCst), 0);
    assert!(me.entries_now().is_empty() && peer.entries_now().is_empty());
}

#[tokio::test]
async fn 자리를_쥔_재생이_패닉해도_자리는_돌아온다() {
    let limiter = Limiter::new(1);
    let inner = limiter.clone();
    let task = tokio::spawn(async move {
        let _slot = inner.acquire().await;
        panic!("시험이 시킨 패닉");
    });
    assert!(task.await.is_err());
    let _slot = tokio::time::timeout(Duration::from_secs(5), limiter.acquire()).await.expect("자리가 돌아와야 한다");
}

#[test]
fn 읽지_못한_시각은_가장_오래된_것으로_세고_정렬이_패닉하지_않는다() {
    let me = Party::new("aaaa0001", "s0", "2026-01-01T00:00:00.000Z");
    let odd = Party::new("bbbb0002", "s1", "어제");
    let old = Party::new("cccc0003", "s2", "2026-01-01T00:00:01.000Z");
    let odd2 = Party::new("dddd0004", "s3", "2026-13-45T25:61:61.999Z");
    let new = Party::new("eeee0005", "s4", "2026-01-01T00:00:09.000Z");
    let picked: Vec<String> = pick_peers(me.as_ref(), &all(&[&me, &odd, &old, &odd2, &new]), None).iter().map(|party| party.id().to_owned()).collect();
    assert_eq!(picked, ["eeee0005", "cccc0003", "bbbb0002", "dddd0004"]);
}

#[test]
fn 항목_읽기는_모양이_틀리면_없음이고_쓴_것을_그대로_읽는다() {
    let entry = Entry { peer: "p".into(), peer_label: Some("이름".into()), mine: "m".into(), theirs: "t".into(), at: "2026-01-01T00:00:00.000Z".into(), detail: Detail::Conflict { files: vec!["a".into()], total: 3 } };
    assert_eq!(Entry::from_json(&entry.to_json()), Some(entry.clone()));
    let unknown = Entry { detail: Detail::Unknown { reason: "r".into() }, peer_label: None, ..entry.clone() };
    assert_eq!(Entry::from_json(&unknown.to_json()), Some(unknown));
    for broken in [
        json!({}),
        json!({"peer":"p","mine":"m","theirs":"t","at":"a","state":"nope"}),
        json!({"peer":"p","mine":"m","theirs":"t","at":"a","state":"conflict","files":["a"]}),
        json!({"peer":"p","mine":"m","theirs":"t","at":"a","state":"conflict","files":[1],"total":1}),
        json!({"peer":"p","mine":"m","theirs":"t","at":"a","state":"conflict","files":[],"total":-1}),
        json!({"peer":"p","mine":"m","theirs":"t","at":"a","state":"unknown"}),
        json!({"peer":"p","peerLabel":3,"mine":"m","theirs":"t","at":"a","state":"clean"}),
        json!({"peer":1,"mine":"m","theirs":"t","at":"a","state":"clean"}),
        json!("글자"),
    ] {
        assert_eq!(Entry::from_json(&broken), None, "{broken}");
    }
}

#[test]
fn 같음_판정은_시각과_파일_이름을_보지_않는다() {
    let base = Entry { peer: "p".into(), peer_label: None, mine: "m".into(), theirs: "t".into(), at: "1".into(), detail: Detail::Conflict { files: vec!["a".into()], total: 2 } };
    let later = Entry { at: "2".into(), detail: Detail::Conflict { files: vec!["z".into()], total: 2 }, ..base.clone() };
    assert!(entries_same(&[base.clone()], &[later]));
    let more = Entry { detail: Detail::Conflict { files: vec!["a".into()], total: 3 }, ..base.clone() };
    assert!(!entries_same(&[base.clone()], &[more]));
    let labeled = Entry { peer_label: Some("x".into()), ..base.clone() };
    assert!(!entries_same(&[base.clone()], &[labeled]));
    assert!(!entries_same(&[base.clone()], &[]));
}

#[test]
fn 잊기는_다른_세션의_항목만_고치고_바뀐_것만_쓴다() {
    let (a, b, c) = (Party::new("aaaa0001", "sa", "2026-01-01T00:00:01.000Z"), Party::new("bbbb0002", "sb", "2026-01-01T00:00:01.000Z"), Party::new("cccc0003", "sc", "2026-01-01T00:00:01.000Z"));
    let entry = |peer: &str| Entry { peer: peer.into(), peer_label: None, mine: "m".into(), theirs: "t".into(), at: "1".into(), detail: Detail::Clean };
    a.set_entries(vec![entry("bbbb0002"), entry("cccc0003")]);
    b.set_entries(vec![entry("aaaa0001")]);
    c.set_entries(vec![entry("aaaa0001")]);
    a.set_entries(vec![entry("bbbb0002"), entry("aaaa0001"), entry("cccc0003")]);
    forget_peer(&all(&[&a, &b, &c]), "aaaa0001");
    assert_eq!(a.entries_now().len(), 3, "자기 세션의 항목은 건드리지 않는다");
    assert!(b.entries_now().is_empty() && c.entries_now().is_empty());
}

#[tokio::test]
async fn 알림이_난_뒤_같은_쌍은_다시_재생하지도_알리지도_않는다() {
    let (me, peer) = (Party::new("aaaa0001", "sha-a1", "2026-01-01T00:00:01.000Z"), Party::new("bbbb0002", "sha-b1", "2026-01-01T00:00:02.000Z"));
    let parties = all(&[&me, &peer]);
    let (book, limiter) = (Book::new(), Limiter::new(2));
    let replay = Counting(AtomicUsize::new(0), MergePreview::Conflict { files: vec!["x".to_owned()], total: 1 });
    for _ in 0..3 {
        preview_after_checkpoint(PreviewInput { me: me.as_ref(), all: &parties, book: &book, replay: &replay, limit: PEER_LIMIT, now: &now, limiter: &limiter, alternatives: None }).await;
    }
    assert_eq!(replay.0.load(Ordering::SeqCst), 1);
    assert_eq!(me.notices.lock().unwrap().len(), 1);
    assert_eq!(peer.notices.lock().unwrap().len(), 1);
}
