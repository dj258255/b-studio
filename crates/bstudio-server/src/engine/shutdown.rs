//! 서버가 종료 신호(SIGTERM·SIGINT)를 받을 때 남은 세션의 샌드박스를 치우는 명령을 띄운다(`registerCleanup`, `apps/studio/lib/server/sessions.ts`, ADR-260, #1531).
//! 어디에도 연결하지 않는다: 엔진에는 살아 있는 세션이 아직 없다(보관 세션뿐). 함수와 시험까지 만든다.
//!
//! Node가 하는 일: 종료 신호마다 한 번만(`cleaning`), 상태가 `stopped`가 아닌 세션마다(idle 포함) 차례로
//!  1. `providerFromEnv()`(틀린 설정이면 던진다) → `cleanupCommand(id)`(id 꼴이 아니면 던진다): `docker compose --project-name <id> down --volumes --remove-orphans --rmi local`
//!  2. 세션 터미널이 열 수 있는 서버면 `docker rm --force <id>-agent`
//!  각 명령을 새 프로세스 그룹으로 띄우고(`detached`, stdio 무시, 작업 폴더는 임시 폴더) 기다리지 않는다. 시간 제한은 없다. 한 세션이 던져도(`try/catch`) 다음 세션을 한다.
//!
//! 지우는 코드다. 이 모듈이 Node와 다르게 하는 것(안전한 쪽):
//!  - **idle 세션은 `compose down`을 부르지 않는다.** 한 번도 켜지 않은 세션은 지울 compose 프로젝트가 없다(Node 복구도 같은 규칙: "idle은 정리할 컨테이너가 없다"). 만들어진 적 없는 것을 지우려 하지 않는다.
//!  - **`docker rm --force <id>-agent`는 컨테이너 방식 터미널(`B_STUDIO_TERMINAL=container`)일 때만** 부른다. Node는 이 컴퓨터 방식에서도(컨테이너를 만들지 않는데) 부르고, 실험 기능 스위치가 꺼진 컨테이너 방식에서는 부르지 않는다.
//!    이 엔진은 인증·실험 기능 판정을 다시 읽지 않는다. 컨테이너 방식이면 자기 id 이름의 컨테이너를 지우는 것뿐이라 더 지워도 해가 없다.
//!  - 지금 제공자 설정이 틀리면(`provider_error`) 그 세션은 아무것도 하지 않는다(Node와 같다). id 꼴이 아니면 그 세션만 건너뛰고 다음으로 간다.
//!  - 부르는 쪽이 `Shutdown`을 하나 들고 있으면 두 번째 호출은 아무것도 하지 않는다(Node의 `cleaning`).
//!
//! 막는 쪽/여는 쪽: 모두 지우기 목록(막는 쪽)이다. 이름은 늘 샌드박스 id에서 파생하고 `is_sandbox_id`를 먼저 지난다. 넓은 필터를 쓰지 않고 `prune`을 부르지 않는다. 명령은 인자 배열로 부른다.

use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};

use bstudio_guard::compose_args::sandbox_cleanup_args;
use bstudio_io::lifecycle_io::is_sandbox_id;
use std::os::unix::process::CommandExt;

use super::cleanup::TerminalMode;
use super::sandbox_create::SandboxConfig;

/// 종료 때 치울 세션 하나
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShutdownSession {
    pub session_id: String,
    pub sandbox_id: String,
    /// 스냅샷 `status`
    pub status: String,
}

/// 띄운 명령 하나
#[derive(Debug)]
pub struct Spawned {
    pub sandbox_id: String,
    pub args: Vec<String>,
    child: Child,
}

impl Spawned {
    /// 끝나기를 기다린다. 종료 때는 부르지 않는다(Node처럼 기다리지 않는다). 시험이 호출 기록을 읽기 전에 쓴다
    pub fn wait(mut self) {
        let _ = self.child.wait();
    }
}

/// 한 번의 종료 정리 결과
#[derive(Debug, Default)]
pub struct ShutdownReport {
    pub spawned: Vec<Spawned>,
    /// 건너뛴 세션과 까닭(서버 로그용)
    pub skipped: Vec<(String, String)>,
}

/// 종료 정리를 한 번만 하게 하는 손잡이(`cleaning`)
#[derive(Debug, Default)]
pub struct Shutdown {
    done: AtomicBool,
}

impl Shutdown {
    pub fn new() -> Self {
        Self::default()
    }

    /// 남은 세션의 샌드박스를 치우는 명령을 띄운다. 이미 한 번 불렸으면 아무것도 하지 않는다
    pub fn run(&self, config: &SandboxConfig, sessions: &[ShutdownSession]) -> ShutdownReport {
        if self.done.swap(true, Ordering::SeqCst) {
            return ShutdownReport::default();
        }
        shutdown_cleanup(config, sessions)
    }
}

fn spawn_detached(config: &SandboxConfig, sandbox_id: &str, args: Vec<String>) -> Result<Spawned, String> {
    // 새 프로세스 그룹으로 띄워 터미널의 신호와 서버의 강제 종료가 닿지 않게 한다
    let child = Command::new(config.docker_bin())
        .args(&args)
        .current_dir(config.tmp_dir())
        // Node의 `spawn`은 환경을 물려준다. 이 엔진은 설정이 쥔 프로세스 환경을 그대로 넘긴다(시험이 바꿔 끼울 수 있다)
        .env_clear()
        .envs(config.base_env().iter().map(|(k, v)| (k, v)))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .process_group(0)
        .spawn()
        .map_err(|error| format!("샌드박스 정리 명령을 실행하지 못했습니다: {error}"))?;
    Ok(Spawned { sandbox_id: sandbox_id.to_owned(), args, child })
}

/// 세션마다 치우는 명령을 띄운다(위의 규칙). 한 세션이 실패해도 나머지를 한다
pub fn shutdown_cleanup(config: &SandboxConfig, sessions: &[ShutdownSession]) -> ShutdownReport {
    let mut report = ShutdownReport::default();
    for session in sessions {
        if session.status == "stopped" {
            continue;
        }
        if let Some(message) = config.provider_error() {
            report.skipped.push((session.session_id.clone(), message.to_owned()));
            continue;
        }
        if !is_sandbox_id(&session.sandbox_id) {
            report.skipped.push((session.session_id.clone(), format!("b-studio가 만든 샌드박스 id가 아닙니다: {}", session.sandbox_id)));
            continue;
        }
        let mut commands: Vec<Vec<String>> = Vec::new();
        if session.status != "idle" {
            commands.push(sandbox_cleanup_args(&session.sandbox_id));
        }
        if config.cleanup.terminal_mode == Some(TerminalMode::Container) {
            commands.push(vec!["rm".to_owned(), "--force".to_owned(), super::cleanup::agent_container_name(&session.sandbox_id)]);
        }
        for args in commands {
            match spawn_detached(config, &session.sandbox_id, args) {
                Ok(spawned) => report.spawned.push(spawned),
                Err(message) => report.skipped.push((session.session_id.clone(), message)),
            }
        }
    }
    report
}
