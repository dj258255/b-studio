//! 변경 추적기(`packages/agent/src/change-tracker.ts`의 `ChangeTracker`, H4b, #1615, ADR-284): 도구를 거치지 않고 바뀐 파일을 [`Workspace`]의 바뀐 표에 옮긴다.
//! 터미널 세션에서 에이전트 CLI가 내장 도구로 파일을 직접 고치면 b-studio는 작업 복사본의 상태(git)로만 변경을 안다. 이 추적기가 그 목록을 읽어 게이트가 보는 표에 알린다.
//! `--engine rust`에서는 Rust가 이 객체를 소유한다(결정 E1, #1300). **어디에도 잇지 않았다**(시험이 부른다).
//!
//! 옮기지 않은 것: 기본 지문(`contentFingerprints`)은 옮기지 않는다. 터미널은 커밋될 내용과 견주려고 `staged_fingerprints`를 주기 때문이다. `changes_outside_tools`·
//! `staged_fingerprints`를 [`PendingFiles`]·[`Fingerprinter`]로 싸는 접착은 `Repo`를 누가 여는지가 정해지는 H4e의 일이다.
//!
//! **막는 쪽이다.** 거절(숨긴 이름·생성물·프로젝트 밖·`link:` 지문)은 "검증하지 않은 파일이 체크포인트에 들어감"을 막는다. 그래서:
//!  - 변경 목록이나 지문을 읽지 못하면 [`ChangeTracker::sync`]는 `Err`이다. "변경 없음"으로 접지 않는다(Node는 던진다). 던진 호출은 알린 파일 목록도 바꾸지 않는다.
//!  - 지문 표에 없는 파일은 `missing`이다(Node와 같다). 요청하지 않은 파일의 지문은 쓰지 않는다.
//!  - [`TrackerOptions`]에는 `Default`가 없다. `tolerate_existing`을 부르는 쪽이 정한다. 터미널은 `false`다: 앞 실행이 남긴 비밀 파일이나 링크가 다음 실행에서 "원래 있던 것"이 되어
//!    검증 없이 체크포인트에 들어간다. 기본값이 새면 그 길이 열린다. (Node의 기본은 `true`다. 그 기본을 옮기지 않았다.)
//!  - "처음 본 때"는 첫 호출을 **시작할 때** 정해진다. 그 호출이 던져도 지나간 것으로 센다(Node와 같다). 두 번째 호출부터는 봐주지 않는다.
//!
//! **동시 호출.** Node는 한 스레드라 `sync`의 읽기(변경 목록·지문) 사이에만 끼어들 수 있고 표를 고치는 구간은 끊기지 않는다. Rust 훅은 진짜 동시에 온다. 그래서 읽는 동안에는
//! 상태 잠금을 쥐지 않고(기다림 사이에 쥐지 않는다), 표를 고치는 구간만 한 잠금 안에서 기다림 없이 한다. 줄 세우지 않는 것도 Node와 같다: 겹친 두 호출은 각자 읽은 목록으로 고치므로
//! 늦게 끝난 쪽의 목록이 앞선 쪽 결과를 지울 수 있다. 지워지면 그 파일은 다음 호출에서 다시 "바뀐 것"으로 알려지므로 닫는 쪽으로만 틀린다.
//!
//! **순환을 끊는다.** 추적기는 `Arc<Workspace>`를 쥐고, 작업 공간은 이 추적기를 [`OutsideSyncSource`]의 약한 참조로만 쥔다(`Workspace::use_outside_sync`).
//! 추적기를 쥔 `Arc`가 모두 사라지면 작업 공간도 함께 사라진다. 그때 고정하려던 쪽은 동기화하지 못한 것으로 읽는다(닫는 쪽).

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use jangseung_guard::js;

use crate::workspace_state::{BoxFuture, OutsideSyncSource, Workspace, WorkspaceError};

/// 작업 복사본에서 도구 밖에서 바뀐 파일 목록(프로젝트 루트 기준 경로). 읽지 못하면 `Err`(글은 그대로 `sync`의 오류가 된다)
pub type PendingFiles = Arc<dyn Fn() -> BoxFuture<Result<Vec<String>, String>> + Send + Sync>;

/// 파일들의 지금 지문(파일 → 지문). 한 번의 읽기로 정한다. 링크는 `link:`로 시작하는 지문이어야 한다. 읽지 못하면 `Err`
pub type Fingerprinter = Arc<dyn Fn(Vec<String>) -> BoxFuture<Result<BTreeMap<String, String>, String>> + Send + Sync>;

/// `Default`를 두지 않는다. `tolerate_existing`은 호출하는 자리가 정한다(터미널은 `false`)
pub struct TrackerOptions {
    /// 처음 본 때부터 있던, 게이트가 다루지 않는 경로(비밀 파일, 생성물, 링크)를 그대로면 봐줄지. 실패한 실행이 변경을 되돌리는 자리(러너)에서만 `true`다
    pub tolerate_existing: bool,
    pub fingerprint: Fingerprinter,
}

/// `changed`는 지난번 이후 새로 바뀐 파일, `rejected`는 이번 실행에서 바뀌었는데 게이트가 다룰 수 없는 경로다(둘 다 UTF-16 순서).
/// `rejected`를 건너뛰면 검증하지 않은 파일이 체크포인트에 들어간다
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct SyncOutcome {
    pub changed: Vec<String>,
    pub rejected: Vec<String>,
}

#[derive(Default)]
struct State {
    started: bool,
    /// 파일 → 마지막으로 게이트에 알린 때의 지문
    tracked: HashMap<String, String>,
    /// 실행 전부터 있던, 게이트가 다루지 않는 경로 → 그때의 지문. 그대로면 이번 실행의 탓이 아니다
    tolerated_rejects: HashMap<String, String>,
}

struct Inner {
    workspace: Arc<Workspace>,
    pending: PendingFiles,
    tolerate_existing: bool,
    fingerprint: Fingerprinter,
    state: Mutex<State>,
}

pub struct ChangeTracker {
    inner: Arc<Inner>,
}

impl ChangeTracker {
    pub fn new(workspace: Arc<Workspace>, pending: PendingFiles, options: TrackerOptions) -> Self {
        Self { inner: Arc::new(Inner { workspace, pending, tolerate_existing: options.tolerate_existing, fingerprint: options.fingerprint, state: Mutex::new(State::default()) }) }
    }

    /// 지금의 변경을 게이트에 알린다. 내용이 그대로인 파일은 다시 알리지 않는다. 변경 목록이나 지문을 읽지 못하면 `Err`다(아무것도 바꾸지 않는다)
    pub async fn sync(&self) -> Result<SyncOutcome, String> {
        self.inner.sync().await
    }

    /// 마지막 `sync` 때 게이트에 알린 파일과 그 지문. 커밋될 내용이 이것과 같은지 견주는 데 쓴다
    pub fn tracked(&self) -> BTreeMap<String, String> {
        self.inner.state().tracked.iter().map(|(file, print)| (file.clone(), print.clone())).collect()
    }
}

impl OutsideSyncSource for ChangeTracker {
    /// 고정하기 직전의 바깥 동기화: `sync`의 결과(바뀐 파일·거절)는 버리고 읽기 실패만 `Err`로 돌려준다. `Workspace`가 약한 참조로 부른다
    fn sync(&self) -> BoxFuture<Result<(), String>> {
        let inner = self.inner.clone();
        Box::pin(async move { inner.sync().await.map(|_| ()) })
    }
}

impl Inner {
    fn state(&self) -> MutexGuard<'_, State> {
        // 표는 한 칸씩만 바뀌므로 잠금을 쥔 채 패닉해도 중간 상태가 없다. 독을 무시하고 이어 간다
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    async fn sync(&self) -> Result<SyncOutcome, String> {
        // "처음 본 때"는 읽기 전에 정한다(Node의 `#started`). 읽기가 실패해도 지나간 것으로 센다
        let first = {
            let mut state = self.state();
            let first = !state.started;
            state.started = true;
            first
        };
        // 읽는 동안에는 상태를 쥐지 않는다. 읽기 실패는 그대로 `Err`다("변경 없음"으로 접지 않는다)
        let listed = (self.pending)().await?;
        let files: Vec<String> = listed.into_iter().filter(|file| !file.ends_with('/')).collect();
        let prints = (self.fingerprint)(files.clone()).await?;
        Ok(self.apply(first, &files, &prints))
    }

    /// 표를 고치는 구간. 기다림이 없다
    fn apply(&self, first: bool, files: &[String], prints: &BTreeMap<String, String>) -> SyncOutcome {
        let mut state = self.state();
        let mut changed = Vec::new();
        let mut rejected = Vec::new();
        // 지난번에 알렸는데 지금은 변경 목록에 없는 파일(되돌려 놓았다)은 더 따라가지 않는다
        let listed: HashSet<&str> = files.iter().map(String::as_str).collect();
        state.tracked.retain(|file, _| listed.contains(file.as_str()));
        for file in files {
            let print = prints.get(file).map(String::as_str).unwrap_or("missing");
            if state.tracked.get(file).map(String::as_str) == Some(print) {
                continue;
            }
            // 링크는 검증 대상으로 받지 않는다. 게이트는 링크 너머의 내용을 보고 통과시키는데 체크포인트에는 링크만 들어간다
            let outcome = if print.starts_with("link:") { Err(WorkspaceError(format!("{file}: 링크는 검증할 수 없습니다"))) } else { self.workspace.track_external_changes(std::slice::from_ref(file)) };
            match outcome {
                Ok(()) => {
                    state.tracked.insert(file.clone(), print.to_owned());
                    changed.push(file.clone());
                }
                Err(_) => {
                    state.tracked.remove(file);
                    if first && self.tolerate_existing {
                        state.tolerated_rejects.insert(file.clone(), print.to_owned());
                    } else if state.tolerated_rejects.get(file).map(String::as_str) != Some(print) {
                        rejected.push(file.clone());
                    }
                }
            }
        }
        changed.sort_by(|a, b| js::cmp_utf16(a, b));
        rejected.sort_by(|a, b| js::cmp_utf16(a, b));
        SyncOutcome { changed, rejected }
    }
}
