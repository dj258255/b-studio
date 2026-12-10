//! 게이트 호스트의 샌드박스 효과(H6e-2b, ADR-331, #1789)의 본체. `EngineGateEffects`의 `stray_processes`·`sync`·`restart`·`stats`·`logs`·`exec`·`exec_with_input`·`endpoint`·`request_service`·`fetch_page`가 부른다.
//! **어디에도 잇지 않았다**(시험이 부른다). 새 판정을 만들지 않았다: 터미널 도구(H7b-3~6)와 되돌린 뒤 다시 띄우기(H6a-3), 켜기가 쓰는 부품을 효과 경계에 감쌌다.
//!
//! # 막는 쪽/여는 쪽 (함수를 부르는 자리마다)
//! - 서비스 이름을 받는 모든 메서드(`check_service`): **여는 쪽(허용 목록)**이다. 이 세션 프로젝트의 managed 서비스 이름과 글자 그대로 같을 때만 쓴다. 비어 있거나 `-`로 시작하거나(compose 옵션으로 읽힘) 목록에 없으면(부가 서비스·edge·남의 이름) docker를 부르지 않고 오류다.
//!   모든 docker 호출은 이 세션의 compose 프로젝트(`base().compose_ref`의 프로젝트 이름 = 샌드박스 id)로만 나간다. 이름이나 라벨로 다른 프로젝트의 컨테이너를 짚는 인자가 없다.
//! - `sync`의 파일 경로: 여는 쪽(`Done`이 통과)이라 프로젝트 밖을 가리킬 수 있는 모양(빈 글·NUL·절대 경로·`..` 조각·역슬래시)은 오류다(넓게 막는다).
//! - HTTP(`request_service`·`fetch_page`): **연결하는 곳은 확인한 URL을 파싱한 값 하나**에서 나온다(주소·포트·요청 줄·`Host` 머리 모두). 열린 칸은 "발급받은 주소"뿐이다:
//!   `http`이고, 사용자 정보가 없고, 호스트가 IPv4 `127.0.0.1`이고(이름·IPv6·다른 주소는 거절), 포트가 `endpoint`가 이 효과에게 발급한 (서비스, 포트)에 있을 때만 연결한다.
//!   서비스를 다시 띄우면 그 서비스의 발급을 지운다(옛 포트를 다른 프로그램이 쥐었을 수 있다). 리다이렉트는 따라가지 않는다. 연결을 정하는 머리(`Host`·`Connection`·`Content-Length`·`Transfer-Encoding`·`Upgrade`…)는 거절한다.
//! - 읽지 못한 것(`stats`·`logs`·`exec`·`stray_processes`·`endpoint`·HTTP)은 빈 값이 아니라 오류다. `stats`는 managed 서비스의 행이 하나라도 빠지면 오류다("OOM 없음"으로 읽지 않는다).
//!
//! # 상한은 읽는 중에
//! `exec`·`exec_with_input`·`logs`는 스트림마다 `stream_limit`에 닿는 자리에서 자식을 죽이고(`run_command_with_limit_flagged`) 넘쳤으면 오류다(잘라서 성공하지 않는다).
//! HTTP 본문은 상한까지만 읽고 연결을 닫으며 넘쳤으면 오류다. 표준 입력은 보내기 전에 크기를 본다.
//!
//! # 버려지거나 신호가 서면
//! 호스트가 시간 상한·세 신호로 효과의 Future를 버리면 호스트 쪽 `docker` 자식은 `kill_on_drop`으로 죽는다. 세션 종료 신호(`stop_arc`)는 효과도 직접 본다(서면 자식을 죽이고 오류).
//! `restart`는 포트·마스크 상태를 override 파일에 쓰므로 버려져도 끝까지 정리하게 **띄운 작업**에서 돌리고, 버려지면 취소 신호만 올린다(`CancelOnDrop`). 그러면 작업은 취소로 끝나며 `boot_in_flight` 표시를 지운다.
//! **한계**: 컨테이너 안에서 돌던 프로세스는 호스트의 `docker compose exec` 클라이언트가 죽어도 계속 돈다(`docker exec`의 성질, Node도 같다). 남은 프로세스는 다음 `stray_processes`가 모르는 프로세스로 잡는다.
//! `sync`의 확인용 `docker run --rm`도 클라이언트만 죽고 그 짧은 컨테이너는 스크립트가 끝나면 `--rm`으로 사라진다.

use std::net::Ipv4Addr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use jangseung_guard::compose_args::{compose_command_args, compose_exec_args, compose_logs_args};
use jangseung_guard::docker_format::parse_log_line;
use jangseung_guard::edge_config::{edge_port_for, EDGE_SERVICE};
use jangseung_guard::js_json::{self, JsValue};
use jangseung_io::container_verify::Cancel;
use jangseung_io::gate_host::{ExecOutput, SandboxFailure, ServiceLogs, ServiceRequest, ServiceResponse, ServiceUsage};
use jangseung_io::process::run_command_with_limit_flagged;
use jangseung_io::readiness_io::{read_edge_port, stray_processes, EdgePort, ScanInput, StrayReport};
use jangseung_io::snapshot_io::{read_stats, StatsInput, StatsOutcome};
use jangseung_io::sync_relay::{sync_files, SyncInput};
use jangseung_io::up_loop::ComposeRef;
use url::{Host, Url};

use super::gate_effects::EngineGateEffects;
use super::sandbox_boot::{restart_sandbox_service, BootEvent, BootOptions, PROCESS_SCAN_SCRIPT};
use super::sandbox_create::SandboxConfig;
use super::terminal_http_tool::{decode_text, fetch_with, Resolved};
use super::terminal_restart_tool::{apply_boot_event, sync_result, SYNC_HELPER_IMAGE, SYNC_POLL_MS, SYNC_SCRIPT};
use super::terminal_tools::service_names;

/// 동시에 나가는 HTTP 요청의 상한(스펙의 동시 요청 확인 최대값 `concurrent`와 같다). 호스트에서 컨테이너의 전달 포트로 부하를 주는 구조가 되지 않게 한다
const MAX_IN_FLIGHT_HTTP: usize = 20;
/// 로그를 읽는 줄 수(`sandbox.logs({ tail: 60 })`)
const LOG_TAIL: &str = "60";
/// 연결을 정하는 머리: 호스트가 정한 값을 덮을 수 없다
const FORBIDDEN_HEADERS: [&str; 11] = ["host", "connection", "content-length", "transfer-encoding", "upgrade", "te", "trailer", "keep-alive", "expect", "proxy-connection", "proxy-authorization"];
const ALLOWED_METHODS: [&str; 5] = ["GET", "POST", "PUT", "PATCH", "DELETE"];

/// 읽는 양과 시간의 상한(시험이 줄여서 넣는다)
#[derive(Debug, Clone, Copy)]
pub struct SandboxLimits {
    /// `exec`·`exec_with_input`·`logs`가 스트림(stdout·stderr)마다 읽는 중에 끊는 상한(바이트)
    pub stream_limit: usize,
    /// `exec_with_input`이 표준 입력에 넣을 수 있는 글의 상한(바이트)
    pub input_limit: usize,
    /// `request_service` 응답 본문 상한(바이트)
    pub service_body_cap: usize,
    /// `fetch_page` 응답 본문 상한(바이트)
    pub page_body_cap: usize,
    /// HTTP 요청 하나의 안전 상한(호스트도 따로 끊는다)
    pub http_timeout: Duration,
    /// 파일 반영 확인의 시간 상한(`sandbox.sync`의 기본 60초)
    pub sync_timeout: Duration,
    /// 부하 러너 `docker run`을 기다리는 상한(ms, H6e-2c). 넘기면 이 실행의 이름으로 컨테이너를 지우고 오류다
    pub load_limit_ms: u64,
}

impl Default for SandboxLimits {
    fn default() -> Self {
        SandboxLimits {
            stream_limit: 16 * 1024 * 1024,
            input_limit: 4 * 1024 * 1024,
            service_body_cap: jangseung_io::gate_host::SERVICE_BODY_CAP,
            page_body_cap: jangseung_io::gate_host::PAGE_BODY_CAP,
            http_timeout: Duration::from_secs(120),
            sync_timeout: Duration::from_millis(60_000),
            load_limit_ms: jangseung_io::gate_host::LOAD_LIMIT_MS as u64,
        }
    }
}

/// 샌드박스 효과가 쓰는 값
pub struct SandboxPart {
    pub(super) config: SandboxConfig,
    pub(super) options: BootOptions,
    /// `endpoint`가 발급한 (서비스, 포트). 서비스마다 하나, 최신이 이긴다
    issued: Mutex<Vec<(String, u16)>>,
    slots: tokio::sync::Semaphore,
    /// 부하 러너가 읽은 도커 CPU 수의 캐시(H6e-2c). 바깥 `Option`은 읽었는지, 안쪽은 읽었지만 알 수 없었는지(Node `#daemonCpus`와 같다)
    pub(super) load_cpus: Mutex<Option<Option<f64>>>,
}

impl SandboxPart {
    pub(super) fn new(config: SandboxConfig, options: BootOptions) -> Self {
        SandboxPart { config, options, issued: Mutex::new(Vec::new()), slots: tokio::sync::Semaphore::new(MAX_IN_FLIGHT_HTTP), load_cpus: Mutex::new(None) }
    }

    pub(super) fn lock_issued(&self) -> std::sync::MutexGuard<'_, Vec<(String, u16)>> {
        self.issued.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

/// Future가 버려지거나 끝나면 신호를 올린다(띄운 작업이 취소로 정리되게 한다)
pub(super) struct CancelOnDrop(pub(super) Arc<Cancel>);

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.cancel();
    }
}

pub(super) fn stopped() -> SandboxFailure {
    SandboxFailure::new("세션이 멈춰 샌드박스 효과를 돌리지 않았습니다")
}

fn text_ms(duration: Duration) -> f64 {
    duration.as_secs_f64() * 1000.0
}

/// 프로젝트 안 상대 경로가 아닐 수 있는 모양인가(여는 쪽이라 넓게 거절한다)
fn escapes_project(file: &str) -> bool {
    file.is_empty() || file.contains('\0') || file.starts_with('/') || file.split(['/', '\\']).any(|part| part == "..")
}

/// 여는 쪽(허용 목록): 이 효과가 발급한 주소(http, 사용자 정보 없음, IPv4 127.0.0.1, 발급한 포트)인가. 맞으면 포트를 돌려준다. HTTP 요청과 화면 확인이 같은 함수를 쓴다
pub(super) fn issued_port(part: &SandboxPart, url: &Url) -> Result<u16, SandboxFailure> {
    let on_loopback = matches!(url.host(), Some(Host::Ipv4(ip)) if ip == Ipv4Addr::LOCALHOST);
    if url.scheme() != "http" || !url.username().is_empty() || url.password().is_some() || !on_loopback {
        return Err(SandboxFailure::new("서비스 주소(http://127.0.0.1:<발급한 포트>) 밖으로는 요청하지 않습니다"));
    }
    let Some(port) = url.port().filter(|port| part.lock_issued().iter().any(|(_, issued)| issued == port)) else {
        return Err(SandboxFailure::new("발급하지 않은 포트라 요청하지 않았습니다"));
    };
    Ok(port)
}

impl EngineGateEffects {
    pub(super) fn part(&self) -> Result<Arc<SandboxPart>, SandboxFailure> {
        match &self.sandbox {
            None => Err(SandboxFailure::missing("샌드박스 효과")),
            Some(Err(reason)) => Err(SandboxFailure::new(format!("샌드박스 설정을 읽지 못했습니다: {reason}"))),
            Some(Ok(part)) => Ok(part.clone()),
        }
    }

    /// 세션이 멈췄으면 아무것도 시작하지 않는다
    pub(super) fn live(&self) -> Result<(), SandboxFailure> {
        if self.boot.is_cancelled() {
            return Err(stopped());
        }
        Ok(())
    }

    /// 이 세션 프로젝트의 managed 서비스 이름. 모양을 읽지 못하면 오류다
    pub(super) fn managed_names(&self) -> Result<Vec<String>, SandboxFailure> {
        service_names(&self.boot.project()).map_err(|reason| SandboxFailure::new(format!("서비스 목록을 읽지 못했습니다: {reason}")))
    }

    /// 여는 쪽(허용 목록): managed 서비스 이름과 글자 그대로 같을 때만. 목록을 돌려준다
    pub(super) fn check_service(&self, service: &str) -> Result<Vec<String>, SandboxFailure> {
        if service.is_empty() || service.starts_with('-') {
            return Err(SandboxFailure::new(format!("서비스 이름이 비어 있거나 compose 옵션으로 읽힐 수 있어 쓰지 않았습니다: {service}")));
        }
        let names = self.managed_names()?;
        if !names.iter().any(|name| name == service) {
            return Err(SandboxFailure::new(format!("'{service}'은(는) 이 세션의 managed 서비스가 아닙니다")));
        }
        Ok(names)
    }

    pub(super) fn compose(&self, part: &SandboxPart) -> (ComposeRef, String, String) {
        let base = self.boot.base();
        (base.compose_ref(part.config.docker_bin()), base.override_path.clone(), base.id.clone())
    }

    pub(super) async fn sb_stray(&self, services: Vec<String>) -> Result<Vec<StrayReport>, SandboxFailure> {
        let part = self.part()?;
        self.live()?;
        let mut names: Vec<String> = Vec::new();
        for service in services {
            self.check_service(&service)?;
            if !names.contains(&service) {
                names.push(service);
            }
        }
        if names.is_empty() {
            return Ok(Vec::new());
        }
        let (compose, override_path, _) = self.compose(&part);
        let input = Arc::new(ScanInput { compose, override_path, script: PROCESS_SCAN_SCRIPT.to_owned(), secrets: Vec::new() });
        let baseline = names.iter().filter_map(|name| self.boot.baselines().get(name).map(|list| (name.clone(), list.into_iter().map(|process| (process.pid, process.start)).collect()))).collect();
        let cancel = Arc::new(Cancel::default());
        let _guard = CancelOnDrop(cancel.clone());
        let stop = self.boot.stop_arc();
        tokio::select! {
            biased;
            () = stop.cancelled() => Err(stopped()),
            result = stray_processes(input, names, baseline, cancel) => result.map_err(SandboxFailure::platform),
        }
    }

    pub(super) async fn sb_sync(&self, files: Vec<String>) -> Result<f64, SandboxFailure> {
        let part = self.part()?;
        self.live()?;
        if let Some(bad) = files.iter().find(|file| escapes_project(file)) {
            return Err(SandboxFailure::new(format!("프로젝트 안의 상대 경로가 아니라 반영을 확인하지 않았습니다: {bad:?}")));
        }
        let (compose, _, _) = self.compose(&part);
        let input = SyncInput { compose, files, timeout_ms: text_ms(self.limits.sync_timeout), script: SYNC_SCRIPT.to_owned(), image: SYNC_HELPER_IMAGE.to_owned(), poll_ms: SYNC_POLL_MS };
        let stop = self.boot.stop_arc();
        let outcome = sync_files(&input, &stop).await;
        if stop.is_cancelled() {
            return Err(stopped());
        }
        sync_result(outcome).map_err(|(message, platform)| SandboxFailure { message, platform, missing: false })
    }

    pub(super) async fn sb_restart(&self, service: String) -> Result<(), SandboxFailure> {
        let part = self.part()?;
        self.live()?;
        self.check_service(&service)?;
        part.lock_issued().retain(|(name, _)| *name != service);
        let cancel = Arc::new(Cancel::default());
        let _guard = CancelOnDrop(cancel.clone());
        let (boot, shared, id) = (self.boot.clone(), self.shared.clone(), self.id.clone());
        let task_part = part.clone();
        let name = service.clone();
        // 띄운 작업에서 돈다: 이 Future가 버려져도 작업은 취소로 정리를 마치고 `boot_in_flight` 표시를 지운다
        let task = tokio::spawn(async move {
            let stop = boot.stop_arc();
            let mut created = tokio::select! {
                biased;
                () = cancel.cancelled() => return Err(stopped()),
                () = stop.cancelled() => return Err(stopped()),
                created = boot.created().lock() => created,
            };
            let generation = boot.state().generation();
            let project = boot.project();
            let sink = |event: BootEvent| apply_boot_event(&boot, &shared, &id, generation, event);
            let result = {
                let work = restart_sandbox_service(&task_part.config, &mut created, &project, &name, &task_part.options, &cancel, &sink);
                tokio::pin!(work);
                let mut fired = false;
                loop {
                    tokio::select! {
                        biased;
                        () = stop.cancelled(), if !fired => {
                            cancel.cancel();
                            fired = true;
                        }
                        result = &mut work => break result,
                    }
                }
            };
            drop(created);
            match result {
                Ok(done) => {
                    // 기준선은 샌드박스의 것이라 늦은 결과여도 기록한다(읽지 못한 서비스는 옛 것을 지운다)
                    boot.baselines().record(vec![(name.clone(), done.baseline)]);
                    Ok(())
                }
                Err(error) => Err(SandboxFailure { message: error.message, platform: error.platform, missing: false }),
            }
        });
        let outcome = task.await;
        part.lock_issued().retain(|(name, _)| *name != service);
        match outcome {
            Ok(result) => result,
            Err(_) => Err(SandboxFailure::new(format!("서비스 {service}를 다시 띄우는 작업이 끝나지 못했습니다"))),
        }
    }

    pub(super) async fn sb_stats(&self) -> Result<Vec<ServiceUsage>, SandboxFailure> {
        let part = self.part()?;
        self.live()?;
        let managed = self.managed_names()?;
        let (compose, override_path, id) = self.compose(&part);
        let timeout_ms = part.options.stats_timeout_ms;
        let input = StatsInput { compose, override_path, managed: managed.clone(), edge_service: EDGE_SERVICE.to_owned(), timeout_ms };
        let stop = self.boot.stop_arc();
        let outcome = tokio::select! {
            biased;
            () = stop.cancelled() => return Err(stopped()),
            outcome = read_stats(&input) => outcome,
        };
        let unreadable = |what: &str| SandboxFailure::platform(format!("{what} ({id})"));
        let json = match outcome {
            StatsOutcome::Done(json) => json,
            StatsOutcome::ListFailed { timed_out, .. } => return Err(unreadable(if timed_out { "컨테이너 목록을 시간 안에 읽지 못했습니다" } else { "컨테이너 목록을 읽지 못했습니다" })),
            StatsOutcome::InspectFailed { timed_out, .. } => return Err(unreadable(if timed_out { "컨테이너 상태를 시간 안에 읽지 못했습니다" } else { "컨테이너 상태를 읽지 못했습니다" })),
            StatsOutcome::TimedOut => return Err(unreadable("컨테이너 사용량을 시간 안에 읽지 못했습니다")),
            StatsOutcome::Parse(message) => return Err(SandboxFailure::platform(message)),
        };
        let Ok(JsValue::Arr(rows)) = js_json::parse_native(&json) else { return Err(SandboxFailure::platform("컨테이너 사용량의 모양을 알 수 없습니다")) };
        let mut usage = Vec::with_capacity(rows.len());
        for row in &rows {
            let Some(JsValue::Str(service)) = row.prop("service") else { return Err(SandboxFailure::platform("컨테이너 사용량 행에 서비스 이름이 없습니다")) };
            let Some(JsValue::Bool(oom_killed)) = row.prop("oomKilled") else { return Err(SandboxFailure::platform(format!("서비스 {service}의 OOM 여부를 읽지 못했습니다"))) };
            let memory_limit_bytes = match row.prop("memoryLimitBytes") {
                None | Some(JsValue::Null) => None,
                Some(JsValue::Num(bytes)) => Some(*bytes),
                Some(_) => return Err(SandboxFailure::platform(format!("서비스 {service}의 메모리 상한을 읽지 못했습니다"))),
            };
            usage.push(ServiceUsage { service: service.clone(), oom_killed: *oom_killed, memory_limit_bytes });
        }
        // 컨테이너가 하나도 안 보이는 것을 "OOM 없음"으로 읽지 않는다
        if let Some(missing) = managed.iter().find(|name| !usage.iter().any(|row| row.service == **name)) {
            return Err(SandboxFailure::platform(format!("서비스 {missing}의 컨테이너를 찾지 못해 사용량을 읽지 못했습니다 ({id})")));
        }
        Ok(usage)
    }

    pub(super) async fn sb_logs(&self, service: String) -> ServiceLogs {
        let fail = |failure: SandboxFailure| ServiceLogs { lines: Vec::new(), failure: Some(failure) };
        let part = match self.part() {
            Ok(part) => part,
            Err(failure) => return fail(failure),
        };
        if let Err(failure) = self.live().and_then(|()| self.check_service(&service).map(|_| ())) {
            return fail(failure);
        }
        let (compose, override_path, id) = self.compose(&part);
        let argv = compose_command_args(&id, &compose.project_root, &compose.compose_path, &override_path, &compose_logs_args(&[service], false, LOG_TAIL));
        let stop = self.boot.stop_arc();
        let (result, overflowed) = run_command_with_limit_flagged(&compose.docker_bin, &argv, None, compose.env.as_deref(), None, async move { stop.cancelled().await }, self.limits.stream_limit).await;
        let lines: Vec<String> = result
            .stdout
            .lines()
            .filter_map(|raw| match parse_log_line(raw).as_ref().and_then(|line| line.prop("text")) {
                Some(JsValue::Str(text)) => Some(text.clone()),
                _ => None,
            })
            .collect();
        let failure = if self.boot.is_cancelled() {
            Some(stopped())
        } else if overflowed {
            Some(SandboxFailure::new(format!("로그가 스트림당 {}바이트 상한을 넘어 잘렸습니다", self.limits.stream_limit)))
        } else if result.exit_code != 0 {
            Some(SandboxFailure::platform(format!("로그를 읽지 못했습니다 (docker 종료 코드 {})", result.exit_code)))
        } else {
            None
        };
        ServiceLogs { lines, failure }
    }

    pub(super) async fn sb_exec(&self, service: String, command: Vec<String>, input: Option<String>) -> Result<ExecOutput, SandboxFailure> {
        let part = self.part()?;
        self.live()?;
        self.check_service(&service)?;
        if command.is_empty() {
            return Err(SandboxFailure::new("실행할 명령이 비어 있습니다"));
        }
        if input.as_ref().is_some_and(|text| text.len() > self.limits.input_limit) {
            return Err(SandboxFailure::new(format!("표준 입력이 {}바이트 상한을 넘어 명령을 돌리지 않았습니다", self.limits.input_limit)));
        }
        let (compose, override_path, id) = self.compose(&part);
        // 셸 문자열로 잇지 않고 인자 배열 그대로 넘긴다
        let argv = compose_command_args(&id, &compose.project_root, &compose.compose_path, &override_path, &compose_exec_args(&service, &command));
        let stop = self.boot.stop_arc();
        let (result, overflowed) = run_command_with_limit_flagged(&compose.docker_bin, &argv, input.as_deref(), compose.env.as_deref(), None, async move { stop.cancelled().await }, self.limits.stream_limit).await;
        if self.boot.is_cancelled() {
            return Err(stopped());
        }
        if overflowed {
            return Err(SandboxFailure::new(format!("출력이 스트림당 {}바이트 상한을 넘어 명령을 끊었습니다(잘린 출력을 결과로 쓰지 않습니다)", self.limits.stream_limit)));
        }
        Ok(ExecOutput { exit_code: Some(result.exit_code), stdout: result.stdout, stderr: result.stderr })
    }

    pub(super) async fn sb_endpoint(&self, service: String) -> Result<String, SandboxFailure> {
        let part = self.part()?;
        self.live()?;
        let names = self.check_service(&service)?;
        let edge_port = edge_port_for(&names, &service).map_err(SandboxFailure::new)?.to_string();
        let (compose, override_path, id) = self.compose(&part);
        let stop = self.boot.stop_arc();
        let read = tokio::select! {
            biased;
            () = stop.cancelled() => return Err(stopped()),
            read = read_edge_port(&compose, &override_path, EDGE_SERVICE, &edge_port) => read,
        };
        let port = match read {
            EdgePort::Port(port) if port.fract() == 0.0 && (1.0..=65535.0).contains(&port) => port as u16,
            EdgePort::Port(_) => return Err(SandboxFailure::platform(format!("엔드포인트의 포트가 TCP 포트가 아닙니다 ({id})"))),
            EdgePort::Docker { stderr, .. } => return Err(SandboxFailure::platform(format!("엔드포인트를 읽지 못했습니다 ({id})\n{}", stderr.trim()))),
            EdgePort::Unparsed(message) => return Err(SandboxFailure::platform(message)),
        };
        let mut issued = part.lock_issued();
        issued.retain(|(name, _)| *name != service);
        issued.push((service, port));
        Ok(format!("http://127.0.0.1:{port}"))
    }

    pub(super) async fn sb_http(&self, request: ServiceRequest, cap: usize) -> Result<ServiceResponse, SandboxFailure> {
        let part = self.part()?;
        self.live()?;
        let url = Url::parse(&request.href).map_err(|_| SandboxFailure::new("요청 주소를 읽지 못했습니다"))?;
        // 여는 쪽: 발급한 주소(http, 사용자 정보 없음, IPv4 127.0.0.1, 발급한 포트)만. 연결하는 곳은 이 파싱한 값에서만 나온다
        let port = issued_port(&part, &url)?;
        if !ALLOWED_METHODS.contains(&request.method.as_str()) {
            return Err(SandboxFailure::new(format!("허용하지 않는 메서드입니다: {:?}", request.method)));
        }
        for (name, value) in &request.headers {
            if FORBIDDEN_HEADERS.contains(&name.to_ascii_lowercase().as_str()) {
                return Err(SandboxFailure::new(format!("연결을 정하는 요청 머리는 보내지 않습니다: {name}")));
            }
            // 연결하기 전에 이름과 값이 올바른지 본다(올바르지 않은 머리 때문에 연결만 하고 끊지 않는다)
            if hyper::header::HeaderName::from_bytes(name.as_bytes()).is_err() || hyper::header::HeaderValue::from_str(value).is_err() {
                return Err(SandboxFailure::new(format!("요청 머리의 이름이나 값이 올바르지 않습니다: {name}")));
            }
        }
        let body = if request.method == "GET" { String::new() } else { request.body.unwrap_or_default() };
        if body.len() > cap {
            return Err(SandboxFailure::new("요청 본문이 상한을 넘었습니다"));
        }
        let mut target = url.path().to_owned();
        if let Some(query) = url.query().filter(|query| !query.is_empty()) {
            target.push('?');
            target.push_str(query);
        }
        let resolved = Resolved { target, host: format!("127.0.0.1:{port}") };
        let Ok(_permit) = part.slots.acquire().await else { return Err(SandboxFailure::new("요청 자리를 얻지 못했습니다")) };
        let stop = self.boot.stop_arc();
        let sent = tokio::select! {
            biased;
            () = stop.cancelled() => return Err(stopped()),
            sent = tokio::time::timeout(self.limits.http_timeout, fetch_with(port, &resolved, &request.method, &request.headers, &body, cap)) => sent,
        };
        let response = match sent {
            Err(_) => return Err(SandboxFailure::new("요청이 시간 안에 끝나지 않아 중단했습니다")),
            Ok(Err(message)) => return Err(SandboxFailure::new(message)),
            Ok(Ok(response)) => response,
        };
        if response.truncated {
            return Err(SandboxFailure::new(format!("응답 본문이 {cap}바이트 상한을 넘어 끝까지 읽지 않았습니다")));
        }
        Ok(ServiceResponse { status: response.status, text: decode_text(&response.body) })
    }
}
