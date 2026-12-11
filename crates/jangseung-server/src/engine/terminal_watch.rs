//! 이 컴퓨터 방식 세션 터미널의 감시(ADR-277, #1598). 옛 구현은 `apps/studio/lib/server/session-terminal.ts`의 `HOST_BACKEND.watch`와 `packages/sandbox/src/host-terminal.ts`의
//! `listProcesses`·`findUnhookedCliByArgv` 호출 자리다. **어디에도 잇지 않았다**(라우트·세션 상태·이벤트에 잇는 일은 뒤 조각).
//!
//! 감시는 두 가지를 본다. 관문 폴더가 쓴 그대로인지(다르면 같은 `expected`로 되돌린다), PTY 아래에서 우리 설정이 붙지 않은 CLI가 도는지.
//! 판정은 코어(`jangseung_session::terminal::watch`)가 한다(`watch_file_round`·`watch_ps_round`·`cli_candidates`·`hooked_argv`). 여기는 **검사하고, 주기를 돌리고, 결과를 넘기고, 멈추는 것**만 한다.
//!
//! **막는 검사다(위반 감지). 호출부마다 막는 쪽인지 여는 쪽인지**
//! - 파일 검사: 거부 목록 쪽이다(다르면 위반). 읽지 못한 파일은 `check_gateway_config`가 위반으로 센다. 검사 자체가 죽으면 `Failed`(믿을 수 없음)이고 통과가 아니다
//! - 프로세스 검사: 후보(ps 한 줄, 넓게)는 막는 쪽이고, "붙었다"로 가르는 `hooked_argv`는 **여는 쪽**이라 진짜 argv로 좁게 본다. ps 한 줄은 따옴표를 잃어
//!   요청 글에 든 `--settings <경로>`가 진짜 옵션처럼 보이므로(코어 문서의 알려진 한계) 후보를 가르는 데 쓰지 않는다. 후보의 argv를 읽지 못하면 건너뛰지 않고 검사 실패다(끝난 후보만 건너뛴다)
//! - "하나라도 맞으면 통과"가 아니다: 위반이 하나라도 있으면 위반이다. 확인하지 못한 것(ps 실패·출력 상한 초과·pid 모름·argv 읽기 실패)은 통과가 아니라 "믿을 수 없음"이다
//!
//! **같은 `expected`**: 검사(`SavedGateway::violations`)와 복구(`SavedGateway::restore`)는 준비 때 만든 같은 맵을 쓴다. 복구한 뒤에는 **같은 맵으로 다시 검사**해 깨끗하지 않으면
//! 되돌렸다고 말하지 않고 사유와 함께 되돌리지 못했다고 보고한다. 복구는 링크를 따라가지 않는다(`prepare_gateway_dir`·`write_gateway_files`가 집행한다).
//! 기억 맵에서 이미 지워진(세션이 끝난) 관문은 다시 만들지 않는다: 감시가 지운 토큰 파일을 되살리지 않는다.
//!
//! **주기(Node와 다르게 한 곳)**: `notify` 의존성을 더하지 않고 관문 파일은 0.5초, 프로세스는 3초 주기로 본다. Node는 3초 주기에 `fs.watch` 신호를 250ms로 모아 검사했다.
//! 변조 감지가 Node보다 최대 0.5초 늦을 수 있고, 파일 몇 개를 읽는 비용(0.5초마다)은 재지 않았다. 열기·턴 끝의 `recheck`는 두 가지를 모두 한 번 더 본다.
//!
//! **겹침·다시 돌기**: 검사는 한 일꾼이 차례로 돈다(겹치지 않는다). 도는 중에 `recheck`가 오면 끝난 뒤 한 번만 다시 돈다(여러 요청은 묶인다). `recheck`는
//! "이 부름 뒤에 시작한 검사가 끝났다"까지 기다린다. 주기는 `MissedTickBehavior::Skip`이라 오래 걸린 검사 뒤에 밀린 주기를 몰아 돌지 않는다.
//!
//! **멈춤**: `HostWatch`를 멈추거나 버리면(`Drop`) 일꾼 작업이 취소되어 타이머가 서고, 기다리던 `ps` 읽기 Future가 버려져 자식(`kill_on_drop`)이 정리된다.
//! 기다리던 `recheck`는 풀린다. 일꾼이 패닉하면 같은 정리가 돌고 보기(`view`)에 "멈췄다"는 사유가 남는다(조용한 통과가 아니다).
//! 알려진 한계: `spawn_blocking`으로 돌던 파일 검사·복구·argv 읽기는 취소되지 않고 끝까지 돈다(짧다).
//!
//! **되돌리지 못한 위반의 보고(Node와 다르게 한 곳, ADR-342, #1813)**: 되돌리지 못한 관문 파일(`Unrestored`)은 주기마다 같은 위반으로 잡힌다.
//! 코어(`watch_file_round`)는 그때마다 알릴 글을 내고(Node도 그 코어를 같은 규칙으로 쓴다), 그대로 넘기면 화면 경고·세션 위반·담아 둔 위반 덮음 로그가 0.5초마다 되풀이된다.
//! 그래서 이 감시는 **마지막으로 알린 되돌리지 못함 글**을 기억해 같은 글은 다시 넘기지 않는다(`UnrestoredMemo`). 글(파일 이름·사유)이 바뀌면 다시 알린다.
//! 관문 파일이 원래대로 돌아오거나 되돌려지면(`FileState::Ok`) 기억을 지운다. 검사가 실패한 회차(`Failed`)는 기억을 그대로 둔다(확인하지 못했지 돌아온 것이 아니다).
//! **보고만 줄인다**: 상태(`WatchState`)는 코어가 낸 그대로 둔다. 살아 있는 위반·믿을 수 없다는 사유(`view`)는 그대로라 실행 열기·턴 끝은 여전히 막고, 프로세스 쪽 알림은 건드리지 않는다.
//!
//! **복구 실패 사유의 글(#1836)**: 복구 오류는 Node 글처럼 "제목\n상세"이고 상세가 서버의 관문 폴더 경로다(링크·만들기·기억한 자리와 다름).
//! 이 사유는 되돌리지 못함 글로 화면 경고·세션 위반·살아 있는 위반에 실리므로 **첫 줄(제목)만** 싣고, 경로가 든 전체 글은 서버 로그로 보낸다(`restore_failure_text`).
//! 제목은 사유마다 다르다(링크·만들기·기억한 자리와 다름·이미 지움·OS 오류). **글만 바꾼다**: 위반 상태·살아 있는 위반·막기는 그대로다.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use jangseung_io::host_gateway::GatewayIoError;
use jangseung_session::terminal::gateway::{CliKind, MCP_FILE, SETTINGS_FILE};
use jangseung_session::terminal::watch::{descendants, health_problems, hooked_argv, looks_like_agent_cli, live_violations, watch_file_round, watch_ps_round, CliKind as WatchKind, FileCheck, FileState, Process, PsCheck, PsState, WatchState};
use tokio::io::AsyncReadExt;
use tokio::process::Command;
use tokio::sync::{watch, Notify};
use tokio::task::JoinHandle;

use super::terminal_core::BoxFut;
use super::terminal_host::{HostGateways, SavedGateway};

/// 관문 파일을 보는 주기
pub const FILE_INTERVAL: Duration = Duration::from_millis(500);
/// 프로세스를 보는 주기
pub const PS_INTERVAL: Duration = Duration::from_secs(3);
/// `ps` 출력의 상한. 넘으면 믿을 수 없다(읽기 전에 본다: 상한까지만 읽고 멈춘다). 프로세스 천 개에 줄마다 몇백 바이트가 보통이고 이보다 훨씬 작다
pub const PS_OUTPUT_CAP: usize = 8 * 1024 * 1024;
/// `ps`가 끝나기를 기다리는 시간
pub const PS_TIMEOUT: Duration = Duration::from_secs(10);

/// 감시 한 바퀴의 마감. 넘으면 그 바퀴는 "믿을 수 없음"으로 닫는다(막힌 읽기가 감시를 멈추지 못하게)
pub const ROUND_DEADLINE: Duration = Duration::from_secs(20);

pub const WATCH_ENDED: &str = "관문 감시가 멈췄습니다";

#[derive(Clone, Copy, Debug)]
pub struct WatchConfig {
    pub file_interval: Duration,
    pub ps_interval: Duration,
    /// 한 바퀴의 마감
    pub round_deadline: Duration,
}

impl Default for WatchConfig {
    fn default() -> Self {
        Self { file_interval: FILE_INTERVAL, ps_interval: PS_INTERVAL, round_deadline: ROUND_DEADLINE }
    }
}

// ───────────────────────── 프로세스 읽기 ─────────────────────────

/// `ps -A -o pid=,ppid=`의 한 줄: 숫자 둘뿐이다. 그 밖의 줄(인자 글·이어지는 줄·숫자 하나·숫자 셋 이상·음수·넘치는 수)은 읽지 못한 줄이다
fn parse_ps_line(line: &str) -> Result<Process, String> {
    let mut words = line.split_whitespace();
    let (Some(pid), Some(ppid), None) = (words.next(), words.next(), words.next()) else {
        return Err(format!("ps 출력의 줄을 읽지 못했습니다: {}", line.chars().take(40).collect::<String>()));
    };
    let number = |text: &str| -> Result<i64, String> {
        if text.is_empty() || !text.bytes().all(|byte| byte.is_ascii_digit()) {
            return Err(format!("ps 출력의 숫자를 읽지 못했습니다: {}", text.chars().take(40).collect::<String>()));
        }
        text.parse::<i64>().map_err(|_| "ps 출력의 숫자가 너무 큽니다".to_owned())
    };
    Ok(Process { pid: number(pid)?, ppid: number(ppid)?, args: String::new() })
}

/// `ps -A -o pid=,ppid=`의 출력을 프로세스 목록으로 읽는다. **자유 글(인자)이 나오지 않는 두 열만 읽는다**: 인자에 줄바꿈과 `숫자 숫자 …`를 넣어 가짜 행을 만드는 길이 없다(보안 검토).
/// 읽을 수 없는 줄이 하나라도 있거나, 같은 pid가 두 번 나오거나(가짜 행이 진짜 행을 덮거나 나란히 놓여 나무에서 프로세스를 빼는 것을 막는다), 한 줄도 없으면 `Err`다.
/// 건너뛰는 줄이 없다. 인자는 나무를 만든 뒤 후보마다 진짜 argv로 읽는다(`ProcessSource::argv`)
pub fn parse_ps(bytes: &[u8]) -> Result<Vec<Process>, String> {
    let text = String::from_utf8_lossy(bytes);
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for line in text.split('\n') {
        if line.trim().is_empty() {
            continue;
        }
        let process = parse_ps_line(line)?;
        if !seen.insert(process.pid) {
            return Err(format!("ps 출력에 pid {}가 두 번 나왔습니다", process.pid));
        }
        out.push(process);
    }
    if out.is_empty() {
        return Err("ps 출력에 프로세스가 없습니다".to_owned());
    }
    Ok(out)
}

/// 프로세스를 읽는 자리. 시험은 가짜를 넣는다
pub trait ProcessSource: Send + Sync {
    /// 모든 프로세스의 pid·ppid(`ps -A -o pid=,ppid=`, 인자는 비어 있다). 실패·시간 초과·출력 상한 초과는 `Err`다(믿을 수 없음)
    fn list(&self) -> BoxFut<'_, Result<Vec<Process>, String>>;
    /// 프로세스의 진짜 argv. 끝났으면 `Ok(None)`, 읽지 못하면 `Err`. **블로킹**이다(감시가 `spawn_blocking`에서 부른다)
    fn argv(&self, pid: i64) -> Result<Option<Vec<String>>, String>;
}

/// 진짜 `ps`와 진짜 argv
pub struct SystemProcesses {
    program: PathBuf,
    cap: usize,
    timeout: Duration,
}

impl SystemProcesses {
    pub fn new() -> Self {
        Self::with_program("ps", PS_OUTPUT_CAP, PS_TIMEOUT)
    }

    /// `ps` 자리에 다른 실행 파일을 둔다(시험). 인자는 늘 `-A -o pid=,ppid=,args=`다
    pub fn with_program(program: impl Into<PathBuf>, cap: usize, timeout: Duration) -> Self {
        Self { program: program.into(), cap, timeout }
    }

    async fn read_list(&self) -> Result<Vec<Process>, String> {
        let mut command = Command::new(&self.program);
        // 인자 배열이다. 셸 글로 잇지 않는다. 읽는 쪽이 멈추면(상한·시간·Future 버려짐) 자식을 죽인다
        command.args(["-A", "-o", "pid=,ppid="]).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).kill_on_drop(true);
        let mut child = command.spawn().map_err(|error| format!("ps를 띄우지 못했습니다: {error}"))?;
        let mut stdout = child.stdout.take().ok_or_else(|| "ps의 출력을 잡지 못했습니다".to_owned())?;
        let mut bytes = Vec::new();
        // 상한은 읽기 전에 본다: 상한 + 1바이트까지만 읽고, 넘었으면 더 읽지 않고 돌아간다(자식은 버려지며 죽는다)
        (&mut stdout).take(self.cap as u64 + 1).read_to_end(&mut bytes).await.map_err(|error| format!("ps의 출력을 읽지 못했습니다: {error}"))?;
        if bytes.len() > self.cap {
            return Err(format!("ps 출력이 상한({}바이트)을 넘었습니다", self.cap));
        }
        let status = child.wait().await.map_err(|error| format!("ps의 끝을 기다리지 못했습니다: {error}"))?;
        if !status.success() {
            return Err(format!("ps가 실패했습니다: {status}"));
        }
        parse_ps(&bytes)
    }
}

impl Default for SystemProcesses {
    fn default() -> Self {
        Self::new()
    }
}

impl ProcessSource for SystemProcesses {
    fn list(&self) -> BoxFut<'_, Result<Vec<Process>, String>> {
        Box::pin(async move { tokio::time::timeout(self.timeout, self.read_list()).await.map_err(|_| "ps가 시간 안에 끝나지 않았습니다".to_owned())? })
    }

    fn argv(&self, pid: i64) -> Result<Option<Vec<String>>, String> {
        jangseung_io::process_argv::process_argv(pid).map_err(|error| error.to_string())
    }
}

// ───────────────────────── 파일 검사 ─────────────────────────

/// 관문 파일 검사 한 번. **블로킹**이다(감시가 `spawn_blocking`에서 부른다)
pub trait FileInspector: Send + Sync {
    fn inspect(&self) -> FileCheck;
}

/// 기억 맵의 `SavedGateway`로 검사하고, 다르면 같은 `expected`로 되돌린다
pub struct GatewayFiles {
    saved: Arc<SavedGateway>,
    /// 있으면 기억 맵에서 지워진(세션이 끝난) 관문은 검사도 복구도 하지 않고 `Failed`다
    gateways: Option<Arc<HostGateways>>,
    /// 훅 스크립트를 돌리는 node가 정해 둔 그 파일인가(H8c, ADR-339). `Err`는 바뀌었거나 읽지 못한 까닭이다. 없으면 보지 않는다(이 엔진의 백엔드는 늘 단다)
    node_guard: Option<NodeGuard>,
}

/// 훅을 돌리는 node가 정한 그 파일 그대로인지 보는 검사(막는 쪽: 읽지 못하면 `Err`). **블로킹**이다(감시가 `spawn_blocking`에서 부른다)
pub type NodeGuard = Arc<dyn Fn() -> Result<(), String> + Send + Sync>;

/// node가 바뀐 것을 위반 목록에 적는 이름(관문 파일 이름 옆에 적힌다)
pub const NODE_VIOLATION_NAME: &str = "훅을 돌리는 node";

impl GatewayFiles {
    pub fn new(saved: Arc<SavedGateway>, gateways: Option<Arc<HostGateways>>) -> Self {
        Self { saved, gateways, node_guard: None }
    }

    /// 훅 node의 신원 검사를 단다. 바뀌었으면 관문 파일을 되돌리지 못한 것과 같은 위반(`restore_error`가 있는 `Changed`)이다: 바뀐 node는 서버가 되돌릴 수 없다
    pub fn with_node_guard(mut self, guard: Option<NodeGuard>) -> Self {
        self.node_guard = guard;
        self
    }

    /// 이 감시가 보는 관문이 지금도 기억 맵에 있는 그것인가(지운 관문 폴더를 되살리지 않는다)
    fn still_current(&self) -> bool {
        match &self.gateways {
            None => true,
            Some(gateways) => gateways.get(&self.saved.place).is_some_and(|current| Arc::ptr_eq(&current, &self.saved)),
        }
    }
}

impl FileInspector for GatewayFiles {
    fn inspect(&self) -> FileCheck {
        if !self.still_current() {
            return FileCheck::Failed;
        }
        // node는 관문 파일과 따로 본다: 바뀌었으면 파일이 멀쩡해도 위반이다(다음 훅부터 바뀐 node가 돈다)
        let node_problem = self.node_guard.as_ref().and_then(|guard| guard().err());
        let names = self.saved.violations();
        if names.is_empty() && node_problem.is_none() {
            return FileCheck::Clean;
        }
        // 복구 직전에 한 번 더 본다(검사하는 사이 세션이 끝났을 수 있다)
        if !self.still_current() {
            return FileCheck::Failed;
        }
        let files = if names.is_empty() { FileCheck::Clean } else { restore_and_verify(names, || self.saved.restore().map_err(|error| restore_failure_text(&error)), || self.saved.violations()) };
        let Some(problem) = node_problem else { return files };
        // 바뀐 node는 되돌릴 수 없다(같은 사용자는 ctime을 되돌리지 못하고, 서버는 사용자의 파일을 다시 쓰지 않는다): 되돌리지 못한 위반이다
        let node_text = format!("{problem}. 서버를 다시 띄우기 전에는 이 터미널의 훅을 믿을 수 없습니다");
        match files {
            FileCheck::Changed { mut names, restore_error } => {
                names.push(NODE_VIOLATION_NAME.to_owned());
                FileCheck::Changed { names, restore_error: Some(restore_error.map_or(node_text.clone(), |error| format!("{error}; {node_text}"))) }
            }
            _ => FileCheck::Changed { names: vec![NODE_VIOLATION_NAME.to_owned()], restore_error: Some(node_text) },
        }
    }
}

/// 복구가 실패한 까닭을 되돌리지 못함 글에 실을 사유로 바꾼다(#1836). 복구 오류는 "제목\n상세"이고 상세가 서버의 관문 폴더 경로다
/// (`Link`·`MakeDir`, `SavedGateway::restore`의 "기억한 자리와 다릅니다"). 이 사유는 화면 경고·세션 위반·살아 있는 위반으로 나가므로 **첫 줄만** 싣고,
/// 줄을 뺐으면 전체 글을 서버 로그로 보낸다. 한 줄짜리 오류(OS 오류·"이미 지운 관문입니다")는 그대로다. 제목은 사유마다 달라 서로 다른 위반이 같은 글이 되지 않는다.
/// 감시 쪽 사유만 맡는다(열기 응답의 글은 `terminal_host`가 따로 정한다)
pub fn restore_failure_text(error: &GatewayIoError) -> String {
    let full = error.message();
    let title = full.lines().next().unwrap_or("").trim();
    if title.len() != full.len() {
        eprintln!("[b-studio] 관문 감시가 관문 파일을 되돌리지 못했습니다(알림에는 경로를 싣지 않았습니다): {}", full.replace('\n', " "));
    }
    if title.is_empty() {
        return "관문 파일을 되돌리는 중 오류가 났습니다".to_owned();
    }
    title.to_owned()
}

/// 위반을 찾은 뒤의 복구와 확인(순수하게 떼어 시험한다). 복구가 실패하면 그 사유를, 복구가 `Ok`여도 **같은 기준으로 다시 본 결과**가 깨끗하지 않으면
/// 그 이름들을 사유로 둔다: 복구가 일부만 됐거나 다른 값을 썼으면 되돌렸다고 말하지 않는다
pub fn restore_and_verify(names: Vec<String>, restore: impl FnOnce() -> Result<(), String>, verify: impl FnOnce() -> Vec<String>) -> FileCheck {
    let restore_error = match restore() {
        Err(message) => Some(message),
        Ok(()) => {
            let left = verify();
            (!left.is_empty()).then(|| format!("복구한 뒤에도 쓴 그대로가 아닙니다: {}", left.join(", ")))
        }
    };
    FileCheck::Changed { names, restore_error }
}

/// 세션 크레이트의 CLI 갈래(게이트웨이 쪽)를 감시 판정의 갈래로 옮긴다(이름이 같은 두 열거형이다)
fn watch_kind(kind: CliKind) -> WatchKind {
    WatchKind::parse(kind.as_str()).unwrap_or(WatchKind::Claude)
}

// ───────────────────────── 프로세스 검사의 기대 ─────────────────────────

/// 훅 없이 뜬 CLI를 가르는 기준
#[derive(Clone, Debug)]
pub struct ProcessExpect {
    pub kind: CliKind,
    pub cli_path: String,
    /// 관문 폴더의 `settings.json`(감싸개가 `--settings`로 붙인다)
    pub settings_path: String,
    /// 관문 폴더의 `mcp.json`(`--mcp-config`로 붙인다)
    pub mcp_path: String,
}

impl ProcessExpect {
    pub fn of(saved: &SavedGateway) -> Self {
        let place = Path::new(&saved.place);
        Self {
            kind: saved.cli.kind,
            cli_path: saved.cli.cli_path.clone(),
            settings_path: place.join(SETTINGS_FILE).to_string_lossy().into_owned(),
            mcp_path: place.join(MCP_FILE).to_string_lossy().into_owned(),
        }
    }
}

// ───────────────────────── 감시 ─────────────────────────

pub struct WatchSetup {
    pub files: Arc<dyn FileInspector>,
    pub expect: ProcessExpect,
    /// PTY의 pid. 모르면 `None`(프로세스 검사는 "할 수 없음"이다. 0으로 바꾸지 않는다)
    pub root_pid: Option<i64>,
    pub procs: Arc<dyn ProcessSource>,
    pub report: Arc<dyn Fn(String) + Send + Sync>,
    pub config: WatchConfig,
}

/// 지금 살아 있는 위반과, 감시를 믿을 수 없는 사유(옛 `watchView`)
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WatchView {
    pub live: Vec<String>,
    pub problems: Vec<String>,
}

#[derive(Clone, Copy)]
struct Job {
    seq: u64,
    need_ps: bool,
}

#[derive(Default)]
struct Pending {
    /// 지금까지 들어온 요청 수(주기·`recheck`)
    requested: u64,
    /// 끝난 검사가 덮은 마지막 요청 번호
    done: u64,
    need_ps: bool,
}

#[derive(Clone, Copy)]
struct Progress {
    done: u64,
    ended: bool,
}

struct Live {
    files: Arc<dyn FileInspector>,
    expect: ProcessExpect,
    root_pid: Option<i64>,
    procs: Arc<dyn ProcessSource>,
    report: Arc<dyn Fn(String) + Send + Sync>,
    deadline: Duration,
    state: Mutex<WatchState>,
    pending: Mutex<Pending>,
    wake: Notify,
    progress: watch::Sender<Progress>,
    ended: AtomicBool,
    /// 멈추기로 했다(이 뒤에는 알리지 않는다)
    stopping: AtomicBool,
    /// 마지막으로 알린 되돌리지 못함 글(같은 글을 주기마다 다시 알리지 않는다)
    unrestored: Mutex<UnrestoredMemo>,
}

/// 마지막으로 알린 되돌리지 못함 글. 감시 하나에 하나다(새 감시는 빈 기억으로 시작한다)
#[derive(Default, Debug)]
pub struct UnrestoredMemo {
    last: Option<String>,
}

impl UnrestoredMemo {
    /// 관문 파일 몫의 알릴 글(`watch_file_round`가 낸 것)을 걸러 돌려준다. `after`는 그 회차를 넣은 뒤의 상태다.
    /// - 되돌리지 못함(`Unrestored`): 그 글(`file_detail`)이 마지막으로 알린 글과 같으면 빼고, 다르면 넘기고 기억한다
    /// - 쓴 그대로이거나 되돌렸다(`Ok`): 기억을 지운다(다음 위반은 다시 알린다). 알릴 글(되돌렸다)은 그대로 넘긴다
    /// - 검사 실패·아직 모름: 기억을 그대로 두고 글도 그대로 넘긴다
    ///
    /// 상태는 바꾸지 않는다. 빼는 것은 되돌리지 못함 글 하나뿐이다(같은 회차의 다른 글은 그대로다)
    pub fn filter(&mut self, after: &WatchState, reports: Vec<String>) -> Vec<String> {
        match after.file {
            FileState::Unrestored => {
                if self.last.as_deref() == Some(after.file_detail.as_str()) {
                    reports.into_iter().filter(|text| text != &after.file_detail).collect()
                } else {
                    self.last = Some(after.file_detail.clone());
                    reports
                }
            }
            FileState::Ok => {
                self.last = None;
                reports
            }
            FileState::Failed | FileState::Unknown => reports,
        }
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// 이 argv가 에이전트 CLI로 보이는가(막는 쪽이라 넓게). 실행 파일이 CLI 경로이거나 이름이 CLI 이름이거나, 인자 어디든 CLI 패키지 자리가 든 것
fn is_candidate(argv: &[String], expect: &ProcessExpect) -> bool {
    let Some(first) = argv.first() else {
        return false;
    };
    let name = expect.kind.as_str();
    first == &expect.cli_path || first.trim_end_matches('/').rsplit('/').next() == Some(name) || looks_like_agent_cli(&argv.join(" "), &expect.cli_path, watch_kind(expect.kind))
}

impl Live {
    fn ask(&self, need_ps: bool) {
        let mut pending = lock(&self.pending);
        pending.requested += 1;
        pending.need_ps |= need_ps;
    }

    fn take_job(&self) -> Option<Job> {
        let mut pending = lock(&self.pending);
        if pending.requested <= pending.done {
            return None;
        }
        let job = Job { seq: pending.requested, need_ps: pending.need_ps };
        pending.need_ps = false;
        Some(job)
    }

    fn finish(&self, job: Job) {
        lock(&self.pending).done = job.seq;
        self.progress.send_modify(|progress| progress.done = job.seq);
    }

    /// 일꾼이 끝났다(멈춤·패닉·취소). 기다리던 `recheck`를 풀고 보기에 사유를 남긴다. 여러 번 불려도 같다
    fn mark_ended(&self) {
        self.ended.store(true, Ordering::SeqCst);
        self.progress.send_modify(|progress| progress.ended = true);
    }

    fn emit(&self, text: String) {
        if self.stopping.load(Ordering::SeqCst) {
            return;
        }
        // 알리는 쪽이 패닉해도 감시는 계속한다(상태는 이미 갱신됐다)
        if std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| (self.report)(text))).is_err() {
            eprintln!("[b-studio] 관문 감시의 보고 함수가 패닉했습니다");
        }
    }

    async fn inspect_files(&self) -> FileCheck {
        let files = self.files.clone();
        // 패닉하면 "확인하지 못함"이다(통과가 아니다)
        tokio::task::spawn_blocking(move || files.inspect()).await.unwrap_or(FileCheck::Failed)
    }

    async fn inspect_processes(&self) -> PsCheck {
        let Some(root) = self.root_pid else {
            return PsCheck::Unavailable;
        };
        // 실험 갈래(codex 등)는 이 엔진이 열지 못한다(`prepare`가 거절한다). 감시도 하지 못하니 통과로 두지 않는다
        if self.expect.kind != CliKind::Claude {
            return PsCheck::Failed;
        }
        let Ok(list) = self.procs.list().await else {
            return PsCheck::Failed;
        };
        // PTY 아래의 모든 프로세스를 pid·ppid로만 고른다(자유 글이 들어오지 않는다). 인자는 진짜 argv로 읽는다
        let Some(pids) = descendants(root, &list) else {
            return PsCheck::Unavailable;
        };
        if pids.is_empty() {
            return PsCheck::Listed(Vec::new());
        }
        let (procs, expect) = (self.procs.clone(), self.expect.clone());
        let joined = tokio::task::spawn_blocking(move || {
            let mut unhooked = Vec::new();
            for pid in pids {
                match procs.argv(pid) {
                    // 읽지 못하면 건너뛰지 않는다: 후보인지·붙었는지 모르는 프로세스를 통과시키지 않는다
                    Err(_) => return None,
                    // 그 사이 끝났다
                    Ok(None) => {}
                    Ok(Some(argv)) => {
                        if is_candidate(&argv, &expect) && !hooked_argv(&argv, &expect.settings_path, &expect.mcp_path, None) {
                            unhooked.push(pid);
                        }
                    }
                }
            }
            Some(unhooked)
        })
        .await;
        match joined {
            Ok(Some(unhooked)) => PsCheck::Listed(unhooked),
            _ => PsCheck::Failed,
        }
    }

    async fn round(&self, job: Job) {
        let before = lock(&self.state).clone();
        // 한 번도 프로세스를 본 적이 없으면 이번 회차에 함께 본다(검사하지 않은 채 믿을 수 있음으로 두지 않는다)
        let ps_due = job.need_ps || before.ps == PsState::Unknown;
        // 한 바퀴에 마감을 둔다: 막힌 읽기(블로킹 파일 검사·ps)가 감시를 멈추지 못하게, 넘으면 이번 바퀴는 "믿을 수 없음"이다(버려진 ps 읽기의 자식은 정리된다)
        let work = async {
            let file = self.inspect_files().await;
            let ps = if ps_due { Some(self.inspect_processes().await) } else { None };
            (file, ps)
        };
        let (file, ps) = tokio::time::timeout(self.deadline, work).await.unwrap_or((FileCheck::Failed, ps_due.then_some(PsCheck::Failed)));
        // `watch_round`는 관문 파일 몫 → 프로세스 몫의 차례다(코어 시험이 고정한다). 관문 파일 몫의 글만 걸러야 하므로 두 몫을 따로 부른다
        let (after_file, file_reports) = watch_file_round(&before, &file);
        let mut reports = lock(&self.unrestored).filter(&after_file, file_reports);
        let next = match ps {
            Some(ps) => {
                let (next, ps_reports) = watch_ps_round(&after_file, &ps);
                reports.extend(ps_reports);
                next
            }
            None => after_file,
        };
        *lock(&self.state) = next;
        for text in reports {
            self.emit(text);
        }
    }
}

/// 일꾼이 어떻게 끝나든(멈춤·패닉·취소) 표시한다
struct EndGuard(Arc<Live>);

impl Drop for EndGuard {
    fn drop(&mut self) {
        self.0.mark_ended();
    }
}

async fn worker(live: Arc<Live>, config: WatchConfig) {
    let _end = EndGuard(live.clone());
    let period = |wanted: Duration| wanted.max(Duration::from_millis(1));
    // 첫 주기는 한 주기 뒤다(`interval`은 곧바로 한 번 울린다). 처음 한 번은 아래에서 직접 둘 다 요청한다
    let start = tokio::time::Instant::now();
    let mut file_tick = tokio::time::interval_at(start + period(config.file_interval), period(config.file_interval));
    let mut ps_tick = tokio::time::interval_at(start + period(config.ps_interval), period(config.ps_interval));
    // 오래 걸린 검사 뒤에 밀린 주기를 몰아 돌지 않는다
    file_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    ps_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    live.ask(true);
    loop {
        // 시작 직후 한 번(둘 다), 그 뒤로는 주기와 `recheck`가 깨운다
        while let Some(job) = live.take_job() {
            live.round(job).await;
            live.finish(job);
        }
        tokio::select! {
            _ = file_tick.tick() => live.ask(false),
            _ = ps_tick.tick() => live.ask(true),
            _ = live.wake.notified() => {}
        }
        // 도는 중에 들어온 요청은 위의 `while`이 한 번에 처리한다(겹치지 않고, 끝난 뒤 한 번만 다시 돈다)
    }
}

/// 열기·턴 끝이 감시에 묻는 자리(옛 `WatchControl{view, recheck}`)
pub struct WatchControl {
    /// 기억한 관문이 없어 시작하지 못한 감시. 믿을 수 없다는 사유 하나를 늘 돌려준다
    fixed_problem: Option<String>,
    live: Option<Arc<Live>>,
}

impl WatchControl {
    pub fn view(&self) -> WatchView {
        if let Some(problem) = &self.fixed_problem {
            return WatchView { live: Vec::new(), problems: vec![problem.clone()] };
        }
        let Some(live) = &self.live else {
            return WatchView { live: Vec::new(), problems: vec![WATCH_ENDED.to_owned()] };
        };
        let state = lock(&live.state).clone();
        let mut problems = health_problems(&state);
        if live.ended.load(Ordering::SeqCst) {
            problems.push(WATCH_ENDED.to_owned());
        }
        WatchView { live: live_violations(&state), problems }
    }

    /// 지금 검사를 한 번 더 한다. 돌고 있으면 끝난 뒤 한 번만 다시 돈다(여러 요청은 한 번으로 묶인다). 이 부름 뒤에 시작한 검사가 끝날 때까지 기다린다.
    /// 감시가 멈췄으면 바로 돌아온다. 던지지 않는다
    pub async fn recheck(&self) {
        let Some(live) = &self.live else {
            return;
        };
        let mut progress = live.progress.subscribe();
        let wanted = {
            let mut pending = lock(&live.pending);
            if live.ended.load(Ordering::SeqCst) {
                return;
            }
            pending.requested += 1;
            pending.need_ps = true;
            pending.requested
        };
        live.wake.notify_one();
        let _ = progress.wait_for(|now| now.done >= wanted || now.ended).await;
    }
}

/// 돌고 있는 감시. 멈추거나 버리면 일꾼이 취소된다
pub struct HostWatch {
    control: Arc<WatchControl>,
    task: Option<JoinHandle<()>>,
}

impl HostWatch {
    /// 감시를 시작한다. tokio 실행기 안에서 불러야 한다
    pub fn spawn(setup: WatchSetup) -> Self {
        let (progress, _) = watch::channel(Progress { done: 0, ended: false });
        let live = Arc::new(Live {
            files: setup.files,
            expect: setup.expect.clone(),
            root_pid: setup.root_pid,
            procs: setup.procs,
            report: setup.report,
            deadline: setup.config.round_deadline,
            state: Mutex::new(WatchState::new(watch_kind(setup.expect.kind))),
            pending: Mutex::new(Pending::default()),
            wake: Notify::new(),
            progress,
            ended: AtomicBool::new(false),
            stopping: AtomicBool::new(false),
            unrestored: Mutex::new(UnrestoredMemo::default()),
        });
        let task = tokio::spawn(worker(live.clone(), setup.config));
        Self { control: Arc::new(WatchControl { fixed_problem: None, live: Some(live) }), task: Some(task) }
    }

    /// 기억한 관문이 없는 등으로 시작하지 못한 감시: 조용히 아무것도 안 하는 감시가 아니라, 곧바로 알리고 믿을 수 없다는 사유를 늘 돌려주는 감시다
    pub fn missing(report: Arc<dyn Fn(String) + Send + Sync>, problem: &str) -> Self {
        report(format!("{problem}. 터미널을 닫았다가 다시 여세요"));
        Self { control: Arc::new(WatchControl { fixed_problem: Some(problem.to_owned()), live: None }), task: None }
    }

    pub fn control(&self) -> Arc<WatchControl> {
        self.control.clone()
    }

    /// 일꾼이 돌고 있는가
    pub fn is_running(&self) -> bool {
        self.task.as_ref().is_some_and(|task| !task.is_finished())
    }

    /// 멈춘다(버려도 같다)
    pub fn stop(self) {
        drop(self);
    }
}

impl Drop for HostWatch {
    fn drop(&mut self) {
        if let Some(live) = &self.control.live {
            live.stopping.store(true, Ordering::SeqCst);
        }
        if let Some(task) = self.task.take() {
            task.abort();
        }
        // 취소된 일꾼이 처음 한 번도 돌지 못했어도 기다리던 요청이 풀리게 직접 표시한다
        if let Some(live) = &self.control.live {
            live.mark_ended();
        }
    }
}

// ───────────────────────── 등록 ─────────────────────────

/// 세션 id → 그 세션에 열린 터미널의 감시(옛 `registerWatch`·`unregisterWatch`)
#[derive(Default)]
pub struct WatchRegistry {
    map: Mutex<HashMap<String, Arc<WatchControl>>>,
}

impl WatchRegistry {
    /// 등록한다. 돌려주는 값이 버려질 때 이 감시의 등록이 지워진다(짝)
    pub fn register(self: &Arc<Self>, session_id: &str, control: Arc<WatchControl>) -> WatchRegistration {
        lock(&self.map).insert(session_id.to_owned(), control.clone());
        WatchRegistration { registry: self.clone(), control }
    }

    pub fn get(&self, session_id: &str) -> Option<Arc<WatchControl>> {
        lock(&self.map).get(session_id).cloned()
    }

    pub fn has(&self, session_id: &str) -> bool {
        lock(&self.map).contains_key(session_id)
    }

    pub fn len(&self) -> usize {
        lock(&self.map).len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

pub struct WatchRegistration {
    registry: Arc<WatchRegistry>,
    control: Arc<WatchControl>,
}

impl Drop for WatchRegistration {
    fn drop(&mut self) {
        // 같은 세션에 터미널을 다시 열어 다른 감시가 등록됐으면 건드리지 않는다
        lock(&self.registry.map).retain(|_, registered| !Arc::ptr_eq(registered, &self.control));
    }
}
