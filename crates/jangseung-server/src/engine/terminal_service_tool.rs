//! 터미널 도구 `run_in_service`(H7b-3, ADR-293, #1638)와 `service_logs`·`service_stats`(H7b-4, ADR-294, #1644)의 본체. `packages/agent/src/tools.ts`의 `run_in_service` 갈래(`sandbox.exec` → 출력 조립 → `clipCommandOutput`)와
//! `LocalDockerProvider.exec`(`docker compose … exec -T <서비스> <argv…>`)를 옮겼다. `http_request`는 `terminal_http_tool`이 한다. 나머지(`restart_service`)는 `inner`(`NotRunningYet`)가 계속 거절한다. 어디에도 잇지 않았다(처리기가 이 본체를 쓰지만 열기는 그대로 501이다).
//!
//! # 막는 쪽/여는 쪽
//! - 입력의 서비스 이름·명령 모양·정책 판정은 `terminal_tool::judge_call`이 이미 했다(여는 칸은 거기 둘뿐이다). 이 모듈에는 **새로 여는 칸이 없다**. 다만 본체가 한 번 더 막는 칸이 하나 있다: 서비스 이름이 `-`로 시작하면 거절한다(아래).
//! - 가림은 **비어 있는 `Redactor`**다. Rust 세션은 시크릿을 쥐지 않는다: 켜기가 시크릿이 있는 프로젝트를 거절하고(`has_secrets`), `terminal_tools::gate_refusal`이 시크릿 선언이 있는 세션의 도구를 거절한다(H7b-1, 결정 ⑥).
//!   따라서 "가릴 값이 없다"는 사실이 불변식이다. 이 모듈은 그래도 **가림 → 조립 → 자르기** 순서를 지킨다(나중에 시크릿을 쥐게 되어도 순서가 틀리지 않게). 자른 뒤에 가리면 잘린 값이 패턴과 맞지 않아 남는다.
//!
//! # `-`로 시작하는 명령 인자
//! `docker compose exec -T <서비스> <명령…>`에서 서비스 이름 **뒤**의 `-u root`·`--privileged`를 compose가 자기 옵션으로 읽는가: 읽지 않는다. compose의 `exec` 명령은 `Flags().SetInterspersed(false)`라서
//! 첫 위치 인자(서비스 이름) 뒤는 모두 명령 인자다(`opts.service = args[0]`, `opts.command = args[1:]`; docker/compose `cmd/compose/exec.go`를 읽어 확인했다. 진짜 docker로는 재지 않았다, ADR-293).
//! 그러나 **서비스 이름 앞**은 옵션 구역이다. 서비스 이름이 `-`로 시작하면 옵션으로 읽힐 수 있으므로 본체가 거절한다(서비스 이름은 `studio.yaml`이 정하고 입력 검사가 글자 그대로 같은 것만 허용하지만, 막는 칸을 하나 더 둔다).
//!
//! # 상한과 시간
//! 스트림(stdout·stderr)마다 16MiB에서 **읽는 중에** 자식을 죽인다(`run_command_with_limit_flagged`, 결정 ④). 다 읽은 뒤에 재지 않는다. Node는 256MiB다. 넘으면 stderr 끝에 안내 글을 붙인다.
//! 180초 시간 상한과 세션 중지·실행 취소·턴 끝 시간 상한(`ToolCtx::aborted`)이 서면 `docker compose exec` 자식을 죽인다.
//!
//! # Future가 버려지거나 패닉하면
//! 처리기가 도구 처리 전체를 `tokio::spawn`으로 돌려 호출 연결이 끊겨도 이 본체는 끝까지 돈다. 그래도 Future가 버려지면(런타임 종료 등) 자식은 `kill_on_drop`으로 죽고 읽기 작업은 EOF로 끝난다.
//! **컨테이너 안에서 돌던 명령까지 죽는 것은 아니다**: 죽는 것은 호스트의 `docker compose exec` 클라이언트이고, 컨테이너 안의 프로세스는 `docker exec`의 성질상 계속 돈다(Node도 같다, 한계로 ADR에 적었다).

use std::sync::Arc;
use std::time::Duration;

use jangseung_guard::compose_args::{compose_command_args, compose_exec_args, compose_logs_args};
use jangseung_guard::docker_format::parse_log_line;
use jangseung_guard::edge_config::EDGE_SERVICE;
use jangseung_guard::js;
use jangseung_guard::js_json::{self, JsValue};
use jangseung_guard::secrets::Redactor;
use jangseung_guard::tool_input::{clamp, service_allowed};
use jangseung_guard::tool_output::{clip_command_output, clip_text};
use jangseung_guard::usage::describe_usage;
use jangseung_io::process::run_command_with_limit_flagged;
use jangseung_io::snapshot_io::{read_stats, StatsInput, StatsOutcome};
use jangseung_io::up_loop::ComposeRef;
use jangseung_session::terminal_text::TERMINAL_RUN_CLOSED_DENY;

use super::terminal_core::BoxFut;
use super::terminal_http_tool::{HTTP_BODY_LIMIT, HTTP_TIMEOUT};
use super::terminal_tool::{BodyOutcome, ToolBody, ToolCtx};
use crate::auth::{js_trim, Env};

/// `COMMAND_TIMEOUT_MS`(`packages/agent/src/tools.ts`)
pub const COMMAND_TIMEOUT: Duration = Duration::from_secs(180);
/// 스트림마다 읽는 중에 끊는 상한(결정 ④). Node의 `maxBuffer`는 256MiB다
pub const STREAM_LIMIT: usize = 16 * 1024 * 1024;
/// `COMMAND_OUTPUT_BUDGET`(`packages/agent/src/tool-output.ts`)
pub const COMMAND_OUTPUT_BUDGET: f64 = 6_000.0;
/// `LEAN_SUCCESS_OUTPUT_BUDGET`
pub const LEAN_SUCCESS_OUTPUT_BUDGET: f64 = 800.0;

/// 에이전트의 자가 확인 범위(`JANGSEUNG_SELF_CHECK`)
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SelfCheck {
    Lean,
    Full,
}

/// `selfCheckMode(env)`: 비어 있거나 `lean`이면 lean, `full`이면 full, 그 밖은 오류(Node는 500을 던진다)
pub fn self_check_of(env: &Env) -> Result<SelfCheck, String> {
    let raw = env.get("JANGSEUNG_SELF_CHECK").map(js_trim).unwrap_or("");
    match raw {
        "" | "lean" => Ok(SelfCheck::Lean),
        "full" => Ok(SelfCheck::Full),
        other => Err(format!("JANGSEUNG_SELF_CHECK는 full 또는 lean이어야 합니다 (지금 값: {other})")),
    }
}

/// `LOGS_OUTPUT_LIMIT`(`packages/agent/src/tool-output.ts`)
pub const LOGS_OUTPUT_LIMIT: f64 = 30_000.0;
/// `STATS_TIMEOUT_MS`(`packages/sandbox/src/docker/compose-provider.ts`): 사용량 조회(ps·inspect·stats) 전체의 상한
pub const STATS_TIMEOUT: Duration = Duration::from_millis(15_000);

/// 시간·상한(시험이 줄여서 넣는다)
#[derive(Debug, Clone, Copy)]
pub struct ExecLimits {
    /// `run_in_service`와 `service_logs`의 시간 상한. Node의 `service_logs`에는 시간 상한이 없고(신호만 본다) 이 엔진이 같은 값을 둔다(ADR-294)
    pub timeout: Duration,
    pub stream_limit: usize,
    /// `service_stats`의 상한(Node `statsTimeoutMs`)
    pub stats_timeout: Duration,
    /// `http_request`의 시간 상한(Node `HTTP_TIMEOUT_MS` 30초). 연결부터 본문 끝까지 전체에 걸린다
    pub http_timeout: Duration,
    /// `http_request`의 응답 본문 상한(읽는 중에 끊는다, 결정 ④)
    pub http_body_limit: usize,
}

impl Default for ExecLimits {
    fn default() -> Self {
        ExecLimits { timeout: COMMAND_TIMEOUT, stream_limit: STREAM_LIMIT, stats_timeout: STATS_TIMEOUT, http_timeout: HTTP_TIMEOUT, http_body_limit: HTTP_BODY_LIMIT }
    }
}

/// docker compose를 부를 대상: 세션의 켜기가 쓴 것과 같은 값(`CreatedSandbox::compose_ref`·`override_path`·`id`)
#[derive(Debug, Clone)]
pub struct ExecTarget {
    pub compose: ComposeRef,
    pub override_path: String,
    pub sandbox_id: String,
}

/// `run_in_service`를 돌리고 나머지 도구는 `inner`에 맡기는 본체
pub struct ServiceTools {
    /// 읽지 못했으면 `Err`(`run_in_service`가 실패 결과로 거절한다)
    pub(super) target: Result<ExecTarget, String>,
    self_check: Result<SelfCheck, String>,
    pub(super) limits: ExecLimits,
    inner: Arc<dyn ToolBody>,
    /// managed 서비스 이름(`service_logs`가 허용하는 이름, `service_stats`가 사용량을 합칠 때 쓰는 이름). **정하지 않았으면 `None`이고 두 도구는 거절한다**(비어 있는 목록으로 읽지 않는다)
    pub(super) managed: Option<Vec<String>>,
    /// **비어 있다**(모듈 머리말). 시험만 `with_redactor`로 바꿔 가림 → 자르기 순서를 본다
    pub(super) redactor: Redactor,
}

impl ServiceTools {
    pub fn new(target: Result<ExecTarget, String>, self_check: Result<SelfCheck, String>, limits: ExecLimits, inner: Arc<dyn ToolBody>) -> Self {
        ServiceTools { target, self_check, limits, inner, managed: None, redactor: Redactor::new(Vec::new()) }
    }

    /// managed 서비스 이름을 정한다(세션의 `studio.yaml`에서 읽은 값)
    #[must_use]
    pub fn with_managed(mut self, managed: Vec<String>) -> Self {
        self.managed = Some(managed);
        self
    }

    /// **시험 전용**: 가림 값을 넣어 "가림 → 조립 → 자르기" 순서를 본다. 실제 세션은 부르지 않는다(Rust 세션은 시크릿을 쥐지 않는다)
    #[doc(hidden)]
    #[must_use]
    pub fn with_redactor(mut self, redactor: Redactor) -> Self {
        self.redactor = redactor;
        self
    }
}

/// `run_in_service`의 출력 조립(`raw` → 예산 → `clipCommandOutput`). 가린 stdout·stderr를 받는다: **가림은 이 함수 앞에서 끝나 있어야 한다**(자른 뒤에 가리면 잘린 값이 남는다).
/// lean이고 종료 코드가 0이면 예산 800자, 아니면 6000자. `raw_chars`는 자르기 전 UTF-16 길이다
pub fn assemble(exit_code: i64, stdout: &str, stderr: &str, self_check: SelfCheck) -> BodyOutcome {
    let raw = format!("exit code {exit_code}\n--- stdout\n{stdout}\n--- stderr\n{stderr}");
    let budget = if self_check == SelfCheck::Lean && exit_code == 0 { LEAN_SUCCESS_OUTPUT_BUDGET } else { COMMAND_OUTPUT_BUDGET };
    BodyOutcome { ok: exit_code == 0, content: clip_command_output(&raw, budget), raw_chars: Some(js::utf16_len(&raw)) }
}

/// `clamp(integer(args, 'lines'), 1, 400)`를 `String(tail)`로 바꾼 값. 숫자가 아니면(NaN) `None`: 입력 검사가 막지만 상한을 풀 수 없으므로 본체도 거절한다
pub fn tail_of(lines: f64) -> Option<String> {
    let clamped = clamp(lines, 1.0, 400.0);
    (!clamped.is_nan()).then(|| format!("{}", clamped as u32))
}

/// `service_logs`의 출력 조립(`tailLogs` + `clipText`): 줄이 없으면 `(no logs)`, 줄은 `\n`으로 잇고 30000자로 자른다. **줄은 가려진 것이어야 한다**
/// (자른 뒤에 가리면 잘린 값이 남는다). `raw_chars`는 자르기 전(`(no logs)` 포함) UTF-16 길이다
pub fn assemble_logs(lines: &[String]) -> BodyOutcome {
    let raw = if lines.is_empty() { "(no logs)".to_owned() } else { lines.join("\n") };
    BodyOutcome { ok: true, content: clip_text(&raw, LOGS_OUTPUT_LIMIT, None), raw_chars: Some(js::utf16_len(&raw)) }
}

/// `service_stats`의 출력 조립: 사용량 목록(JSON 배열)을 `describeUsage` 줄로 잇고, 없으면 `(no containers)`. 읽지 못하는 모양이면 `Err`다
pub fn assemble_stats(usage_json: &str) -> Result<BodyOutcome, String> {
    let usage = js_json::parse_native(usage_json)?;
    let JsValue::Arr(items) = &usage else { return Err("사용량이 배열이 아닙니다".to_owned()) };
    let content = if items.is_empty() { "(no containers)".to_owned() } else { items.iter().map(describe_usage).collect::<Result<Vec<_>, _>>()?.join("\n") };
    Ok(BodyOutcome { ok: true, content, raw_chars: None })
}

/// Node `describeSandboxFailure`의 판별(`/is not running\b/i`)
fn mentions_not_running(text: &str) -> bool {
    let lower = text.to_lowercase();
    let needle = "is not running";
    let mut from = 0;
    while let Some(at) = lower[from..].find(needle) {
        let end = from + at + needle.len();
        if !lower[end..].chars().next().is_some_and(|next| next.is_alphanumeric() || next == '_') {
            return true;
        }
        from = end;
    }
    false
}

/// 실패 글. 꺼진 컨테이너를 가리키면 안내를 붙인다(자동 복구는 하지 않는다, 결정 ⑤)
pub(super) fn failure_text(message: String) -> String {
    if mentions_not_running(&message) {
        format!("{message}\n{INFRA_NOTE}")
    } else {
        message
    }
}

/// 컨테이너가 꺼져 있을 때 결과 끝에 붙이는 안내(Node `describeSandboxFailure`의 안내에서 **자동 복구를 뺀** 글, 결정 ⑤).
/// 이 엔진은 컨테이너를 다시 올리지 않으므로 "다시 올렸다"는 말도 "올리지 못했다"는 말도 쓰지 않는다
pub const INFRA_NOTE: &str = "[jangseung] 샌드박스 인프라 문제라 코드로 고칠 수 없습니다 — 컨테이너가 꺼져 있고 이 엔진은 컨테이너를 다시 올리지 않습니다. 재시작·로그 확인을 반복하지 말고 이 사실을 요약에 남기세요.";

/// docker compose가 꺼진 서비스에 exec할 때 stderr에 내는 글
fn not_running_text(service: &str) -> String {
    format!("service \"{service}\" is not running")
}

/// 상한을 넘겨 자식을 죽였을 때 stderr 끝에 붙이는 글(Node에는 없다: Node는 256MiB에서 같은 일이 난다)
fn overflow_note(limit: usize) -> String {
    format!("[jangseung] 출력이 스트림당 {limit}바이트 상한에 닿아 명령을 종료했습니다. 출력은 잘려 있습니다")
}

impl ServiceTools {
    async fn run_in_service(&self, args: &JsValue, ctx: &ToolCtx<'_>) -> Result<BodyOutcome, String> {
        let self_check = self.self_check.clone()?;
        let target = self.target.as_ref().map_err(Clone::clone)?;
        let service = args.prop("service").and_then(JsValue::as_str).ok_or("service가 글이 아닙니다")?;
        // `docker compose exec`는 서비스 이름 앞을 옵션으로 읽는다. 옵션으로 읽힐 이름은 거절한다(모듈 머리말)
        if service.starts_with('-') {
            return Err(format!("서비스 이름이 '-'로 시작해 compose 옵션으로 읽힐 수 있어 실행하지 않았습니다: {service}"));
        }
        let Some(JsValue::Arr(items)) = args.prop("command") else { return Err("command가 배열이 아닙니다".to_owned()) };
        let command = items.iter().map(|item| item.as_str().map(str::to_owned)).collect::<Option<Vec<_>>>().ok_or("command의 항목이 글이 아닙니다")?;
        // 이미 닫혔으면 자식을 띄우지 않는다
        if ctx.is_aborted() {
            return Ok(BodyOutcome { ok: false, content: TERMINAL_RUN_CLOSED_DENY.to_owned(), raw_chars: None });
        }
        // 셸을 거치지 않고 인자 배열 그대로 넘긴다(`compose_exec_args`)
        let argv = compose_command_args(&target.sandbox_id, &target.compose.project_root, &target.compose.compose_path, &target.override_path, &compose_exec_args(service, &command));
        let timeout = self.limits.timeout;
        let cancel = async {
            tokio::select! {
                () = tokio::time::sleep(timeout) => {}
                () = ctx.aborted() => {}
            }
        };
        let (result, overflowed) = run_command_with_limit_flagged(&target.compose.docker_bin, &argv, None, target.compose.env.as_deref(), None, cancel, self.limits.stream_limit).await;
        // 가림 → 조립 → 자르기
        let stdout = self.redactor.redact(&result.stdout);
        let mut stderr = self.redactor.redact(&result.stderr);
        if overflowed {
            if !stderr.is_empty() && !stderr.ends_with('\n') {
                stderr.push('\n');
            }
            stderr.push_str(&overflow_note(self.limits.stream_limit));
        }
        let mut outcome = assemble(i64::from(result.exit_code), &stdout, &stderr, self_check);
        if result.exit_code != 0 && stderr.contains(&not_running_text(service)) {
            outcome.content.push('\n');
            outcome.content.push_str(INFRA_NOTE);
        }
        Ok(outcome)
    }
}

impl ServiceTools {
    /// 세션 중지·실행 취소·턴 끝 상한이 이미 섰으면 자식을 띄우지 않는 결과
    pub(super) fn closed() -> BodyOutcome {
        BodyOutcome { ok: false, content: TERMINAL_RUN_CLOSED_DENY.to_owned(), raw_chars: None }
    }

    /// `service_logs`: `docker compose logs --no-color --timestamps --tail N <서비스>`(follow 없음). 줄은 `parseLogLine`으로 시각·접두를 떼고(내용 없는 줄은 버린다), 가린 뒤 잇고 자른다
    async fn service_logs(&self, args: &JsValue, ctx: &ToolCtx<'_>) -> Result<BodyOutcome, String> {
        let target = self.target.as_ref().map_err(Clone::clone)?;
        let managed = self.managed.as_ref().ok_or("managed 서비스 목록을 읽지 못해 로그를 읽지 않았습니다")?;
        let service = args.prop("service").and_then(JsValue::as_str).ok_or("service가 글이 아닙니다")?;
        // 여는 쪽(허용 목록): managed 서비스만. 입력 검사는 부가 서비스도 통과시키므로 본체가 한 번 더 거른다(결정 ②)
        if !service_allowed(service, managed) {
            return Err(format!("service_logs는 managed 서비스만 읽습니다 (부가 서비스는 읽지 않습니다): {service}"));
        }
        // `docker compose logs`는 옵션 뒤에 서비스 이름을 받아 `-`로 시작하는 이름이 옵션으로 읽힐 수 있다
        if service.starts_with('-') {
            return Err(format!("서비스 이름이 '-'로 시작해 compose 옵션으로 읽힐 수 있어 실행하지 않았습니다: {service}"));
        }
        // 줄 수는 입력 검사가 정수임을 이미 확인했다. 범위 밖은 1..=400으로 맞춘다
        let tail = tail_of(args.prop("lines").map_or(f64::NAN, JsValue::to_number)).ok_or("lines가 숫자가 아닙니다")?;
        if ctx.is_aborted() {
            return Ok(Self::closed());
        }
        let argv = compose_command_args(&target.sandbox_id, &target.compose.project_root, &target.compose.compose_path, &target.override_path, &compose_logs_args(&[service.to_owned()], false, &tail));
        let timeout = self.limits.timeout;
        let cancel = async {
            tokio::select! {
                () = tokio::time::sleep(timeout) => {}
                () = ctx.aborted() => {}
            }
        };
        let (result, overflowed) = run_command_with_limit_flagged(&target.compose.docker_bin, &argv, None, target.compose.env.as_deref(), None, cancel, self.limits.stream_limit).await;
        if ctx.is_aborted() {
            return Ok(Self::closed());
        }
        // Node는 docker의 실패를 삼키고 `(no logs)`를 돌려준다(스트림만 읽는다). 이 엔진은 "없다"와 "읽지 못했다"를 가른다
        if result.exit_code != 0 && !overflowed {
            let stderr = self.redactor.redact(&result.stderr);
            return Ok(BodyOutcome { ok: false, content: failure_text(clip_text(&format!("로그를 읽지 못했습니다 (docker 종료 코드 {})\n{}", result.exit_code, stderr.trim()), LOGS_OUTPUT_LIMIT, None)), raw_chars: None });
        }
        // 가림(줄마다) → 잇기 → 자르기
        let kept: Vec<String> = result
            .stdout
            .lines()
            .filter_map(|raw| match parse_log_line(raw).as_ref().and_then(|line| line.prop("text")) {
                Some(JsValue::Str(text)) => Some(self.redactor.redact(text)),
                _ => None,
            })
            .collect();
        let mut outcome = assemble_logs(&kept);
        if overflowed {
            outcome.ok = false;
            outcome.content.push('\n');
            outcome.content.push_str(&overflow_note(self.limits.stream_limit));
        }
        Ok(outcome)
    }

    /// `service_stats`: `sandbox.stats()`와 같은 순서(`compose ps` → `inspect` → 실행 중인 것만 `stats --no-stream`)를 `read_stats`가 한다. 읽지 못하면 "컨테이너 없음"이 아니라 오류다
    async fn service_stats(&self, ctx: &ToolCtx<'_>) -> Result<BodyOutcome, String> {
        let target = self.target.as_ref().map_err(Clone::clone)?;
        let managed = self.managed.clone().ok_or("managed 서비스 목록을 읽지 못해 사용량을 읽지 않았습니다")?;
        if ctx.is_aborted() {
            return Ok(Self::closed());
        }
        let timeout_ms = self.limits.stats_timeout.as_secs_f64() * 1000.0;
        let input = StatsInput { compose: target.compose.clone(), override_path: target.override_path.clone(), managed, edge_service: EDGE_SERVICE.to_owned(), timeout_ms };
        // 신호가 서면 읽기를 버린다(자식은 `kill_on_drop`으로 죽는다)
        let outcome = tokio::select! {
            biased;
            () = ctx.aborted() => return Ok(Self::closed()),
            outcome = read_stats(&input) => outcome,
        };
        let id = &target.sandbox_id;
        let unanswered = format!("도커가 {}초 안에 응답하지 않았습니다", js::number_to_string(timeout_ms / 1000.0));
        // `SandboxError`: 글 + (있으면) 줄바꿈 + 다듬은 원본 출력
        let sandbox_error = |message: String, detail: &str| if detail.is_empty() { message } else { format!("{message}\n{}", js_trim(detail)) };
        let text = match outcome {
            StatsOutcome::Done(json) => return assemble_stats(&json).map(|mut done| {
                done.content = self.redactor.redact(&done.content);
                done
            }),
            StatsOutcome::ListFailed { timed_out, stderr } => sandbox_error(format!("컨테이너 목록을 읽지 못했습니다 ({id})"), &if timed_out { unanswered } else { self.redactor.redact(&stderr) }),
            StatsOutcome::InspectFailed { timed_out, stderr } => sandbox_error(format!("컨테이너 상태를 읽지 못했습니다 ({id})"), &if timed_out { unanswered } else { self.redactor.redact(&stderr) }),
            StatsOutcome::TimedOut => sandbox_error(format!("컨테이너 사용량을 읽지 못했습니다 ({id})"), &unanswered),
            StatsOutcome::Parse(message) => message,
        };
        Err(failure_text(text))
    }
}

impl ToolBody for ServiceTools {
    fn run<'a>(&'a self, name: &'a str, args: &'a JsValue, ctx: &'a ToolCtx<'a>) -> BoxFut<'a, Result<BodyOutcome, String>> {
        Box::pin(async move {
            match name {
                "run_in_service" => self.run_in_service(args, ctx).await,
                "service_logs" => self.service_logs(args, ctx).await,
                "service_stats" => self.service_stats(ctx).await,
                "http_request" => self.http_request(args, ctx).await,
                _ => self.inner.run(name, args, ctx).await,
            }
        })
    }
}
