//! 터미널 열기 앞 준비(H8a+b, ADR-337, #1807). 엔진이 이 컴퓨터 방식 터미널 백엔드(`HostTerminalBackend`)를 쥐고, 훅 스크립트를 돌릴 node 경로를 정하고,
//! 처리기에 감시 등록부(`with_watches`)를 꽂고, **열기 범위**를 claude-code + 이 컴퓨터 방식으로 좁힌다. 열기 라우트는 아직 501이다: 이 모듈의 `prepare_terminal_open`을 부르는 곳은
//! 시험뿐이고, 켜는 조각(H8c)이 열기 분기에서 부른다.
//!
//! **막는 검사로서 지키는 것**(AGENTS.md "막는 검사를 고칠 때")
//! - `open_scope`는 **허용 목록(여는 쪽)**이다. 넓게 맞추면 범위 밖이 범위 안이 된다. 그래서 이름은 글자 그대로(`claude-code`) 견주고(공백·대소문자·보이지 않는 글자를 다듬지 않는다),
//!   읽지 못한 값(`None`)은 모두 거절한다. `terminal_backend_reason`은 이 컴퓨터 방식의 codex·api를 통과시키므로(그것은 "띄울 수 있는 AI인가"를 묻는 다른 질문이다) 이 함수가 닫는다.
//! - `resolve_hook_node`는 **여는 쪽**이다(훅 스크립트를 돌릴 실행 파일을 정한다). 절대 경로가 아니거나, 제어 문자가 끼었거나, 실행 파일이 아니면 거절한다. 링크는 풀어 실제 경로로 쓴다
//!   (정한 뒤에 링크가 다른 파일로 바뀌어도 이 값은 그대로다). 환경 변수가 틀리면 PATH로 돌아가지 않는다(틀린 설정을 조용히 다른 파일로 바꾸지 않는다). PATH의 상대 항목은 건너뛴다(현재 폴더의 `node`를 집지 않는다).
//!   찾지 못하면 열기를 거절한다. 거절 글에는 서버의 경로를 싣지 않는다.
//! - 스크립트는 node로 받지 않는다(첫 바이트가 ELF·Mach-O여야 한다): 버전 관리자의 shim은 작업 폴더의 파일을 읽어 실제로 돌 node를 고를 수 있다.
//! - 백엔드를 한 번 만든 뒤에도 `host_backend`는 부를 때마다 node가 아직 **그 파일**인지 다시 본다: 경로뿐 아니라 신원(장치·inode·크기·ctime·mtime)까지 견준다.
//!   같은 사용자로 도는 에이전트는 사용자 소유의 node를 같은 자리에서 덮어쓸 수 있고, 덮어쓰면 ctime이 바뀐다(같은 사용자는 되돌리지 못한다). 바뀌었으면 서버를 다시 띄울 때까지 거절한다.
//!   백엔드는 바꾸지 않는다(열린 터미널의 감시 등록부를 잃지 않게). 서버는 시작할 때 한 번 정해 둔다(`main.rs`): 첫 열기 전에 PATH 앞쪽 폴더에 심은 파일이 굳지 않게.
//!
//! 옛 Node와 다르게 한 곳(의도): Node는 훅 스크립트를 자기 자신(`process.execPath`)으로 돌린다. 이 엔진은 Node가 아니라서 환경 변수 `JANGSEUNG_HOOK_NODE`(절대 경로) 또는 PATH의 `node`를 쓴다.
//! 훅 스크립트가 Node로 도는 것은 `b-studio hook` 하위 명령이 생길 때까지 받아들인다(#1806 결정 3, D6).

use std::ffi::CString;
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, PoisonError};

use super::cleanup::CleanupConfig;
use super::create::{self, TerminalMode};
use super::serve::EngineApp;
use super::terminal_host::{HostBackendConfig, HostTerminalBackend};
use super::terminal_hooks::TerminalHooks;
use super::terminal_run::RunHost;
use crate::auth::{self, Env};

/// 훅 스크립트를 돌릴 node를 가리키는 환경 변수(절대 경로)
pub const HOOK_NODE_ENV: &str = "JANGSEUNG_HOOK_NODE";

const NODE_HELP: &str = "터미널의 훅 스크립트는 node로 돕니다. node의 절대 경로를 JANGSEUNG_HOOK_NODE에 적거나 PATH에 node를 두세요";

// ───────────────────────── 열기 범위 ─────────────────────────

/// 열기 범위를 가리는 사실. 값을 읽지 못했으면 `None`이다(그러면 거절한다)
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OpenScope {
    /// 이 컴퓨터 방식 터미널인가(`false`는 컨테이너 방식)
    pub host_mode: Option<bool>,
    /// 세션의 백엔드 이름(`claude-code`만 연다)
    pub backend: Option<String>,
    /// 내 폴더 방식인가(작업 복사본이 아니다)
    pub workspace_local: Option<bool>,
    /// 쓰기 범위가 걸린 세션인가(카드 맥락)
    pub scope_bound: Option<bool>,
}

/// 이 세션의 터미널을 이 엔진이 열 수 있는가. 허용 목록: 통과하는 것은 **claude-code + 이 컴퓨터 방식 + 작업 복사본 + 카드 맥락 없음**뿐이다.
/// 그 밖(codex·api·다른 CLI·컨테이너 방식·내 폴더 방식·카드 맥락)과 읽지 못한 값은 까닭을 달아 거절한다. 부르는 쪽이 501로 답한다
pub fn open_scope(facts: &OpenScope) -> Result<(), String> {
    let Some(host_mode) = facts.host_mode else { return Err("터미널 방식을 읽지 못해 열지 않습니다".to_owned()) };
    let Some(backend) = facts.backend.as_deref() else { return Err("세션의 AI를 읽지 못해 열지 않습니다".to_owned()) };
    let Some(workspace_local) = facts.workspace_local else { return Err("세션의 작업 방식을 읽지 못해 열지 않습니다".to_owned()) };
    let Some(scope_bound) = facts.scope_bound else { return Err("세션의 쓰기 범위를 읽지 못해 열지 않습니다".to_owned()) };
    // 판정은 실행 열기의 것과 한 곳이다(`check_eligibility`): 두 길이 다른 범위를 읽지 않게
    super::terminal_run::check_eligibility(&super::terminal_run::EligibilityFacts { host_mode, backend: backend.to_owned(), workspace_local, scope_bound })
}

/// 이 서버의 터미널 방식이 이 컴퓨터 방식인가. 방식을 정할 수 없으면(터미널을 쓸 수 없는 서버·모르는 `JANGSEUNG_TERMINAL` 값) `None`이다
pub fn host_mode_of(env: &Env) -> Option<bool> {
    let terminal = create::resolve_terminal(env);
    // 닫힌 서버(인증을 켠 서버 방식·인증 설정을 읽지 못함)도 `mode`는 적혀 온다: 쓸 수 없는 서버는 정하지 못한 것으로 읽는다
    if !terminal.allowed {
        return None;
    }
    terminal.mode.map(|mode| mode == TerminalMode::Host)
}

// ───────────────────────── node 경로 ─────────────────────────

/// 정한 node 파일의 신원. 같은 사용자로 도는 에이전트는 사용자 소유의 node(nvm 등)를 같은 경로·같은 권한으로 덮어쓸 수 있다. 경로만 보면 그것을 같은 파일로 읽는다.
/// 덮어쓰면 ctime이 바뀌고, 같은 사용자는 ctime을 되돌리지 못한다. 지우고 다시 만들면 inode·ctime이 바뀐다
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct NodeIdentity {
    dev: u64,
    ino: u64,
    size: u64,
    ctime: (i64, i64),
    mtime: (i64, i64),
}

/// 기계의 실행 파일인가(ELF·Mach-O·Mach-O 묶음). 스크립트(셸 shim 등)는 받지 않는다: 버전 관리자의 shim은 훅이 도는 작업 폴더의 파일을 읽어 실제로 돌 node를 고를 수 있다
fn native_executable(head: &[u8]) -> bool {
    const MAGICS: [[u8; 4]; 8] = [
        [0x7f, b'E', b'L', b'F'],
        [0xfe, 0xed, 0xfa, 0xce],
        [0xfe, 0xed, 0xfa, 0xcf],
        [0xce, 0xfa, 0xed, 0xfe],
        [0xcf, 0xfa, 0xed, 0xfe],
        [0xca, 0xfe, 0xba, 0xbe],
        [0xca, 0xfe, 0xba, 0xbf],
        [0xbe, 0xba, 0xfe, 0xca],
    ];
    head.len() >= 4 && MAGICS.iter().any(|magic| head[..4] == magic[..])
}

/// 실행할 수 있는 일반 파일인가(링크는 따라간다). 통과하면 링크를 푼 실제 경로와 그 파일의 신원. 거절 글에 경로를 싣지 않는다.
/// 신원과 첫 바이트는 연 파일 하나에서 읽는다(확인한 파일과 신원을 적은 파일이 같게)
fn check_node_file(path: &str) -> Result<(String, NodeIdentity), String> {
    use std::io::Read as _;
    use std::os::unix::fs::MetadataExt as _;
    let given = Path::new(path);
    if !given.is_absolute() {
        return Err("절대 경로가 아닙니다".to_owned());
    }
    if path.chars().any(char::is_control) {
        return Err("제어 문자가 들어 있습니다".to_owned());
    }
    let real = std::fs::canonicalize(given).map_err(|_| "그 자리에 파일이 없거나 읽을 수 없습니다".to_owned())?;
    let mut file = std::fs::File::open(&real).map_err(|_| "그 자리에 파일이 없거나 읽을 수 없습니다".to_owned())?;
    let meta = file.metadata().map_err(|_| "파일 정보를 읽을 수 없습니다".to_owned())?;
    if !meta.is_file() {
        return Err("일반 파일이 아닙니다".to_owned());
    }
    // 실행 권한은 이 프로세스의 사용자 기준으로 본다(`access(X_OK)`)
    let c_path = CString::new(real.as_os_str().as_bytes()).map_err(|_| "제어 문자가 들어 있습니다".to_owned())?;
    if unsafe { libc::access(c_path.as_ptr(), libc::X_OK) } != 0 {
        return Err("실행 권한이 없습니다".to_owned());
    }
    let mut head = [0u8; 4];
    let read = file.read(&mut head).map_err(|_| "파일을 읽을 수 없습니다".to_owned())?;
    if !native_executable(&head[..read]) {
        return Err("기계의 실행 파일이 아닙니다(스크립트·shim은 쓰지 않습니다)".to_owned());
    }
    let identity = NodeIdentity { dev: meta.dev(), ino: meta.ino(), size: meta.size(), ctime: (meta.ctime(), meta.ctime_nsec()), mtime: (meta.mtime(), meta.mtime_nsec()) };
    let real = real.to_str().map(str::to_owned).ok_or_else(|| "경로가 UTF-8이 아닙니다".to_owned())?;
    Ok((real, identity))
}

/// 훅 스크립트를 돌릴 node의 실제 절대 경로를 정한다. 순서: `JANGSEUNG_HOOK_NODE`(있으면 그것만, 틀리면 거절) → `process_env`의 PATH에서 처음 찾은 실행 파일 `node`.
/// 환경 변수의 빈 값은 없는 것으로 읽는다(다른 설정 값과 같다). 찾지 못하면 `Err`다
pub fn resolve_hook_node(env: &Env, process_env: &[(String, String)]) -> Result<String, String> {
    resolve_hook_node_identity(env, process_env).map(|(path, _)| path)
}

/// `resolve_hook_node`와 같고, 정한 파일의 신원을 함께 준다(`host_backend`가 기억해 두고 다시 견준다)
fn resolve_hook_node_identity(env: &Env, process_env: &[(String, String)]) -> Result<(String, NodeIdentity), String> {
    let configured = env.get(HOOK_NODE_ENV).map(jangseung_guard::js::trim).filter(|value| !value.is_empty());
    if let Some(value) = configured {
        return check_node_file(value).map_err(|reason| format!("{HOOK_NODE_ENV}가 쓸 수 있는 node가 아닙니다({reason}). {NODE_HELP}"));
    }
    let path = jangseung_guard::env_name::lookup_env_pairs(process_env, "PATH").unwrap_or("");
    for dir in path.split(':') {
        // 빈 항목과 상대 항목은 현재 폴더를 가리킬 수 있다: 건너뛴다
        if !Path::new(dir).is_absolute() {
            continue;
        }
        let candidate: PathBuf = Path::new(dir).join("node");
        if let Some(candidate) = candidate.to_str() {
            if let Ok(found) = check_node_file(candidate) {
                return Ok(found);
            }
        }
    }
    Err(format!("node를 찾지 못했습니다. {NODE_HELP}"))
}

// ───────────────────────── 엔진이 쥐는 것 ─────────────────────────

/// 준비하지 못한 까닭. `status`는 열기 응답의 상태 코드다
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OpenRefusal {
    pub status: u16,
    pub message: String,
}

impl OpenRefusal {
    fn new(status: u16, message: impl Into<String>) -> Self {
        Self { status, message: message.into() }
    }
}

/// 열 준비가 끝난 것: 백엔드와, 같은 감시 등록부를 꽂은 세션 처리기
pub struct PreparedOpen {
    pub backend: Arc<HostTerminalBackend>,
    pub handlers: Arc<TerminalHooks>,
}

impl EngineApp {
    /// 이 서버의 이 컴퓨터 방식 터미널 백엔드. 처음 부를 때 만들고 그 뒤로는 같은 것을 준다(감시 등록부와 준비한 관문의 기억이 한 곳에 있게).
    /// 만들지 못하면(node·관문 폴더) 까닭을 돌려주고 기억하지 않는다. 만든 뒤에도 부를 때마다 node가 아직 쓸 수 있는지 다시 본다
    pub fn host_backend(&self) -> Result<Arc<HostTerminalBackend>, String> {
        let mut cell = self.host_backend_cell().lock().unwrap_or_else(PoisonError::into_inner);
        if let Some((existing, pinned)) = cell.as_ref() {
            // 정한 뒤에 node가 지워졌거나, 실행 파일이 아니게 됐거나, 다른 파일이 되었거나, 같은 자리에서 내용이 바뀌었으면 거절한다. 백엔드는 바꾸지 않는다
            return match check_node_file(existing.node_path()) {
                Ok((real, identity)) if real == existing.node_path() && identity == *pinned => Ok(existing.clone()),
                Ok(_) => Err(format!("정해 둔 node가 다른 파일로 바뀌었거나 내용이 바뀌었습니다. 서버를 다시 띄우세요. {NODE_HELP}")),
                Err(reason) => Err(format!("정해 둔 node를 더는 쓸 수 없습니다({reason}). {NODE_HELP}")),
            };
        }
        let process_env = self.process_env();
        let (node_path, identity) = resolve_hook_node_identity(self.env(), &process_env)?;
        let gateway_root = CleanupConfig::from_env(self.env())?.gateway_root.clone();
        let env = self.env().clone();
        let config = HostBackendConfig {
            // 인증을 끈 개인 PC 모드에서만 준비한다(옛 `localFolderAllowed`). 부를 때마다 읽는다
            local_folder_allowed: Arc::new(move || auth::auth_mode_name(&env) == Some("none")),
            gateway_root,
            node_path,
            env: process_env,
            account_dir: None,
        };
        let backend = Arc::new(HostTerminalBackend::new(config));
        *cell = Some((backend.clone(), identity));
        Ok(backend)
    }

    /// 열기 앞 준비: 세션을 확인하고, 열기 범위를 보고(`open_scope`), 백엔드를 쥐고, 감시 등록부를 꽂은 처리기를 만든다. 열기 분기(H8c)가 부른다. **아무것도 만들거나 띄우지 않는다**(관문·터미널·파일).
    /// 거절은 모두 닫는 쪽이다: 범위 밖·읽지 못함·node 없음은 501, 열 수 없는 세션(없음·이 서버가 만들지 않음·멈춤)은 409다. 거절 글에 서버의 경로를 싣지 않는다
    pub async fn prepare_terminal_open(self: &Arc<Self>, id: &str) -> Result<PreparedOpen, OpenRefusal> {
        let host = self.terminal_run_host(id).await.map_err(|_| OpenRefusal::new(409, "열 수 있는 세션이 아닙니다(없거나 이 서버가 만들지 않았거나 멈췄습니다)"))?;
        if !host.still_current() {
            return Err(OpenRefusal::new(409, "열 수 있는 세션이 아닙니다(없거나 이 서버가 만들지 않았거나 멈췄습니다)"));
        }
        let facts = host.eligibility();
        // 방식은 `terminal_run_host`가 읽는 값과 따로 읽는다: 읽지 못하면(터미널을 쓸 수 없는 서버) 거절한다
        let host_mode = host_mode_of(self.env());
        let scope = OpenScope { host_mode, backend: Some(facts.backend), workspace_local: Some(facts.workspace_local), scope_bound: Some(facts.scope_bound) };
        open_scope(&scope).map_err(|reason| OpenRefusal::new(501, reason))?;
        let backend = self.host_backend().map_err(|reason| OpenRefusal::new(501, reason))?;
        let handlers = self.terminal_handlers_watched(id, backend.watches()).await.map_err(|_| OpenRefusal::new(409, "세션 표를 읽지 못해 열지 않습니다"))?;
        Ok(PreparedOpen { backend, handlers })
    }
}
