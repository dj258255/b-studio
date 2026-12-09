//! 터미널 도구 호출의 판정 순서와 공통 처리(H7b-2, ADR-292, #1636). `apps/studio/lib/server/sessions.ts`의 `runTerminalTool`(세션 얻기 → 목록 확인 → 한도 이른 판정 → 실행 얻기 → 앞 판정 → 기준 만들기 → 줄 세우기 → 최종 판정 → 이벤트·실행)과
//! `packages/agent/src/tools.ts`의 `executeTool`(정책 판정·입력 검사·서비스 이름 허용·결과 반복 대체)을 옮겼다. **도구 본체는 하나도 옮기지 않았다**: 통과한 호출도 `ToolBody`가 "아직 이 엔진에서 돌지 않습니다"로 거절한다(`NotRunningYet`).
//! 본체를 옮기는 조각(H7b-3~6)이 `ToolBody`만 바꾼다. 판정은 `terminal_pretool.rs`의 함수(`read_facts`·`denial`·`final_decision`·`run_for_work`)를 **그대로 불러** 쓰기 직전 처리기와 같은 사실·같은 글을 쓴다(복사하지 않았다).
//! **어디에도 잇지 않았다**: 처리기(`TerminalHooks::run_tool`)는 만들었지만 열기는 그대로 501이다. 시험만 이 처리기를 부른다.
//!
//! # 막는 쪽/여는 쪽
//! 이 모듈의 판정은 모두 **막는 쪽**이다(목록·시크릿·CLI 종류·한도·바쁨·닫힘·정책·입력·서비스 이름). 여는 칸은 둘뿐이다.
//! (1) 정책 판정(`check_tool_policy`)의 허용과 서비스 이름 허용(`service_allowed`·`service_or_addon_allowed`: 글자 그대로 같을 때만) — 둘 다 이미 있는 코어를 부르고 이 모듈이 "꼴 맞추기"를 더하지 않는다.
//! (2) 모든 칸을 지난 뒤 **줄 안에서 다시 읽은 최종 판정**의 허용. 모르는 입력은 허용이 아니라 거절이다(`Err`는 관문이 거절 글로 바꾼다).
//!
//! # 최종 판정과 실행 사이에는 기다림이 없다
//! `serial`(`ActiveRun.serial`)을 얻은 뒤 `final_decision`으로 **그 순간의 사실**을 다시 읽고, 거기서 `tool_call` 이벤트를 내고 정책·입력 판정을 한 뒤 본체의 첫 폴링까지 `await`가 없다.
//! 앞 호출이 줄을 쥔 동안 실행이 닫히면(앞선 턴 끝이 통과·실패로 닫았다, 취소, 세션 중지) 뒤 호출은 최종 판정에서 거절된다. 한계: 이 읽기와 본체가 실제로 일하는 때 사이는 닫을 수 없다(Node도 같다).
//!
//! # 줄(`serial`)
//! 기다리는 동안 세션 중지·실행 취소가 서면 줄에서 빠지고 닫힘 글로 거절한다(tokio 잠금은 기다리다 버려지면 줄에서 빠진다). 앞 호출이 실패(오류·패닉·버려짐)해도 잠금은 풀려 다음 호출이 돈다(잠금이 독이 되지 않는다).
//! 줄은 호출마다 새로 얻고 쥔 채로 본체를 기다린다: 앞 호출이 끝나기 전에는 뒤 호출의 최종 판정이 읽히지 않는다.
//!
//! # Node와 다르게 한 점
//! 1. **`claude` 말고는 거절한다**(쓰기 직전 처리기와 같은 제한). Node에는 CLI 종류로 거절하는 칸이 없다. 컨테이너 방식도 거절한다(쓰기 직전 판정을 옮기지 않은 방식에서 도구만 열지 않는다).
//! 2. **목록에 없는 이름 다음에 시크릿 세션을 거절한다**(Node에는 시크릿 칸이 없다, 결정 ⑥). 게시판 갈래는 옮기지 않았다(결정 ⑦): 그 이름은 목록에 없어 거절된다.
//! 3. **정책 선언의 모양을 읽지 못하면 거절한다**(Node는 네이티브 판정이 던져 실패 결과가 된다. 이벤트 없이 거절하는 점이 같다).
//! 4. 변경 전 기준이 시간 상한(`deadline`)으로 끝났으면 닫힘 글이다(Node는 "샌드박스를 쓸 수 없습니다: …"). 둘 다 거절이다.
//! 5. 질문 모드 읽기 전용 확인은 옮기지 않았다(터미널에서는 꺼져 있다). `invalidateReadCache`도 쓰기 도구(`write_file` 등)가 목록에 없어 옮기지 않았다.
//! 6. 도구 맥락의 `self_check`·결과 가림·`ensureSandbox`·`describeSandboxFailure`(is not running 자동 복구, 결정 ⑤)는 쓰는 곳이 없어 두지 않았다. 부가 서비스 이름은 TS처럼 입력 검사를 통과하고 본체(H7b-6)가 거절한다.
//!
//! # Future가 버려지거나 패닉하면
//! 처리기가 이 함수 전체를 `tokio::spawn`으로 돌린다(쓰기 직전과 같은 이유): 호출 연결이 끊겨도 줄·기록·`tool_result`가 끝까지 돈다. 본체의 패닉은 `CatchPanic`이 잡아 실패 결과로 바꿔 `tool_result`를 반드시 낸다(`tool_call`만 남지 않는다).
//! 줄을 쥔 채 패닉하면 잠금 보호자가 풀려 다음 호출이 돈다. 결과 캐시는 짧게 쥐고 놓는 잠금이라 쥔 채 기다리지 않는다.

use std::sync::Arc;

use jangseung_guard::js;
use jangseung_guard::js_json::{self, object, JsValue};
use jangseung_guard::path_policy::{check_tool_policy, Policy};
use jangseung_guard::tool_input::{http_path_ok, input_error, service_allowed, service_or_addon_allowed};
use jangseung_guard::workflow::protected_paths_for;
use jangseung_session::terminal::prompt::{decide_pre_tool, Limit, PreToolDecision, PreToolFacts, RunAccess};
use jangseung_session::terminal_text::TERMINAL_RUN_CLOSED_DENY;

use super::create_run::CatchPanic;
use super::terminal_core::BoxFut;
use super::terminal_gateway::ToolOutcome;
use super::terminal_pretool::{deny_text, denial, final_decision, read_facts, run_for_work, Access, PreToolEffects, PreToolHost};
use super::terminal_prompt::{budget_message, UsageSource};
use super::terminal_run::{note_terminal_activity, ActiveRun, RunHost};
use super::terminal_tools::{self, gate_refusal, NOT_RUNNING_YET};
use super::terminal_verification::VerificationError;

/// `DEFAULT_DENIED_COMMANDS`(`packages/agent/src/policy.ts`). 두 곳에서 따로 정하지 않도록 벡터가 TS의 판정과 견준다
pub const DEFAULT_DENIED_COMMANDS: [&str; 13] =
    ["git push", "git reset --hard", "git clean", "kubectl", "helm", "terraform apply", "terraform destroy", "docker", "podman", "psql", "mysql", "redis-cli", "mongosh"];

/// 도구 본체의 결과. `raw_chars`는 본체가 잘랐을 때만 둔다(`outcome.rawChars`)
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BodyOutcome {
    pub ok: bool,
    pub content: String,
    pub raw_chars: Option<usize>,
}

/// 본체가 일하는 동안 보는 신호(Node `ToolContext.signal` = 세션 중지·실행 취소·턴 끝 시간 상한을 합친 것, H7b-3). 하나라도 서면 본체는 하던 일(자식 프로세스)을 멈춘다
pub struct ToolCtx<'a> {
    pub host: &'a dyn PreToolHost,
    pub run: &'a ActiveRun,
}

impl ToolCtx<'_> {
    /// 이미 신호가 섰는가
    pub fn is_aborted(&self) -> bool {
        self.host.session_stopped() || self.run.cancel.is_cancelled() || self.run.deadline.is_cancelled()
    }

    /// 신호가 서면 끝나는 Future(이미 서 있으면 곧바로 끝난다)
    pub async fn aborted(&self) {
        tokio::select! {
            biased;
            () = self.host.stopped() => {}
            () = self.run.cancel.cancelled() => {}
            () = self.run.deadline.cancelled() => {}
        }
    }
}

/// 도구 본체(`runTool`). 정책·입력 검사를 **통과한** 호출만 받는다. `Err`는 던진 오류다(결과 반복 대체를 거치지 않고 실패 결과가 된다)
pub trait ToolBody: Send + Sync {
    fn run<'a>(&'a self, name: &'a str, args: &'a JsValue, ctx: &'a ToolCtx<'a>) -> BoxFut<'a, Result<BodyOutcome, String>>;
}

/// 아직 옮기지 않은 도구의 본체: 거절한다(H7b-3은 `run_in_service`를 `terminal_service_tool::ServiceTools`로 옮겼고, 나머지 도구를 H7b-4~6이 옮긴다)
pub struct NotRunningYet;

impl ToolBody for NotRunningYet {
    fn run<'a>(&'a self, name: &'a str, _args: &'a JsValue, _ctx: &'a ToolCtx<'a>) -> BoxFut<'a, Result<BodyOutcome, String>> {
        Box::pin(async move { Ok(BodyOutcome { ok: false, content: format!("[jangseung] {name}: {NOT_RUNNING_YET}"), raw_chars: None }) })
    }
}

// ───────────────────────── 정책·입력 판정(`executeTool`) ─────────────────────────

/// 호출 하나의 판정 결과
#[derive(Debug, Clone, PartialEq)]
pub enum Verdict {
    /// 정책 거절·입력 오류·읽지 못한 선언: 던진 것과 같다. 결과 반복 대체를 거치지 않는다(번호가 오르지 않는다)
    Reject(String),
    /// 실패 값으로 돌려준 것(`http_request`의 경로 오류, 모르는 도구). 결과 반복 대체를 거친다
    Fail(String),
    /// 통과. 본체에 넘기는 입력(`asRecord`의 복사본)
    Run(JsValue),
}

/// `judge_call`의 결과: 낼 `policy` 이벤트(종류는 `type`·`tool`·`decision`·`reason`)와 판정
#[derive(Debug, Clone, PartialEq)]
pub struct Judged {
    pub events: Vec<JsValue>,
    pub verdict: Verdict,
}

fn string_list(value: Option<&JsValue>, what: &str) -> Result<Option<Vec<String>>, String> {
    match value {
        None | Some(JsValue::Null) => Ok(None),
        Some(JsValue::Arr(items)) => items
            .iter()
            .map(|item| item.as_str().map(str::to_owned).ok_or_else(|| format!("{what}의 항목이 글이 아닙니다")))
            .collect::<Result<Vec<_>, _>>()
            .map(Some),
        Some(_) => Err(format!("{what}이 배열이 아닙니다")),
    }
}

/// `executionPolicyFor(project)`(= `scopedExecutionPolicy(project, undefined)`): `spec.workflow`의 선언을 정책으로 바꾼다. 선언이 없으면 정책이 없다.
/// 모양을 모르면 `Err`다(정책을 없는 것으로 읽지 않는다). 보호 경로는 보호 경로와 평가 자산의 합이고 비어 있으면 없다
fn policy_of(project: &JsValue) -> Result<Option<Policy>, String> {
    let Some(spec @ JsValue::Obj(_)) = project.prop("spec") else { return Err("studio.yaml 값의 모양을 알 수 없습니다".to_owned()) };
    let workflow = match spec.prop("workflow") {
        None | Some(JsValue::Null) => return Ok(None),
        Some(workflow @ JsValue::Obj(_)) => workflow,
        Some(_) => return Err("workflow 선언의 모양을 알 수 없습니다".to_owned()),
    };
    let protected = string_list(workflow.prop("protectedPaths"), "protectedPaths")?.unwrap_or_default();
    let assets = string_list(workflow.prop("evaluationAssets"), "evaluationAssets")?.unwrap_or_default();
    let protected_paths = protected_paths_for(&protected, &assets);
    Ok(Some(Policy {
        allowed_tools: string_list(workflow.prop("allowedTools"), "allowedTools")?,
        denied_commands: string_list(workflow.prop("deniedCommands"), "deniedCommands")?,
        require_approval_for: string_list(workflow.prop("requireApprovalFor"), "requireApprovalFor")?,
        protected_paths: (!protected_paths.is_empty()).then_some(protected_paths),
        writable_paths: None,
    }))
}

/// `commandInput`: 입력의 `command`가 글만 든 배열이면 그 글들, 아니면 빈 목록
fn command_of(input: &JsValue) -> Vec<String> {
    let Some(JsValue::Arr(items)) = (match input {
        JsValue::Obj(_) => input.prop("command"),
        _ => None,
    }) else {
        return Vec::new();
    };
    items.iter().map(|item| item.as_str().map(str::to_owned)).collect::<Option<Vec<_>>>().unwrap_or_default()
}

/// `fileInput`: 파일 규칙에 들어가는 경로. **파일을 바꾸는 도구(`write_file`·`edit_file`·`delete_file`)의 `path`만** 쓴다.
/// `http_request`의 `path`는 요청 주소이지 파일이 아니므로 파일 규칙에 넣지 않는다(정책 판정도 `path_write`일 때만 읽지만 값을 넘기지 않아 닫는다)
fn file_of(name: &str, input: &JsValue) -> String {
    if !matches!(name, "write_file" | "edit_file" | "delete_file") {
        return String::new();
    }
    match input {
        JsValue::Obj(_) => input.prop("path").and_then(JsValue::as_str).unwrap_or("").to_owned(),
        _ => String::new(),
    }
}

fn policy_event(tool: &str, allow: bool, reason: Option<&str>) -> JsValue {
    object(vec![
        ("type", Some(JsValue::str("policy"))),
        ("tool", Some(JsValue::str(tool))),
        ("decision", Some(JsValue::str(if allow { "allow" } else { "deny" }))),
        ("reason", reason.map(JsValue::str)),
    ])
}

/// `check(kind, args, key)`: 값이 맞는 꼴이 아니면 던질 글
fn field(kind: &str, args: &JsValue, key: &str) -> Result<(), Verdict> {
    let value = args.prop(key).map(js_json::to_native);
    input_error(kind, key, value.as_deref()).map_or(Ok(()), |message| Err(Verdict::Reject(message)))
}

fn text_field<'a>(args: &'a JsValue, key: &str) -> Result<&'a str, Verdict> {
    field("string", args, key)?;
    Ok(args.prop(key).and_then(JsValue::as_str).unwrap_or(""))
}

/// `serviceName`·`serviceOrAddonName`: 여는 쪽(허용 목록). 글자 그대로 같을 때만 허용한다
fn service_of<'a>(args: &'a JsValue, managed: &[String], compose: Option<&[String]>, addons: bool) -> Result<&'a str, Verdict> {
    let name = text_field(args, "service")?;
    let allowed = if addons { service_or_addon_allowed(name, compose, managed) } else { service_allowed(name, managed) };
    if allowed {
        Ok(name)
    } else {
        Err(Verdict::Reject(format!("Unknown service: {name}")))
    }
}

/// `runTool`의 도구별 입력 검사(본체가 일하기 전에 던지거나 실패를 돌려주는 자리). 모두 막는 쪽이다
fn precheck(name: &str, args: &JsValue, managed: &[String], compose: Option<&[String]>) -> Result<(), Verdict> {
    match name {
        "run_in_service" => {
            service_of(args, managed, compose, false)?;
            field("stringArray", args, "command")
        }
        "restart_service" => service_of(args, managed, compose, true).map(|_| ()),
        "service_logs" => {
            service_of(args, managed, compose, true)?;
            field("integer", args, "lines")
        }
        "service_stats" => Ok(()),
        "http_request" => {
            service_of(args, managed, compose, false)?;
            text_field(args, "method")?;
            let path = text_field(args, "path")?;
            if !http_path_ok(path) {
                return Err(Verdict::Fail("path must start with \"/\"".to_owned()));
            }
            text_field(args, "body").map(|_| ())
        }
        other => Err(Verdict::Fail(format!("Unknown tool: {other}"))),
    }
}

fn compose_of(project: &JsValue) -> Result<Option<Vec<String>>, String> {
    string_list(project.prop("composeServices"), "composeServices")
}

/// `executeTool(name, input, context)`에서 본체를 부르기 전까지: 정책 판정(`policy` 이벤트를 만든다) → `asRecord` → 도구별 입력 검사.
/// 정책이 거절하면 이벤트를 만들고 거절 글은 `blocked by execution policy: <이유>`다(승인이 필요한 거절도 그대로 거절이다: 승인을 받는 길이 터미널에는 없다).
/// 선언을 읽지 못하면 이벤트 없이 거절한다
pub fn judge_call(project: &JsValue, name: &str, input: &JsValue) -> Judged {
    let reject = |message: String| Judged { events: Vec::new(), verdict: Verdict::Reject(message) };
    let policy = match policy_of(project) {
        Ok(policy) => policy,
        Err(reason) => return reject(format!("[jangseung] {name}: 정책 선언을 읽지 못해 도구를 실행하지 않았습니다: {reason}")),
    };
    let file = file_of(name, input);
    let denied: Vec<String> = DEFAULT_DENIED_COMMANDS.iter().map(|rule| (*rule).to_owned()).collect();
    let decision = check_tool_policy(name, &file, &file, &command_of(input), policy.as_ref(), None, &denied, false);
    let events = vec![policy_event(name, decision.allow, decision.reason.as_deref())];
    if !decision.allow {
        let reason = decision.reason.unwrap_or_default();
        return Judged { events, verdict: Verdict::Reject(format!("blocked by execution policy: {reason}")) };
    }
    let verdict = (|| {
        if !matches!(input, JsValue::Obj(_)) {
            return Verdict::Reject("Tool input must be an object".to_owned());
        }
        let managed = match terminal_tools::service_names(project) {
            Ok(managed) => managed,
            Err(reason) => return Verdict::Reject(format!("[jangseung] {name}: {reason}")),
        };
        let compose = match compose_of(project) {
            Ok(compose) => compose,
            Err(reason) => return Verdict::Reject(format!("[jangseung] {name}: {reason}")),
        };
        match precheck(name, input, &managed, compose.as_deref()) {
            Ok(()) => Verdict::Run(input.clone()),
            Err(verdict) => verdict,
        }
    })();
    Judged { events, verdict }
}

// ───────────────────────── 호출 순서(`runTerminalTool`) ─────────────────────────

/// 호출 하나가 쓰는 것
pub struct ToolDeps {
    pub host: Arc<dyn PreToolHost>,
    pub effects: Arc<dyn PreToolEffects>,
    pub usage: Arc<dyn UsageSource>,
    pub body: Arc<dyn ToolBody>,
    pub project: JsValue,
}

fn refuse(text: impl Into<String>) -> Result<ToolOutcome, String> {
    Ok(ToolOutcome { ok: false, content: text.into() })
}

fn emit_agent(host: &dyn RunHost, run: &ActiveRun, event: JsValue) {
    host.emit(&object(vec![("type", Some(JsValue::str("agent"))), ("runId", Some(JsValue::str(run.id.clone()))), ("event", Some(event))]));
}

fn event_of(kind: &str, pairs: Vec<(&str, Option<JsValue>)>) -> JsValue {
    let mut all = vec![("type", Some(JsValue::str(kind)))];
    all.extend(pairs);
    object(all)
}

/// 도구 호출 하나(`runTerminalTool`의 세션을 얻은 뒤). 세션을 읽지 못한 호출은 부르는 쪽(`TerminalHooks::run_tool`)이 Node처럼 그 글로 거절한다.
/// 읽지 못한 사실(한도 설정·사용량 읽기 실패 등)은 `Err`다(관문이 거절 글로 바꾼다)
pub async fn run_terminal_tool(deps: ToolDeps, name: String, args: String) -> Result<ToolOutcome, String> {
    let ToolDeps { host, effects, usage, body, project } = deps;
    let (host, effects, usage): (&dyn PreToolHost, &dyn PreToolEffects, &dyn UsageSource) = (&*host, &*effects, &*usage);
    let run_host: &dyn RunHost = host;
    // 3) 목록 확인(게시판 갈래는 옮기지 않았다: 그 이름은 목록에 없다). 시크릿 세션과 다른 CLI도 거절한다
    if let Some(text) = gate_refusal(&project, &name) {
        return refuse(text);
    }
    let kind = host.cli_kind();
    if kind != "claude" {
        return refuse(format!("[jangseung] {name}: {kind} CLI의 도구는 이 엔진이 옮기지 않았습니다"));
    }
    let input = js_json::parse(&args).map_err(|reason| format!("도구 입력을 읽지 못했습니다: {reason}"))?;
    // 4) 토큰 한도를 이미 넘었으면 새 실행을 열지 않고 막는다. 실행을 열기 전이라 한도 말고는 모르는 사실이 없다(나머지는 허용 쪽 값)
    let budget = budget_message(host, usage)?;
    let early = PreToolFacts { read_tool: false, budget: budget.is_some(), access: RunAccess::Got, read_only: false, limit: Limit::None, out_of_scope: false, closed: false };
    if let PreToolDecision::Deny(deny) = decide_pre_tool(&early) {
        let texts: Vec<(&'static str, String)> = budget.iter().map(|text| ("budget", format!("[jangseung] {text}"))).collect();
        return refuse(deny_text(deny, &texts)?);
    }
    // 5) 실행 얻기. 실행이 있으면 활동을 갱신하고 쓰기 훅을 센다(ADR-213, U2)
    let access = run_for_work(host, effects).await?;
    if let Access::Got(run) = &access {
        note_terminal_activity(run_host, run);
        let mut state = run.terminal();
        state.write_hooks = state.write_hooks.saturating_add(1);
    }
    // 6) 앞의 판정(샌드박스를 켤지 말지). 이 판정의 허용은 최종이 아니다. 바쁘면 바쁨 글이다
    let before = read_facts(host, usage, &access, false)?;
    if let Some(text) = denial(&before)? {
        return refuse(text);
    }
    let run = match access {
        Access::Got(run) => run,
        Access::Busy(text) => return refuse(text),
    };
    // 7) 변경 전 기준. 세션 중지·실행 취소가 서면 기다리던 일을 놓는다(일 자체는 실행의 자리에서 계속되거나 멈춘다)
    let aborted = || host.session_stopped() || run.cancel.is_cancelled();
    let built = tokio::select! {
        biased;
        () = host.stopped() => Err(VerificationError::failed(TERMINAL_RUN_CLOSED_DENY)),
        () = run.cancel.cancelled() => Err(VerificationError::failed(TERMINAL_RUN_CLOSED_DENY)),
        built = effects.verification(&run) => built,
    };
    let _verification = match built {
        Ok(verification) => verification,
        Err(error) => {
            if aborted() || error.aborted {
                return refuse(TERMINAL_RUN_CLOSED_DENY);
            }
            return refuse(format!("[jangseung] 샌드박스를 쓸 수 없습니다: {}", error.message));
        }
    };
    // 8) 줄을 선다. 기다리는 동안 신호가 서면 줄에서 빠진다
    let queued = tokio::select! {
        biased;
        () = host.stopped() => None,
        () = run.cancel.cancelled() => None,
        queued = run.serial.lock() => Some(queued),
    };
    let Some(_serial) = queued else { return refuse(TERMINAL_RUN_CLOSED_DENY) };
    // 줄을 기다린 뒤의 판정이 최종이다: 그 순간의 사실로 다시 읽는다. 이 판정과 본체의 첫 폴링 사이에는 `await`가 없다
    if let Some(text) = final_decision(host, usage, &run, false)? {
        return refuse(text);
    }
    emit_agent(run_host, &run, event_of("tool_call", vec![("name", Some(JsValue::str(name.clone()))), ("input", Some(input.clone()))]));
    let judged = judge_call(&project, &name, &input);
    for event in &judged.events {
        emit_agent(run_host, &run, event.clone());
    }
    // 본체가 보는 신호: 세션 중지·실행 취소·턴 끝 시간 상한
    let ctx = ToolCtx { host, run: &run };
    // (ok, 본문, 잘리기 전 길이, 결과 반복 대체를 거치는가)
    let (ok, content, raw_chars, dedupe) = match &judged.verdict {
        Verdict::Reject(message) => (false, message.clone(), None, false),
        Verdict::Fail(message) => (false, message.clone(), None, true),
        Verdict::Run(args) => match CatchPanic::new(body.run(&name, args, &ctx)).await {
            Ok(Ok(outcome)) => (outcome.ok, outcome.content, outcome.raw_chars, true),
            Ok(Err(message)) => (false, message, None, false),
            Err(()) => (false, format!("[jangseung] {name}: 도구 실행이 비정상으로 끝났습니다"), None, false),
        },
    };
    let content = if dedupe { run.tool_results().dedupe(&name, &input, &content) } else { content };
    let chars = js::utf16_len(&content);
    let result = event_of(
        "tool_result",
        vec![
            ("name", Some(JsValue::str(name.clone()))),
            ("ok", Some(JsValue::Bool(ok))),
            ("content", Some(JsValue::str(content.clone()))),
            ("chars", Some(JsValue::Num(chars as f64))),
            ("rawChars", Some(JsValue::Num(raw_chars.unwrap_or(chars) as f64))),
        ],
    );
    emit_agent(run_host, &run, result);
    Ok(ToolOutcome { ok, content })
}
