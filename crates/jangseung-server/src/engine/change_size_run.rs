//! 체크포인트 뒤 변경 크기 세기(`scheduleChangeSize`, H6d-3a, ADR-321): 새 체크포인트가 앞 체크포인트 대비 얼마나 바꿨는지 세고, 알릴 만큼 크면 세션 알림을 한 번 낸다.
//! 옛 TS는 `apps/studio/lib/server/sessions.ts`의 `scheduleChangeSize`다. 순수 계산은 `jangseung_io::change_size`, git 한 번은 `jangseung_io::checkpoint_changes::change_numstat`다.
//!
//! **어디에도 잇지 않았다.** 부르는 자리는 체크포인트를 만드는 쪽(H6d-2b)이고 연결은 H6e다. 시험이 이 모듈의 함수를 직접 부른다.
//!
//! **기다리지 않는다**: [`spawn_change_size`]는 일을 따로 띄우고 바로 돌아온다. 체크포인트·게이트·세션 응답은 이 결과와 상관없다.
//! **알림만 한다**(막는 검사 아님): 셀 수 없으면(앞 체크포인트 없음·git 실패·읽을 수 없는 출력) 0으로 세지 않고 알리지도 않는다. 어떤 실패도 세션에 번지지 않는다(서버 로그에만 남긴다). 틀리는 방향은 "알리지 않는 쪽"이다.
//!
//! 버리기 조건(옛 코드와 같다): 센 동안 **세션이 표에서 빠졌거나·종료 신호가 올랐거나·더 새 체크포인트가 생겼으면** 결과를 버린다(기억도 알림도 바꾸지 않는다).
//! 버릴지 보는 것과 기억을 바꾸는 것은 한 번에 한다(`ChangeSizeHost::store`): 보고 나서 바꾸는 사이에 새 체크포인트가 끼어들지 못하게 한다(옛 코드는 같은 동기 구간이다).
//!
//! 알림은 `emit_notice`(세션 기록에 쌓고 듣는 쪽에 보낸다)로 낸다. 기록이 저장 파일에 실리는지는 그 길을 따른다(Node와 같다).
//! **옛 `notifyAgentsChanged()`는 부르지 않는다**: 이 엔진에는 그 소식 통로가 아직 없다(desk 갱신은 H6e에서 연결한다). 호출자가 `Outcome::Stored`를 보고 부른다.
//! **알림은 같은 체크포인트에 한 번이다**(`before.sha !== sha`): 같은 sha를 다시 세어도 알림을 되풀이하지 않는다.

use std::sync::Arc;

use jangseung_guard::js;
use jangseung_io::change_size::{change_size_notice, change_size_view, measure_change_size, ChangeSizeView};
use jangseung_io::checkpoint_changes::change_numstat;
use jangseung_guard::js_json::JsValue;

use super::boot_run::LiveBoot;
use super::serve::{locked, Shared};
use super::session_effects::emit_notice;
use super::terminal_core::BoxFut;
use super::terminal_verification::session_repo;

/// `store`의 답
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Stored {
    /// 결과가 낡았다(세션이 빠졌거나 멈췄거나 더 새 체크포인트가 있다). 아무것도 바꾸지 않았다
    Stale,
    /// 기억을 바꿨다. 앞의 기억을 돌려준다(`const before = session.changeSize`)
    Kept { before: Option<ChangeSizeView> },
}

/// 세는 일이 세션과 만나는 자리. 진짜는 [`EngineChangeSizeHost`], 시험은 호출을 기록하는 가짜다
pub trait ChangeSizeHost: Send + Sync {
    /// `checkpoints.changeNumstat(sha)`: 앞 체크포인트 대비 numstat. 앞이 없으면 `Ok(None)`, git이 실패하면 `Err`. 글은 git이 낸 인코딩 그대로다
    fn numstat<'a>(&'a self, sha: &'a str) -> BoxFut<'a, Result<Option<String>, String>>;
    /// 낡지 않았으면 기억을 `view`로 바꾸고 앞 기억을 돌려준다. 보는 것과 바꾸는 것은 한 번에 한다
    fn store(&self, sha: &str, view: Option<ChangeSizeView>) -> Stored;
    /// 세션 알림(`emit(session, { type: 'notice', text, at })`)
    fn notice(&self, text: &str);
}

/// 한 번 센 결과(시험과 호출자가 본다)
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    /// git이 실패했다. 아무것도 바꾸지 않았다(서버 로그에만 남겼다)
    Failed(String),
    /// 결과가 낡아 버렸다. 기억도 알림도 바꾸지 않았다
    Discarded,
    /// 기억을 바꿨다. `view`는 알릴 크기였을 때만 있고(모름·작음은 `None`), `noticed`는 알림을 냈는가, `before`는 앞 기억이다
    Stored { view: Option<ChangeSizeView>, before: Option<ChangeSizeView>, noticed: bool },
}

/// 새 체크포인트 `sha`의 변경 크기를 세어 기억하고 알린다(`scheduleChangeSize`의 본문)
pub async fn run_change_size(host: &dyn ChangeSizeHost, sha: &str) -> Outcome {
    let numstat = match host.numstat(sha).await {
        Ok(numstat) => numstat,
        Err(reason) => {
            eprintln!("[b-studio] 체크포인트의 변경 크기를 세지 못했습니다: {reason}");
            return Outcome::Failed(reason);
        }
    };
    // git이 낸 글(인코딩한 꼴)을 이름으로 되돌린 뒤에 센다: 이름 규칙(`.lock`·`/`)이 실제 파일 이름을 본다
    let view = numstat.map(|text| js::well_formed_from_encoded(&text)).and_then(|text| change_size_view(measure_change_size(&text).as_ref(), sha));
    match host.store(sha, view.clone()) {
        Stored::Stale => Outcome::Discarded,
        Stored::Kept { before } => {
            let noticed = match &view {
                Some(view) if before.as_ref().map(|before| before.sha.as_str()) != Some(sha) => {
                    host.notice(&change_size_notice(view));
                    true
                }
                _ => false,
            };
            Outcome::Stored { view, before, noticed }
        }
    }
}

/// [`run_change_size`]를 따로 띄우고 바로 돌아온다(옛 `void (async () => { … })()`). 일이 패닉해도 세션에 번지지 않는다: 결과는 `JoinHandle`에만 남고 서버 로그에 쓴다
pub fn spawn_change_size(host: Arc<dyn ChangeSizeHost>, sha: String) -> tokio::task::JoinHandle<Option<Outcome>> {
    tokio::spawn(async move {
        let task = tokio::spawn(async move { run_change_size(host.as_ref(), &sha).await });
        match task.await {
            Ok(outcome) => Some(outcome),
            Err(error) => {
                eprintln!("[b-studio] 체크포인트의 변경 크기를 세는 일이 끝나지 못했습니다: {error}");
                None
            }
        }
    })
}

/// 세션 스냅샷의 가장 최근 체크포인트 sha(`session.snapshot.checkpoints[0]?.sha`). 배열이 아니거나 비었거나 글이 아니면 없다
pub fn latest_checkpoint_sha(snapshot: &JsValue) -> Option<&str> {
    match snapshot.prop("checkpoints")? {
        JsValue::Arr(items) => items.first()?.prop("sha")?.as_str(),
        _ => None,
    }
}

/// 진짜 세션의 호스트
pub struct EngineChangeSizeHost {
    boot: Arc<LiveBoot>,
    shared: Shared,
    id: String,
}

impl EngineChangeSizeHost {
    pub fn new(boot: Arc<LiveBoot>, shared: Shared, id: &str) -> Self {
        Self { boot, shared, id: id.to_owned() }
    }
}

impl ChangeSizeHost for EngineChangeSizeHost {
    fn numstat<'a>(&'a self, sha: &'a str) -> BoxFut<'a, Result<Option<String>, String>> {
        Box::pin(async move {
            let mut repo = session_repo(self.boot.state_dir());
            change_numstat(&mut repo, sha).await.map_err(|error| format!("{error:?}"))
        })
    }

    fn store(&self, sha: &str, view: Option<ChangeSizeView>) -> Stored {
        // 표 잠금 안에서 보고 바꾼다. 기억의 잠금은 잎이다(표 → 기억 순서뿐이다)
        let table = locked(&self.shared);
        let Some(entry) = table.get(&self.id) else { return Stored::Stale };
        if self.boot.is_cancelled() || latest_checkpoint_sha(entry.snapshot()) != Some(sha) {
            return Stored::Stale;
        }
        Stored::Kept { before: self.boot.replace_change_size(view) }
    }

    fn notice(&self, text: &str) {
        if let Err(reason) = emit_notice(&self.shared, &self.id, text) {
            eprintln!("[b-studio] 세션 {}의 알림을 기록하지 못했습니다: {reason}", self.id);
        }
    }
}

#[cfg(test)]
#[path = "change_size_run_tests.rs"]
mod tests;
