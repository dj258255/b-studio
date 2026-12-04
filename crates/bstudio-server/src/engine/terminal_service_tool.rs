//! 터미널 도구 `run_in_service`의 본체(H7b-3, ADR-293, #1638). `packages/agent/src/tools.ts`의 `run_in_service` 갈래(`sandbox.exec` → 출력 조립 → `clipCommandOutput`)와
//! `LocalDockerProvider.exec`(`docker compose … exec -T <서비스> <argv…>`)를 옮겼다. 다른 도구는 `inner`(`NotRunningYet`)가 계속 거절한다. 어디에도 잇지 않았다(처리기가 이 본체를 쓰지만 열기는 그대로 501이다).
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

use bstudio_guard::compose_args::{compose_command_args, compose_exec_args};
use bstudio_guard::js;
use bstudio_guard::js_json::JsValue;
use bstudio_guard::secrets::Redactor;
use bstudio_guard::tool_output::clip_command_output;
use bstudio_io::process::run_command_with_limit_flagged;
use bstudio_io::up_loop::ComposeRef;
use bstudio_session::terminal_text::TERMINAL_RUN_CLOSED_DENY;

use super::terminal_core::BoxFut;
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

/// 에이전트의 자가 확인 범위(`B_STUDIO_SELF_CHECK`)
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SelfCheck {
    Lean,
    Full,
}

/// `selfCheckMode(env)`: 비어 있거나 `lean`이면 lean, `full`이면 full, 그 밖은 오류(Node는 500을 던진다)
pub fn self_check_of(env: &Env) -> Result<SelfCheck, String> {
    let raw = env.get("B_STUDIO_SELF_CHECK").map(js_trim).unwrap_or("");
    match raw {
        "" | "lean" => Ok(SelfCheck::Lean),
        "full" => Ok(SelfCheck::Full),
        other => Err(format!("B_STUDIO_SELF_CHECK는 full 또는 lean이어야 합니다 (지금 값: {other})")),
    }
}

/// 시간·상한(시험이 줄여서 넣는다)
#[derive(Debug, Clone, Copy)]
pub struct ExecLimits {
    pub timeout: Duration,
    pub stream_limit: usize,
}

impl Default for ExecLimits {
    fn default() -> Self {
        ExecLimits { timeout: COMMAND_TIMEOUT, stream_limit: STREAM_LIMIT }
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
    target: Result<ExecTarget, String>,
    self_check: Result<SelfCheck, String>,
    limits: ExecLimits,
    inner: Arc<dyn ToolBody>,
    /// **비어 있다**(모듈 머리말). 시험만 `with_redactor`로 바꿔 가림 → 자르기 순서를 본다
    redactor: Redactor,
}

impl ServiceTools {
    pub fn new(target: Result<ExecTarget, String>, self_check: Result<SelfCheck, String>, limits: ExecLimits, inner: Arc<dyn ToolBody>) -> Self {
        ServiceTools { target, self_check, limits, inner, redactor: Redactor::new(Vec::new()) }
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

/// 컨테이너가 꺼져 있을 때 결과 끝에 붙이는 안내(Node `describeSandboxFailure`의 안내에서 **자동 복구를 뺀** 글, 결정 ⑤).
/// 이 엔진은 컨테이너를 다시 올리지 않으므로 "다시 올렸다"는 말도 "올리지 못했다"는 말도 쓰지 않는다
pub const INFRA_NOTE: &str = "[b-studio] 샌드박스 인프라 문제라 코드로 고칠 수 없습니다 — 컨테이너가 꺼져 있고 이 엔진은 컨테이너를 다시 올리지 않습니다. 재시작·로그 확인을 반복하지 말고 이 사실을 요약에 남기세요.";

/// docker compose가 꺼진 서비스에 exec할 때 stderr에 내는 글
fn not_running_text(service: &str) -> String {
    format!("service \"{service}\" is not running")
}

/// 상한을 넘겨 자식을 죽였을 때 stderr 끝에 붙이는 글(Node에는 없다: Node는 256MiB에서 같은 일이 난다)
fn overflow_note(limit: usize) -> String {
    format!("[b-studio] 출력이 스트림당 {limit}바이트 상한에 닿아 명령을 종료했습니다. 출력은 잘려 있습니다")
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

impl ToolBody for ServiceTools {
    fn run<'a>(&'a self, name: &'a str, args: &'a JsValue, ctx: &'a ToolCtx<'a>) -> BoxFut<'a, Result<BodyOutcome, String>> {
        Box::pin(async move {
            if name == "run_in_service" {
                self.run_in_service(args, ctx).await
            } else {
                self.inner.run(name, args, ctx).await
            }
        })
    }
}
