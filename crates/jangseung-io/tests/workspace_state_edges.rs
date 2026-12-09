//! 작업 공간 상태(H4a, #1613, ADR-283) 가운데 **Node에는 없는 Rust 쪽 동작**을 고정한다(차등 벡터가 못 덮는 곳).
//! Node의 바깥 동기화는 클로저라 사라지거나 패닉할 수 없다. Rust는 약한 참조로 받으므로 그 둘을 닫는 쪽으로 읽는지 여기서 본다.
#![cfg(unix)]

use std::fs;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use jangseung_io::workspace_state::{BoxFuture, OutsideSyncSource, Workspace};

fn project() -> (tempfile::TempDir, Arc<Workspace>) {
    let tmp = tempfile::tempdir().unwrap();
    let root = fs::canonicalize(tmp.path()).unwrap();
    fs::create_dir_all(root.join("docs")).unwrap();
    fs::write(root.join("docs/a.md"), "A").unwrap();
    let ws = Arc::new(Workspace::new(&root));
    ws.watch_protected_paths(vec!["docs".to_owned()]);
    (tmp, ws)
}

fn weak_of<T: OutsideSyncSource + 'static>(source: &Arc<T>) -> std::sync::Weak<dyn OutsideSyncSource> {
    let erased: Arc<dyn OutsideSyncSource> = source.clone();
    Arc::downgrade(&erased)
}

/// 추적기 흉내: `Workspace`를 쥐고, 부르면 정한 일을 한다
struct Tracker {
    _ws: Arc<Workspace>,
    action: Box<dyn Fn() -> Result<(), String> + Send + Sync>,
    calls: AtomicUsize,
}

impl OutsideSyncSource for Tracker {
    fn sync(&self) -> BoxFuture<Result<(), String>> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        let result = (self.action)();
        Box::pin(async move { result })
    }
}

fn tracker(ws: &Arc<Workspace>, action: impl Fn() -> Result<(), String> + Send + Sync + 'static) -> Arc<Tracker> {
    Arc::new(Tracker { _ws: ws.clone(), action: Box::new(action), calls: AtomicUsize::new(0) })
}

fn restored(ws: &Workspace) -> Vec<String> {
    ws.restored_protected_files(&["docs/a.md".to_owned()])
}

#[tokio::test(flavor = "multi_thread")]
async fn 고정하면_같은_내용으로_되돌린_파일이_돌아온다() {
    let (tmp, ws) = project();
    let ok = tracker(&ws, || Ok(()));
    ws.use_outside_sync(weak_of(&ok));
    ws.pin_before_write("docs/a.md").await;
    fs::write(tmp.path().join("docs/a.md"), "B").unwrap();
    assert!(restored(&ws).is_empty());
    fs::write(tmp.path().join("docs/a.md"), "A").unwrap();
    assert_eq!(restored(&ws), vec!["docs/a.md".to_owned()]);
    assert_eq!(ok.calls.load(Ordering::SeqCst), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn 동기화_쪽이_사라졌으면_고정하지_않고_바뀐_것으로_남는다() {
    let (_tmp, ws) = project();
    let gone = tracker(&ws, || Ok(()));
    ws.use_outside_sync(weak_of(&gone));
    drop(gone);
    ws.pin_before_write("docs/a.md").await;
    // 고정하지 못했다고 적혀 있으므로 같은 내용이어도 되돌렸다고 읽지 않는다(열린 쪽으로 틀리지 않는다)
    assert!(restored(&ws).is_empty());
    // 새 동기화를 달아도 이미 적힌 것은 다시 시도하지 않는다
    let ok = tracker(&ws, || Ok(()));
    ws.use_outside_sync(weak_of(&ok));
    ws.pin_before_write("docs/a.md").await;
    assert!(restored(&ws).is_empty());
    assert_eq!(ok.calls.load(Ordering::SeqCst), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn 동기화가_패닉해도_던지지_않고_고정하지_않는다() {
    let (_tmp, ws) = project();
    let boom = tracker(&ws, || panic!("동기화 안에서 패닉"));
    ws.use_outside_sync(weak_of(&boom));
    ws.pin_before_write("docs/a.md").await;
    assert!(restored(&ws).is_empty());
    assert_eq!(boom.calls.load(Ordering::SeqCst), 1);
    // 작업 공간은 그 뒤에도 쓸 수 있다(잠금이 막히지 않는다)
    ws.track_external_changes(&["x".to_owned()]).unwrap();
    assert_eq!(ws.changed_files(), vec!["x".to_owned()]);
}

#[tokio::test(flavor = "multi_thread")]
async fn 동기화가_작업_공간을_읽고_써도_멈추지_않는다() {
    // 동기화 안에서 같은 작업 공간의 표를 읽고 쓴다(추적기의 `sync`가 하는 일). 상태 잠금을 쥔 채 동기화를 기다리면 여기서 멈춘다
    let (_tmp, ws) = project();
    let inner = ws.clone();
    let seen = Arc::new(Mutex::new(Vec::new()));
    let log = seen.clone();
    let t = tracker(&ws, move || {
        log.lock().unwrap().push(inner.version());
        inner.track_external_changes(&["from-sync".to_owned()]).map_err(|e| e.to_string())
    });
    ws.use_outside_sync(weak_of(&t));
    tokio::time::timeout(std::time::Duration::from_secs(10), ws.pin_before_write("docs/a.md")).await.expect("동기화가 상태 잠금에 막혔다");
    assert_eq!(*seen.lock().unwrap(), vec![0]);
    assert_eq!(ws.changed_files(), vec!["from-sync".to_owned()]);
}

#[tokio::test(flavor = "multi_thread")]
async fn 추적기가_작업_공간을_쥐어도_순환이_없어_함께_사라진다() {
    let (_tmp, ws) = project();
    let t = tracker(&ws, || Ok(()));
    ws.use_outside_sync(weak_of(&t));
    assert_eq!(Arc::strong_count(&ws), 2, "추적기가 하나, 이 시험이 하나");
    let weak_ws = Arc::downgrade(&ws);
    let weak_t = Arc::downgrade(&t);
    drop(t);
    assert!(weak_t.upgrade().is_none(), "작업 공간이 추적기를 붙들고 있다(순환)");
    assert_eq!(Arc::strong_count(&ws), 1, "추적기가 사라지면 작업 공간의 쥠도 풀린다");
    drop(ws);
    assert!(weak_ws.upgrade().is_none());
}

#[tokio::test(flavor = "multi_thread")]
async fn 동기화를_정하지_않았으면_건너뛰고_고정한다() {
    // TS의 `await this.#outsideSync?.()`: 정하지 않은 것은 실패가 아니다
    let (tmp, ws) = project();
    ws.pin_before_write("docs/a.md").await;
    fs::write(tmp.path().join("docs/a.md"), "B").unwrap();
    fs::write(tmp.path().join("docs/a.md"), "A").unwrap();
    assert_eq!(restored(&ws), vec!["docs/a.md".to_owned()]);
}

#[tokio::test(flavor = "multi_thread")]
async fn 동시에_같은_파일을_고정해도_처음_내용만_남는다() {
    let (tmp, ws) = project();
    let ok = tracker(&ws, || Ok(()));
    ws.use_outside_sync(weak_of(&ok));
    let a = ws.clone();
    let b = ws.clone();
    let first = tokio::spawn(async move { a.pin_before_write("docs/a.md").await });
    let second = tokio::spawn(async move { b.pin_before_write("docs/a.md").await });
    first.await.unwrap();
    second.await.unwrap();
    fs::write(tmp.path().join("docs/a.md"), "B").unwrap();
    assert!(restored(&ws).is_empty());
    fs::write(tmp.path().join("docs/a.md"), "A").unwrap();
    assert_eq!(restored(&ws), vec!["docs/a.md".to_owned()]);
}

#[test]
fn 거절된_알림은_표와_버전을_건드리지_않고_앞의_것은_남는다() {
    let (_tmp, ws) = project();
    let err = ws.track_external_changes(&["ok".to_owned(), "a/../.env".to_owned(), "never".to_owned()]).unwrap_err();
    assert_eq!(err.to_string(), "a/../.env: 생성물이나 비밀 파일 경로는 다룰 수 없습니다");
    assert_eq!(ws.changed_files(), vec!["ok".to_owned()]);
    assert_eq!(ws.version(), 1);
}
