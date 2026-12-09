//! 변경 추적기(H4b, #1615, ADR-284) 가운데 **Node에는 없는 Rust 쪽 동작**을 고정한다(차등 벡터가 못 덮는 곳).
//! Node는 한 스레드이고 바깥 동기화가 클로저라 순환·진짜 동시 호출·패닉이 없다. Rust는 약한 참조로 받고 훅이 동시에 오므로 여기서 닫는 쪽으로 읽는지 본다.
#![cfg(unix)]

use std::collections::BTreeMap;
use std::fs;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use jangseung_io::change_tracker::{ChangeTracker, Fingerprinter, PendingFiles, TrackerOptions};
use jangseung_io::workspace_state::{OutsideSyncSource, Workspace};
use tokio::sync::Notify;

fn fingerprints(prints: &'static [(&'static str, &'static str)]) -> Fingerprinter {
    Arc::new(move |_files| {
        let map: BTreeMap<String, String> = prints.iter().map(|(file, print)| ((*file).to_owned(), (*print).to_owned())).collect();
        Box::pin(async move { Ok(map) })
    })
}

fn listing(files: &'static [&'static str]) -> PendingFiles {
    Arc::new(move || Box::pin(async move { Ok(files.iter().map(|f| (*f).to_owned()).collect()) }))
}

fn tracker_for(ws: &Arc<Workspace>, pending: PendingFiles, tolerate_existing: bool, fingerprint: Fingerprinter) -> Arc<ChangeTracker> {
    Arc::new(ChangeTracker::new(ws.clone(), pending, TrackerOptions { tolerate_existing, fingerprint }))
}

fn wire(ws: &Workspace, tracker: &Arc<ChangeTracker>) {
    let source: Arc<dyn OutsideSyncSource> = tracker.clone();
    ws.use_outside_sync(Arc::downgrade(&source));
}

fn project() -> (tempfile::TempDir, Arc<Workspace>) {
    let tmp = tempfile::tempdir().unwrap();
    let root = fs::canonicalize(tmp.path()).unwrap();
    fs::create_dir_all(root.join("docs")).unwrap();
    fs::write(root.join("docs/a.md"), "A").unwrap();
    let ws = Arc::new(Workspace::new(&root));
    ws.watch_protected_paths(vec!["docs".to_owned()]);
    (tmp, ws)
}

#[tokio::test(flavor = "multi_thread")]
async fn 실행이_닫히면_작업_공간과_추적기가_함께_사라진다() {
    let (_tmp, ws) = project();
    let tracker = tracker_for(&ws, listing(&["a"]), false, fingerprints(&[("a", "h")]));
    wire(&ws, &tracker);
    let weak_ws: Weak<Workspace> = Arc::downgrade(&ws);
    let weak_tracker = Arc::downgrade(&tracker);
    // 작업 공간은 추적기를 약한 참조로만 쥐므로 추적기를 놓으면 추적기가 사라진다
    assert_eq!(Arc::strong_count(&ws), 2, "추적기가 작업 공간을 쥔다");
    drop(ws);
    assert!(weak_ws.upgrade().is_some(), "추적기가 쥐고 있는 동안은 작업 공간이 산다");
    drop(tracker);
    assert!(weak_tracker.upgrade().is_none(), "추적기가 사라졌다");
    assert!(weak_ws.upgrade().is_none(), "순환이 있으면 여기서 작업 공간이 남는다");
}

#[tokio::test(flavor = "multi_thread")]
async fn 추적기가_먼저_사라지면_고정하지_않는다() {
    let (tmp, ws) = project();
    let tracker = tracker_for(&ws, listing(&[]), false, fingerprints(&[]));
    wire(&ws, &tracker);
    drop(tracker);
    ws.pin_before_write("docs/a.md").await;
    fs::write(tmp.path().join("docs/a.md"), "B").unwrap();
    fs::write(tmp.path().join("docs/a.md"), "A").unwrap();
    assert!(ws.restored_protected_files(&["docs/a.md".to_owned()]).is_empty(), "동기화 쪽이 사라졌는데 고정하면 되돌린 파일이 리뷰에서 빠진다");
}

#[tokio::test(flavor = "multi_thread")]
async fn 변경_목록_클로저가_패닉하면_고정하지_않는다() {
    let (tmp, ws) = project();
    let pending: PendingFiles = Arc::new(|| -> jangseung_io::workspace_state::BoxFuture<Result<Vec<String>, String>> { Box::pin(async { panic!("읽기 패닉") }) });
    let tracker = tracker_for(&ws, pending, false, fingerprints(&[]));
    wire(&ws, &tracker);
    ws.pin_before_write("docs/a.md").await;
    fs::write(tmp.path().join("docs/a.md"), "B").unwrap();
    fs::write(tmp.path().join("docs/a.md"), "A").unwrap();
    assert!(ws.restored_protected_files(&["docs/a.md".to_owned()]).is_empty());
}

/// 첫 호출이 변경 목록을 기다리는 동안 다른 호출과 `tracked()`가 막히지 않아야 한다(상태를 기다림 사이에 쥐지 않는다)
#[tokio::test(flavor = "multi_thread")]
async fn 읽는_동안_상태를_쥐지_않는다() {
    let (_tmp, ws) = project();
    let entered = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let calls = Arc::new(AtomicUsize::new(0));
    let pending: PendingFiles = {
        let (entered, release, calls) = (entered.clone(), release.clone(), calls.clone());
        Arc::new(move || {
            let (entered, release) = (entered.clone(), release.clone());
            let first_call = calls.fetch_add(1, Ordering::SeqCst) == 0;
            Box::pin(async move {
                if first_call {
                    entered.notify_one();
                    release.notified().await;
                    Ok(vec!["a".to_owned(), ".env".to_owned()])
                } else {
                    Ok(vec!["b".to_owned(), ".env".to_owned()])
                }
            })
        })
    };
    let fingerprint: Fingerprinter = Arc::new(|files| {
        let map: BTreeMap<String, String> = files.into_iter().map(|file| (file, "h".to_owned())).collect();
        Box::pin(async move { Ok(map) })
    });
    let tracker = tracker_for(&ws, pending, true, fingerprint);
    let blocked = {
        let tracker = tracker.clone();
        tokio::spawn(async move { tracker.sync().await })
    };
    entered.notified().await;
    // 첫 호출이 읽는 중이다. 두 번째 호출은 끝까지 가고 `tracked()`도 부를 수 있다
    let second = tokio::time::timeout(Duration::from_secs(5), tracker.sync()).await.expect("첫 호출이 상태를 쥐고 있다").unwrap();
    assert_eq!(second.changed, vec!["b".to_owned()]);
    // "처음 본 때"는 호출을 시작할 때 정해진다: 먼저 시작한 첫 호출만 봐준다. 두 번째 호출의 .env는 거절이다
    assert_eq!(second.rejected, vec![".env".to_owned()]);
    assert_eq!(tracker.tracked().keys().cloned().collect::<Vec<_>>(), vec!["b".to_owned()]);
    release.notify_one();
    let first = blocked.await.unwrap().unwrap();
    assert_eq!(first.changed, vec!["a".to_owned()]);
    assert!(first.rejected.is_empty(), "첫 호출의 .env는 봐준다");
    // 늦게 끝난 쪽의 목록이 앞선 쪽 결과(b)를 지운다. 닫는 쪽으로만 틀린다: 다음 호출에서 b는 다시 바뀐 것으로 알려진다
    assert_eq!(tracker.tracked().keys().cloned().collect::<Vec<_>>(), vec!["a".to_owned()]);
    let third = tracker.sync().await.unwrap();
    assert_eq!(third.changed, vec!["b".to_owned()], "지워진 파일은 다시 알려진다");
}

/// 같은 목록으로 겹쳐 온 호출들이 한 파일을 둘 이상 "새로 바뀐 것"으로 세지 않는다(표를 고치는 구간이 끊기지 않는다)
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn 겹친_호출이_같은_파일을_두_번_알리지_않는다() {
    let (_tmp, ws) = project();
    let names: Vec<String> = (0..40).map(|i| format!("src/f{i}.ts")).collect();
    let listed = names.clone();
    let pending: PendingFiles = Arc::new(move || {
        let listed = listed.clone();
        Box::pin(async move {
            tokio::task::yield_now().await;
            Ok(listed)
        })
    });
    let fingerprint: Fingerprinter = Arc::new(|files| {
        let map: BTreeMap<String, String> = files.into_iter().map(|file| (file, "h".to_owned())).collect();
        Box::pin(async move {
            tokio::task::yield_now().await;
            Ok(map)
        })
    });
    let tracker = tracker_for(&ws, pending, false, fingerprint);
    let announced = Arc::new(Mutex::new(Vec::new()));
    let mut tasks = Vec::new();
    for _ in 0..16 {
        let (tracker, announced) = (tracker.clone(), announced.clone());
        tasks.push(tokio::spawn(async move {
            let outcome = tracker.sync().await.unwrap();
            announced.lock().unwrap().extend(outcome.changed);
        }));
    }
    for task in tasks {
        task.await.unwrap();
    }
    let mut announced = announced.lock().unwrap().clone();
    announced.sort();
    let mut want = names.clone();
    want.sort();
    assert_eq!(announced, want);
    assert_eq!(ws.changed_files().len(), 40);
    assert_eq!(ws.version(), 40, "바뀐 표에 한 번씩만 올라간다");
}

#[tokio::test(flavor = "multi_thread")]
async fn 읽기_실패는_변경_없음이_아니라_오류다() {
    let (_tmp, ws) = project();
    let failing_pending: PendingFiles = Arc::new(|| Box::pin(async { Err("목록 실패".to_owned()) }));
    let tracker = tracker_for(&ws, failing_pending, false, fingerprints(&[]));
    assert_eq!(tracker.sync().await, Err("목록 실패".to_owned()));
    let failing_print: Fingerprinter = Arc::new(|_| Box::pin(async { Err("지문 실패".to_owned()) }));
    let tracker = tracker_for(&ws, listing(&["a"]), false, failing_print);
    assert_eq!(tracker.sync().await, Err("지문 실패".to_owned()));
    assert!(tracker.tracked().is_empty());
    assert!(ws.changed_files().is_empty(), "던진 호출은 바뀐 표를 고치지 않는다");
}
