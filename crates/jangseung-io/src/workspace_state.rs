//! 작업 공간(`packages/agent/src/workspace.ts`의 `Workspace`) 가운데 **터미널 길이 쓰는 상태**(H4a, #1613, ADR-283): 바뀐 파일 표와 버전, 실행 시작 때 고정한 요구사항 문서,
//! 보호 경로 규칙과 쓰기 직전 고정값, 그 앞의 바깥 동기화, 도구 밖 변경 알림. `--engine rust`에서는 Rust가 이 객체를 소유한다(결정 E1, #1300).
//! 옮기지 않은 것: `read`·`write`·`edit`·`remove`·`list`·`search`(H7·서버 변경이 필요해질 때). **어디에도 잇지 않았다**(시험이 부른다).
//!
//! 같은 파일을 읽는 구현이 둘로 갈리지 않게 [`crate::workspace_io`]의 [`PinStore`]·`resolve`·`read_project_file`을 그대로 쓴다(ADR-196). 경로 거절은
//! `jangseung_guard::{workspace_guard, node_path, path_policy}`를 그대로 쓰고 새 꼴 맞추기 함수를 만들지 않는다.
//!
//! **막는 쪽과 여는 쪽(자리마다 다르다).**
//!  - 쓰기 직전 고정값은 "쓰고 되돌린 파일"을 리뷰의 `protected-paths`에서 빼 주는 **여는 쪽** 판정이다. 그래서 모르면 "바뀜"으로 둔다:
//!    경로를 풀지 못함·링크·일반 파일 아님·상한 초과·읽지 못함·이미 바뀐 표에 있음·바깥 동기화 실패(또는 동기화 쪽이 사라짐·패닉)는 고정하지 않고
//!    `pin_unpinned`로 적어 나중의 쓰기가 이미 바뀐 내용을 고정값으로 삼지 못하게 한다. 규칙에 드는지 보는 `is_protected_path`는 거부 목록이라 넓게 맞춘다.
//!  - 도구 밖 변경 알림(`track_external_changes`)의 거절(절대 경로·루트 밖·숨긴 이름)은 막는 쪽이다. 옛 TS와 같은 입력에 같은 글로 거절한다.
//!
//! **`pin_before_write`의 순서는 바깥 동기화 → 바뀐 표 확인 → 고정이고 던지지 않는다.** 확인과 고정 사이에 기다림이 없다(Node와 같다. 상태 잠금을 쥔 채 읽는다).
//! 던지지 않는 자리는 TS와 같은 두 곳이다: 경로를 풀지 못하면(`#resolve`의 `catch`) 아무것도 적지 않고 돌아오고, 바깥 동기화가 실패하면(`catch`) 고정하지 않음으로 적는다.
//!
//! **순환을 끊는다.** 바깥 동기화는 추적기(H4b)가 하는데 추적기는 `Arc<Workspace>`를 쥔다. 클로저로 받으면 `Workspace → 클로저 → 추적기 → Workspace`로 돌아
//! 실행이 닫혀도 `Verification`이 사라지지 않는다. 그래서 [`OutsideSyncSource`]를 **약한 참조**로 받는다. 동기화 쪽이 이미 사라졌으면 동기화하지 못한 것과 같게 읽는다(닫는 쪽).

use std::collections::HashMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{Mutex, MutexGuard, PoisonError, Weak};

use jangseung_guard::{js, node_path, path_policy, requirements::REQUIREMENTS_FILE, workspace_guard};

use crate::workspace_io::{self, FileRead, PinStore};

/// `snapshot_read`가 읽는 상한(TS의 `MAX_READ_BYTES`, 256KiB)
const MAX_READ_BYTES: f64 = 256.0 * 1024.0;

/// Rust의 `workspace_io`는 POSIX 전용이다(Windows는 모두 닫힌 쪽으로 실패한다). TS의 `path.sep === '\\'`는 여기서 거짓이다
const BACKSLASH_SEP: bool = false;

const UNPINNED_SYNC: &str = "도구 밖 변경을 옮기지 못했습니다";
const UNPINNED_CHANGED: &str = "이미 바뀐 파일입니다";

pub type BoxFuture<T> = Pin<Box<dyn Future<Output = T> + Send + 'static>>;

/// 고정하기 직전에 도구 밖 변경을 먼저 바뀐 표로 옮기는 쪽(추적기의 `sync`). `Workspace`는 이것을 **약한 참조**로만 쥔다.
pub trait OutsideSyncSource: Send + Sync {
    fn sync(&self) -> BoxFuture<Result<(), String>>;
}

/// 글은 TS `WorkspaceError`의 메시지와 같다
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkspaceError(pub String);

impl std::fmt::Display for WorkspaceError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for WorkspaceError {}

/// `snapshot_read`의 결과(TS `RegularFileRead`): 없음, 읽은 글, 읽지 않은 이유
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SnapshotRead {
    Missing,
    Text(String),
    Irregular(String),
}

#[derive(Default)]
struct State {
    /// 파일 → 마지막으로 바뀐 시점의 버전
    /// (TS의 `#deleted`는 `remove`가 쓰고 `deletedFiles`만 읽는다. 둘 다 옮기지 않았으므로 두지 않는다)
    changed: HashMap<String, u64>,
    version: u64,
    snapshots: HashMap<String, SnapshotRead>,
    pins: PinStore,
    protected_rules: Vec<String>,
    outside_sync: Option<Weak<dyn OutsideSyncSource>>,
}

pub struct Workspace {
    root: PathBuf,
    state: Mutex<State>,
}

impl Workspace {
    /// `path.resolve(root)`와 같다: 상대 경로면 지금 폴더를 붙여 정리한다
    pub fn new(root: &Path) -> Self {
        let cwd = std::env::current_dir().map(|dir| dir.to_string_lossy().into_owned()).unwrap_or_else(|_| "/".to_owned());
        let resolved = node_path::resolve(&cwd, &[&root.to_string_lossy()]);
        Self { root: PathBuf::from(resolved), state: Mutex::new(State::default()) }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    fn state(&self) -> MutexGuard<'_, State> {
        // 잠금을 쥔 채 패닉해도 표는 한 칸씩만 바뀌므로 중간 상태가 없다. 독을 무시하고 이어 간다
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// `requirements_baseline`: 바깥 `None`은 인자를 주지 않음(디스크를 지금 읽어 고정), `Some(None)`은 `null`(체크포인트에 문서가 없음), `Some(Some(글))`은 그 글.
    /// 준 값은 이미 고정한 값을 덮어쓴다. 주지 않으면 처음 한 번만 읽는다(TS와 같다)
    pub fn begin_run(&self, requirements_baseline: Option<Option<String>>) -> Result<(), WorkspaceError> {
        match requirements_baseline {
            Some(baseline) => {
                let snapshot = match baseline {
                    None => SnapshotRead::Missing,
                    Some(content) => SnapshotRead::Text(content),
                };
                self.state().snapshots.insert(node_path::normalize(REQUIREMENTS_FILE), snapshot);
                Ok(())
            }
            None => self.snapshot_read(REQUIREMENTS_FILE).map(|_| ()),
        }
    }

    /// 파일의 지금 내용을 **처음 부른 때 한 번만** 읽어 고정한다. 프로젝트 루트 기준 상대 경로만 받는다(허용 목록: 모르는 꼴은 거절)
    pub fn snapshot_read(&self, file: &str) -> Result<SnapshotRead, WorkspaceError> {
        let normalized = node_path::normalize(file);
        if !workspace_guard::is_inside_relative(&normalized, BACKSLASH_SEP) {
            return Err(WorkspaceError(format!("{file}: 프로젝트 루트 기준 상대 경로를 쓰세요")));
        }
        let mut state = self.state();
        if let Some(snapshot) = state.snapshots.get(&normalized) {
            return Ok(snapshot.clone());
        }
        let snapshot = self.read_project_text(&normalized);
        state.snapshots.insert(normalized, snapshot.clone());
        Ok(snapshot)
    }

    /// TS `readProjectFileSync`: 정리한 경로를 한 번 더 안쪽인지 보고 링크 없이 읽는다. 글자로 바꾼다(`Buffer.toString('utf8')`)
    fn read_project_text(&self, relative: &str) -> SnapshotRead {
        let normalized = node_path::normalize(relative);
        if !workspace_guard::is_inside_relative(&normalized, BACKSLASH_SEP) {
            return SnapshotRead::Irregular("프로젝트 밖 경로입니다".to_owned());
        }
        match workspace_io::read_project_file(&self.root, &normalized, MAX_READ_BYTES) {
            FileRead::Missing => SnapshotRead::Missing,
            FileRead::Bytes { content, .. } => SnapshotRead::Text(String::from_utf8_lossy(&content).into_owned()),
            FileRead::Irregular(reason) => SnapshotRead::Irregular(reason),
        }
    }

    pub fn version(&self) -> u64 {
        self.state().version
    }

    /// 보호 경로 규칙을 알린다. 규칙이 비면 아무것도 고정하지 않는다
    pub fn watch_protected_paths(&self, rules: Vec<String>) {
        self.state().protected_rules = rules;
    }

    /// 고정하기 직전에 부를 바깥 동기화를 정한다(약한 참조: 순환을 끊는다). 다시 부르면 바꾼다
    pub fn use_outside_sync(&self, source: Weak<dyn OutsideSyncSource>) {
        self.state().outside_sync = Some(source);
    }

    /// 보호 경로 파일의 내용을 이 실행에서 **처음 쓰기 직전에 한 번** 고정한다. 던지지 않는다 — 고정하지 못해도 쓰기는 막지 않고, 그 파일이 바뀐 것으로 남을 뿐이다
    pub async fn pin_before_write(&self, file: &str) {
        if self.state().protected_rules.is_empty() {
            return;
        }
        // TS `#resolve`를 감싼 `catch`와 같은 자리다: 경로를 풀지 못하면 적지 않고 돌아온다
        let Ok(relative) = self.resolve_for_pin(file) else {
            return;
        };
        self.pin(&relative).await;
    }

    async fn pin(&self, relative: &str) {
        let (rules, source) = {
            let state = self.state();
            if state.protected_rules.is_empty() || state.pins.contains(relative) {
                return;
            }
            (state.protected_rules.clone(), state.outside_sync.clone())
        };
        // 거부 목록 쪽 맞춤이다: 넓게 맞아도 읽는 파일이 하나 늘 뿐이다
        if !rules.iter().any(|rule| path_policy::is_protected_path(relative, rule, BACKSLASH_SEP)) {
            return;
        }
        // 1) 바깥 동기화. 실패(또는 동기화 쪽이 사라짐·패닉)하면 고정하지 않고 적는다. 동기화를 한 번도 정하지 않았으면 건너뛴다(TS의 `?.()`)
        let synced = match source {
            None => Ok(()),
            Some(weak) => run_outside_sync(weak).await,
        };
        // 2) 바뀐 표 확인과 3) 고정은 한 잠금 안에서 한다. 사이에 다른 훅의 `track_external_changes`가 끼면 이미 바뀐 내용이 "원래 내용"으로 고정된다
        let mut state = self.state();
        if synced.is_err() {
            state.pins.pin_unpinned(relative, UNPINNED_SYNC);
            return;
        }
        if state.changed.contains_key(relative) {
            state.pins.pin_unpinned(relative, UNPINNED_CHANGED);
            return;
        }
        state.pins.pin(&self.root, relative);
    }

    /// TS `#resolve(file, { mustExist: false })`의 값: 실제 저장 이름(루트 기준 `/` 구분). 루트 자신이면 빈 글자.
    /// 확인하는 쪽(글자 검사·안쪽 확인·숨긴 이름)과 실제로 읽는 쪽(`workspace_io::resolve`)이 같은 입력을 같게 읽는다
    fn resolve_for_pin(&self, file: &str) -> Result<String, WorkspaceError> {
        if workspace_guard::input_problem(file, BACKSLASH_SEP, false) != 0 {
            return Err(WorkspaceError(format!("{file}: 경로를 쓸 수 없습니다")));
        }
        let relative = self.relative_inside(&[file])?;
        if relative.split('/').any(workspace_guard::is_denied) {
            return Err(WorkspaceError(format!("{file}: 생성물이나 비밀 파일 경로는 다룰 수 없습니다")));
        }
        workspace_io::resolve(&self.root, &relative, false).map_err(|failure| WorkspaceError(format!("{file}: {}", failure.code())))
    }

    /// `path.resolve(root, ...parts)`가 프로젝트 안일 때 `path.relative(root, 그것)`. 밖이면 오류(허용 목록: 모르면 밖)
    fn relative_inside(&self, parts: &[&str]) -> Result<String, WorkspaceError> {
        let (cwd, root) = (self.cwd(), self.root.to_string_lossy().into_owned());
        let mut all = vec![root.as_str()];
        all.extend_from_slice(parts);
        let absolute = node_path::resolve(&cwd, &all);
        let relative = node_path::relative(&cwd, &root, &absolute);
        if !workspace_guard::is_inside_relative(&relative, BACKSLASH_SEP) {
            return Err(WorkspaceError(format!("{}: 프로젝트 밖 경로입니다", parts.last().copied().unwrap_or(""))));
        }
        Ok(relative)
    }

    fn cwd(&self) -> String {
        std::env::current_dir().map(|dir| dir.to_string_lossy().into_owned()).unwrap_or_else(|_| "/".to_owned())
    }

    /// `files` 가운데 쓰기 직전 고정값이 있고 지금 내용이 그 고정값과 바이트까지 같은 파일. 열린 쪽 판정이라 모르면 같다고 하지 않는다
    pub fn restored_protected_files(&self, files: &[String]) -> Vec<String> {
        self.state().pins.restored(&self.root, files)
    }

    /// 에이전트 도구를 거치지 않은 변경을 바뀐 표에 알린다. 파일 내용은 읽지 않는다. **하나가 거절되면 그 앞에서 이미 적은 것은 남는다**(TS와 같다)
    pub fn track_external_changes(&self, files: &[String]) -> Result<(), WorkspaceError> {
        let mut state = self.state();
        for file in files {
            let relative = self.normalize_external(file)?;
            state.version += 1;
            let version = state.version;
            state.changed.insert(relative, version);
        }
        Ok(())
    }

    /// TS `#normalizeExternal`: 바깥에서 온 경로를 루트 기준 상대 경로로 정리한다. 절대 경로·루트 밖·루트 자신·숨긴 이름은 거절한다
    fn normalize_external(&self, file: &str) -> Result<String, WorkspaceError> {
        if workspace_guard::input_problem(file, BACKSLASH_SEP, true) != 0 {
            return Err(WorkspaceError(format!("{file}: 프로젝트 루트 기준 상대 경로를 쓰세요")));
        }
        let slashed = file.replace('\\', "/");
        let normalized = slashed.strip_prefix("./").unwrap_or(&slashed);
        let relative = self.relative_inside(&[normalized]).map_err(|_| WorkspaceError(format!("{file}: 프로젝트 밖 경로입니다")))?;
        if relative.is_empty() {
            return Err(WorkspaceError(format!("{file}: 프로젝트 루트 자체는 다룰 수 없습니다")));
        }
        if relative.split('/').any(workspace_guard::is_denied) {
            return Err(WorkspaceError(format!("{file}: 생성물이나 비밀 파일 경로는 다룰 수 없습니다")));
        }
        Ok(relative)
    }

    /// 이번 실행에서 만들거나 고친 파일(UTF-16 순서)
    pub fn changed_files(&self) -> Vec<String> {
        sort_utf16(self.state().changed.keys().cloned().collect())
    }

    /// 주어진 버전 이후에 바뀐 파일(UTF-16 순서)
    pub fn changed_since(&self, version: u64) -> Vec<String> {
        sort_utf16(self.state().changed.iter().filter(|(_, changed_at)| **changed_at > version).map(|(file, _)| file.clone()).collect())
    }
}

/// 동기화를 따로 띄운 작업에서 돌려 패닉도 실패로 읽는다. 동기화 쪽이 사라졌으면 실패다(닫는 쪽)
async fn run_outside_sync(weak: Weak<dyn OutsideSyncSource>) -> Result<(), String> {
    let Some(source) = weak.upgrade() else {
        return Err("바깥 동기화 쪽이 사라졌습니다".to_owned());
    };
    match tokio::spawn(async move { source.sync().await }).await {
        Ok(result) => result,
        Err(_) => Err("바깥 동기화가 비정상으로 끝났습니다".to_owned()),
    }
}

fn sort_utf16(mut items: Vec<String>) -> Vec<String> {
    items.sort_by(|a, b| js::cmp_utf16(a, b));
    items
}
