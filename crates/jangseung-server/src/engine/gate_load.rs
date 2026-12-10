//! 게이트 호스트의 부하 효과(H6e-2c, ADR-333, #1794)의 본체. `EngineGateEffects`의 `load_supported`·`run_load`가 부른다.
//! **어디에도 잇지 않았다**(시험이 부른다). 새 판정을 만들지 않았다: 러너를 돌리는 일은 `jangseung_io::lifecycle_io::run_load`(napi가 부르는 같은 함수)를 효과 경계에 감쌌다.
//!
//! # 막는 쪽/여는 쪽 (함수를 부르는 자리마다)
//! - `run_load`의 요청: **여는 쪽(허용 목록)**이다(받은 요청이 러너로 나간다). 호스트가 이미 선언과 글자까지 같은 요청만 넘기지만 효과도 한 번 더 건다:
//!   서비스는 이 세션의 managed 서비스 이름과 글자 그대로 같아야 하고(`check_service`), 메서드는 다섯 가지, 경로는 `/`로 시작하고 `//`로 시작하지 않으며 제어 문자가 없어야 하고,
//!   수는 상한(동시 연결 1000·요청 10000·준비 1000) 안이어야 한다. **대상은 서비스 이름과 그 서비스의 컨테이너 포트로만 정해진다**(러너 설정의 `host`·`port`). 호스트의 전달 포트(`endpoint`가 발급한 주소)로는 보내지 않는다
//!   (Colima의 포트 전달은 ssh 터널이라 부하에 끊긴다). 그래서 e-2b의 "발급한 주소" 규칙은 여기에 해당하지 않고 서비스 이름 허용 목록이 그 자리를 맡는다.
//! - `load_supported`: 읽지 못하면 `Err`(`false`로 답하지 않는다). 설정을 이은 효과는 `true`다(Node `Boolean(sandbox.runLoad)`).
//! - 재지 못한 것은 통과가 아니다: 서비스가 실행 중이 아님·상태를 읽지 못함·러너가 비0으로 끝남(137은 메모리 한도)·결과를 읽지 못함·시간 초과·설정을 만들지 못함은 모두 `Err`다.
//!   결과(`Done`)는 러너 출력과 같은 규칙(`parse_load_output`)으로 이미 한 번 읽은 것이고, 호스트가 한 번 더 읽는다.
//!
//! # 버려지거나 신호가 서면
//! 러너는 **띄운 작업**에서 돈다. 호스트가 시간 상한·세 신호로 효과의 Future를 버리면 취소 신호(`CancelOnDrop`)가 올라, 작업이 docker 클라이언트를 끝내고
//! **이 실행이 만든 이름(`<id>-load-<무작위>`)으로만** `docker rm --force`를 부른다. `docker * prune`은 쓰지 않는다. 세션 종료 신호도 같은 길이다.
//!
//! # 한계
//! 러너 컨테이너를 이름으로 지우는 일은 **작업이 끝까지 도는 것**에 기댄다. 프로세스가 통째로 죽으면(런타임 종료·SIGKILL) 지우지 못한다
//! (컨테이너는 `--rm`이고 러너가 스스로 끝내는 상한(60초)이 있어 오래 남지 않는다. 남으면 종료 정리가 샌드박스 라벨로 찾는다).

use std::sync::Arc;
use std::time::Duration;

use jangseung_guard::edge_config::{EDGE_IMAGE, SANDBOX_NETWORK};
use jangseung_guard::js_json::{self, JsValue};
use jangseung_io::container_verify::Cancel;
use jangseung_io::gate_host::{LoadRequest, SandboxFailure};
use jangseung_io::lifecycle_io::{run_load, LoadInput, LoadOutcome};

use super::gate_effects::EngineGateEffects;
use super::gate_sandbox::{stopped, CancelOnDrop};

/// 러너 스크립트 원문(Node는 `packages/sandbox/load/runner.mjs`를 읽는다)
const RUNNER_SCRIPT: &str = include_str!("../../../../packages/sandbox/load/runner.mjs");
const ALLOWED_METHODS: [&str; 5] = ["GET", "POST", "PUT", "PATCH", "DELETE"];
const MAX_CONCURRENT: u32 = 1000;
const MAX_REQUESTS: u32 = 10_000;
const MAX_WARMUP: u32 = 1000;
/// 정지 신호 뒤 러너 컨테이너 정리를 기다리는 시간
const CLEANUP_WAIT: Duration = Duration::from_secs(30);
/// 러너가 비0으로 끝났을 때 사유에 싣는 stderr의 끝 줄 수(Node `redactedTail(…, 5)`)
const STDERR_TAIL: usize = 5;
const STDOUT_TAIL: usize = 3;

fn tail(text: &str, lines: usize) -> String {
    let all: Vec<&str> = text.trim().lines().collect();
    all[all.len().saturating_sub(lines)..].join("\n")
}

impl EngineGateEffects {
    pub(super) fn ld_supported(&self) -> Result<bool, SandboxFailure> {
        self.part()?;
        Ok(true)
    }

    /// 이 서비스의 컨테이너 포트(프로젝트 값의 `managed`). 읽지 못하거나 포트가 아니면 `Err`다
    fn managed_port(&self, service: &str) -> Result<f64, SandboxFailure> {
        let project = self.boot.project();
        let Some(JsValue::Arr(managed)) = project.prop("managed") else { return Err(SandboxFailure::new("프로젝트 값의 managed를 읽지 못했습니다")) };
        let found = managed.iter().find_map(|entry| match entry {
            JsValue::Arr(pair) => match (pair.first(), pair.get(1)) {
                (Some(JsValue::Str(name)), Some(spec)) if name == service => Some(spec),
                _ => None,
            },
            _ => None,
        });
        match found.and_then(|spec| spec.prop("port")) {
            Some(JsValue::Num(port)) if port.fract() == 0.0 && (1.0..=65535.0).contains(port) => Ok(*port),
            _ => Err(SandboxFailure::new(format!("서비스 {service}의 컨테이너 포트를 읽지 못했습니다"))),
        }
    }

    pub(super) async fn ld_run(&self, request: LoadRequest) -> Result<JsValue, SandboxFailure> {
        let part = self.part()?;
        self.live()?;
        self.check_service(&request.service)?;
        let bad = |what: &str| SandboxFailure::new(format!("부하 확인 요청이 올바르지 않아 돌리지 않았습니다: {what}"));
        if !ALLOWED_METHODS.contains(&request.method.as_str()) {
            return Err(bad("메서드"));
        }
        if !request.path.starts_with('/') || request.path.starts_with("//") || request.path.chars().any(|c| c.is_control() || c == ' ') {
            return Err(bad("경로"));
        }
        if !(1..=MAX_CONCURRENT).contains(&request.concurrent) || !(request.concurrent..=MAX_REQUESTS).contains(&request.requests) || request.warmup > MAX_WARMUP {
            return Err(bad("수"));
        }
        for (name, value) in &request.headers {
            if hyper::header::HeaderName::from_bytes(name.as_bytes()).is_err() || hyper::header::HeaderValue::from_str(value).is_err() {
                return Err(bad("머리"));
            }
        }
        let port = self.managed_port(&request.service)?;
        let (compose, override_path, id) = self.compose(&part);
        let cached = *part.load_cpus.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        let service = request.service.clone();
        let input = LoadInput {
            compose,
            override_path,
            service: request.service.clone(),
            port,
            sandbox_network: SANDBOX_NETWORK.to_owned(),
            image: EDGE_IMAGE.to_owned(),
            request_json: js_json::to_native(&request.to_value()),
            requests: f64::from(request.requests),
            concurrent: f64::from(request.concurrent),
            runner_script: RUNNER_SCRIPT.to_owned(),
            daemon_cpus: cached,
            limit_ms: self.limits.load_limit_ms,
            signal_already_aborted: self.boot.is_cancelled(),
        };
        let cancel = Arc::new(Cancel::default());
        let _guard = CancelOnDrop(cancel.clone());
        let stop = self.boot.stop_arc();
        let task_cancel = cancel.clone();
        // 띄운 작업에서 돈다: 이 Future가 버려지면 `_guard`가 취소 신호를 올리고 작업이 이 실행의 이름으로 러너 컨테이너를 지운다
        let mut task = tokio::spawn(async move { run_load(&input, &task_cancel).await });
        let joined = tokio::select! {
            biased;
            () = stop.cancelled() => {
                cancel.cancel();
                if tokio::time::timeout(CLEANUP_WAIT, &mut task).await.is_err() {
                    task.abort();
                }
                return Err(stopped());
            }
            joined = &mut task => joined,
        };
        let Ok(report) = joined else { return Err(SandboxFailure::platform(format!("부하 러너 작업이 끝나지 못했습니다 ({id})"))) };
        if let Some(read) = report.daemon_cpus_read {
            *part.load_cpus.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = Some(read);
        }
        if self.boot.is_cancelled() {
            return Err(stopped());
        }
        match report.outcome {
            LoadOutcome::Done(json) => match js_json::parse_native(&json) {
                Ok(value @ JsValue::Obj(_)) => Ok(value),
                _ => Err(SandboxFailure::platform("부하 러너의 결과를 읽지 못했습니다")),
            },
            LoadOutcome::InvalidId => Err(SandboxFailure::platform(format!("b-studio가 만든 샌드박스 id가 아닙니다: {id}"))),
            LoadOutcome::StateUnreadable(message) | LoadOutcome::ConfigInvalid(message) => Err(SandboxFailure::platform(message)),
            LoadOutcome::NotRunning(state) => Err(SandboxFailure::new(format!("'{service}' 서비스가 실행 중이 아니어서 부하 확인을 돌릴 수 없습니다 (상태: {state})"))),
            LoadOutcome::Aborted => Err(stopped()),
            LoadOutcome::TimedOut => Err(SandboxFailure::platform("부하 러너가 제한 시간 안에 끝나지 않았습니다")),
            LoadOutcome::RunnerFailed { exit_code, stderr } => {
                let reason = if exit_code == 137 { "러너가 메모리 한도(512MB)를 넘어 종료됐습니다".to_owned() } else { self.redact_tail(&stderr, STDERR_TAIL) };
                Err(SandboxFailure::platform(format!("부하 러너를 실행하지 못했습니다 (종료 코드 {exit_code})\n{reason}")))
            }
            LoadOutcome::Unreadable { stdout } => Err(SandboxFailure::platform(format!("부하 러너의 결과를 읽지 못했습니다\n{}", self.redact_tail(&stdout, STDOUT_TAIL)))),
        }
    }

    fn redact_tail(&self, text: &str, lines: usize) -> String {
        use jangseung_io::gate_host::GateEffects;
        GateEffects::redact(self, &tail(text, lines))
    }
}
