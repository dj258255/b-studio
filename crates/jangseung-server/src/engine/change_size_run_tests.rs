//! `change_size_run`의 순서·버리기 시험(H6d-3a, ADR-321). 효과는 호출을 기록하는 가짜다. 진짜 git과의 시험은 jangseung-io의 tests/change_size_vectors.rs·change_size_edges.rs가 한다.
use std::sync::Mutex;

use super::*;

/// 가짜 호스트. `current`가 지금 최신 체크포인트이고(낡았는지 가른다), 기억과 알림을 기록한다
struct Fake {
    numstat: Mutex<Result<Option<String>, String>>,
    current: Mutex<Option<String>>,
    memory: Mutex<Option<ChangeSizeView>>,
    notices: Mutex<Vec<String>>,
    gate: Option<Arc<tokio::sync::Notify>>,
}

impl Fake {
    fn new(numstat: Result<Option<String>, String>, current: Option<&str>) -> Self {
        Fake { numstat: Mutex::new(numstat), current: Mutex::new(current.map(str::to_owned)), memory: Mutex::new(None), notices: Mutex::new(Vec::new()), gate: None }
    }
    fn notices(&self) -> Vec<String> {
        self.notices.lock().unwrap().clone()
    }
    fn memory(&self) -> Option<ChangeSizeView> {
        self.memory.lock().unwrap().clone()
    }
}

impl ChangeSizeHost for Fake {
    fn numstat<'a>(&'a self, _sha: &'a str) -> BoxFut<'a, Result<Option<String>, String>> {
        Box::pin(async move {
            if let Some(gate) = &self.gate {
                gate.notified().await;
            }
            self.numstat.lock().unwrap().clone()
        })
    }
    fn store(&self, sha: &str, view: Option<ChangeSizeView>) -> Stored {
        if self.current.lock().unwrap().as_deref() != Some(sha) {
            return Stored::Stale;
        }
        Stored::Kept { before: std::mem::replace(&mut *self.memory.lock().unwrap(), view) }
    }
    fn notice(&self, text: &str) {
        self.notices.lock().unwrap().push(text.to_owned());
    }
}

fn rows(count: usize) -> String {
    (0..count).map(|i| format!("1\t0\tf{i}.ts\0")).collect()
}

#[tokio::test]
async fn 큰_변경은_기억하고_알림을_한_번_낸다() {
    let fake = Fake::new(Ok(Some(rows(20))), Some("aaaa"));
    let outcome = run_change_size(&fake, "aaaa").await;
    let Outcome::Stored { view: Some(view), before: None, noticed: true } = outcome else { panic!("{outcome:?}") };
    assert_eq!((view.sha.as_str(), view.files, view.lines), ("aaaa", 20, 20));
    assert_eq!(fake.memory(), Some(view));
    assert_eq!(fake.notices().len(), 1);
    assert!(fake.notices()[0].contains("파일 20개, 20줄"));
}

#[tokio::test]
async fn 같은_체크포인트를_다시_세어도_알림을_되풀이하지_않는다() {
    let fake = Fake::new(Ok(Some(rows(25))), Some("aaaa"));
    run_change_size(&fake, "aaaa").await;
    let outcome = run_change_size(&fake, "aaaa").await;
    assert!(matches!(outcome, Outcome::Stored { noticed: false, before: Some(_), view: Some(_) }), "{outcome:?}");
    assert_eq!(fake.notices().len(), 1);
}

#[tokio::test]
async fn 다음_체크포인트가_또_크면_다시_알린다() {
    let fake = Fake::new(Ok(Some(rows(25))), Some("aaaa"));
    run_change_size(&fake, "aaaa").await;
    *fake.current.lock().unwrap() = Some("bbbb".to_owned());
    let outcome = run_change_size(&fake, "bbbb").await;
    assert!(matches!(outcome, Outcome::Stored { noticed: true, .. }), "{outcome:?}");
    assert_eq!(fake.notices().len(), 2);
    assert_eq!(fake.memory().unwrap().sha, "bbbb");
}

#[tokio::test]
async fn 작은_변경은_앞의_기억을_지우고_알리지_않는다() {
    let fake = Fake::new(Ok(Some(rows(25))), Some("aaaa"));
    run_change_size(&fake, "aaaa").await;
    *fake.numstat.lock().unwrap() = Ok(Some(rows(2)));
    *fake.current.lock().unwrap() = Some("bbbb".to_owned());
    let outcome = run_change_size(&fake, "bbbb").await;
    assert!(matches!(outcome, Outcome::Stored { view: None, before: Some(_), noticed: false }), "{outcome:?}");
    assert_eq!(fake.memory(), None);
    assert_eq!(fake.notices().len(), 1);
}

#[tokio::test]
async fn 낡은_결과는_기억도_알림도_바꾸지_않는다() {
    let fake = Fake::new(Ok(Some(rows(25))), Some("bbbb"));
    // 센 체크포인트(aaaa)보다 더 새 체크포인트(bbbb)가 있다
    assert_eq!(run_change_size(&fake, "aaaa").await, Outcome::Discarded);
    assert_eq!(fake.memory(), None);
    assert!(fake.notices().is_empty());
    // 최신이 없을 때도(세션이 빠졌거나 멈췄을 때 호스트가 `Stale`로 답한다) 같다
    *fake.current.lock().unwrap() = None;
    assert_eq!(run_change_size(&fake, "aaaa").await, Outcome::Discarded);
    assert!(fake.notices().is_empty());
}

#[tokio::test]
async fn 앞_체크포인트가_없으면_모름이고_알리지_않는다() {
    let fake = Fake::new(Ok(None), Some("aaaa"));
    let outcome = run_change_size(&fake, "aaaa").await;
    assert!(matches!(outcome, Outcome::Stored { view: None, before: None, noticed: false }), "{outcome:?}");
    assert!(fake.notices().is_empty());
}

#[tokio::test]
async fn git이_실패하면_아무것도_바꾸지_않는다() {
    let fake = Fake::new(Err("git diff 실패".to_owned()), Some("aaaa"));
    *fake.memory.lock().unwrap() = Some(ChangeSizeView { sha: "old".to_owned(), files: 30, lines: 1, top: None });
    assert_eq!(run_change_size(&fake, "aaaa").await, Outcome::Failed("git diff 실패".to_owned()));
    assert_eq!(fake.memory().unwrap().sha, "old");
    assert!(fake.notices().is_empty());
}

#[tokio::test]
async fn 읽을_수_없는_출력은_0이_아니라_모름이다() {
    // 뒤 행이 깨졌다: 앞 행이 아무리 커도 알리지 않는다
    let fake = Fake::new(Ok(Some(format!("{}깨짐\0", rows(30)))), Some("aaaa"));
    let outcome = run_change_size(&fake, "aaaa").await;
    assert!(matches!(outcome, Outcome::Stored { view: None, noticed: false, .. }), "{outcome:?}");
    assert!(fake.notices().is_empty());
}

#[tokio::test]
async fn git이_낸_인코딩은_되돌린_뒤의_이름으로_센다() {
    // 예약 글자(U+E001)가 든 이름은 인코딩된 채 오고, 되돌린 이름이 알림에 나간다(U+E001은 지우는 글자가 아니라 남는다)
    let encoded = jangseung_guard::checkpoint_git::encode_reserved("\u{e001}x.ts");
    assert_ne!(encoded, "\u{e001}x.ts");
    let fake = Fake::new(Ok(Some(format!("500\t0\t{encoded}\0"))), Some("aaaa"));
    let Outcome::Stored { view: Some(view), .. } = run_change_size(&fake, "aaaa").await else { panic!("알릴 크기여야 한다") };
    assert_eq!(view.top.as_deref(), Some("\u{e001}x.ts"));
    // 잠금 파일은 세지 않는다
    let fake = Fake::new(Ok(Some(format!("900\t0\ta.lock\0{}", rows(1)))), Some("aaaa"));
    let outcome = run_change_size(&fake, "aaaa").await;
    assert!(matches!(outcome, Outcome::Stored { view: None, .. }), "{outcome:?}");
}

#[tokio::test]
async fn 띄운_일은_기다리지_않고_돌아온다() {
    let gate = Arc::new(tokio::sync::Notify::new());
    let mut fake = Fake::new(Ok(Some(rows(25))), Some("aaaa"));
    fake.gate = Some(gate.clone());
    let fake = Arc::new(fake);
    let handle = spawn_change_size(fake.clone(), "aaaa".to_owned());
    // git이 아직 답하지 않았다: 호출자는 이미 돌아왔고 기억도 알림도 없다
    tokio::task::yield_now().await;
    assert!(!handle.is_finished());
    assert_eq!(fake.memory(), None);
    gate.notify_one();
    let outcome = handle.await.unwrap();
    assert!(matches!(outcome, Some(Outcome::Stored { noticed: true, .. })), "{outcome:?}");
}

#[tokio::test]
async fn 띄운_일이_패닉해도_세션에_번지지_않는다() {
    struct Panics;
    impl ChangeSizeHost for Panics {
        fn numstat<'a>(&'a self, _sha: &'a str) -> BoxFut<'a, Result<Option<String>, String>> {
            Box::pin(async move { panic!("가짜 패닉") })
        }
        fn store(&self, _sha: &str, _view: Option<ChangeSizeView>) -> Stored {
            unreachable!()
        }
        fn notice(&self, _text: &str) {}
    }
    assert!(spawn_change_size(Arc::new(Panics), "aaaa".to_owned()).await.unwrap().is_none());
}

#[test]
fn 가장_최근_체크포인트는_배열의_첫_항목이다() {
    let parse = |text: &str| jangseung_guard::js_json::parse(text).unwrap();
    assert_eq!(latest_checkpoint_sha(&parse(r#"{"checkpoints":[{"sha":"aaaa"},{"sha":"bbbb"}]}"#)), Some("aaaa"));
    assert_eq!(latest_checkpoint_sha(&parse(r#"{"checkpoints":[]}"#)), None);
    assert_eq!(latest_checkpoint_sha(&parse(r#"{"checkpoints":{"0":{"sha":"aaaa"}}}"#)), None);
    assert_eq!(latest_checkpoint_sha(&parse(r#"{"checkpoints":[{"sha":7}]}"#)), None);
    assert_eq!(latest_checkpoint_sha(&parse(r#"{}"#)), None);
}
