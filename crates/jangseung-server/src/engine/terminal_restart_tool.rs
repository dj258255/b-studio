//! 터미널 도구 `restart_service`의 본체(H7b-6, ADR-296, #1647). `packages/agent/src/tools.ts`의 `restart_service` 갈래와 `LocalDockerSandbox.restart`·`sync`(`packages/sandbox/src/docker/compose-provider.ts`)를 옮겼다.
//! 다른 도구는 `inner`(`ServiceTools`)가 그대로 맡는다. 어디에도 잇지 않았다(처리기가 이 본체를 쓰지만 열기는 그대로 501이다).
//!
//! 순서(Node와 같다): 작업 공간의 바뀐 파일(`Workspace::changed_files`) → **이 서비스 몫만**(`services_for_files`) → `sync_files`(호스트 해시가 컨테이너에 보일 때까지, 60초 상한) →
//! `up --build --no-deps --force-recreate <서비스>`(`sandbox_boot::restart_sandbox_service`: 켜기와 같은 줄·마스크·포트 상태) → 준비 확인(켜기와 같은 `await_ready`: 일시 오류로 죽었으면 한 번만 다시 만든다) →
//! 프로세스 기준선 기록(`Baselines::record`). 서비스 상태 알림은 켜기와 같은 거울(`apply_service_status`)로 스냅샷과 `service` 이벤트에 옮긴다.
//! 성공이면 `<서비스> is ready at <url>`, 실패면 오류 글 + `--- recent logs` + 최근 60줄(`service_logs`와 같은 코드, 30000자)이다.
//!
//! # 막는 쪽/여는 쪽
//! - 입력의 서비스 이름 허용은 `terminal_tool::judge_call`이 이미 했다(managed + compose 서비스, 글자 그대로). 이 모듈에는 **새로 여는 칸이 없다**. 본체가 더 막는 칸만 있다:
//!   (1) managed가 아닌 서비스(부가 서비스)는 거절한다(결정 ②). Node는 부가 서비스를 다시 띄운다(`restartAddon`) — 이 엔진은 띄우지 않는다. 데이터베이스와 꺼 둔 서비스의 거절 글은 Node 원문 그대로다.
//!   (2) `-`로 시작하는 서비스 이름은 compose 옵션으로 읽힐 수 있어 거절한다(`service_logs`와 같다).
//!   (3) 이 서비스 몫 거름의 입력(managed의 path·includes, 프로젝트 루트·compose 경로)이 읽히지 않으면 **거절한다**(몫이 없는 것으로 읽어 동기화를 건너뛰고 재시작하면 옛 코드가 빌드된다).
//! - 거름(`services_for_files`)은 **허용 쪽이 아니라 동기화 대상을 좁히는** 칸이다. 틀려서 넓어지면 남의 몫도 확인할 뿐이고, 좁아지면 이 서비스 몫이 빠진다 — 그래서 코어(`jangseung_guard::services`)를 그대로 부르고 이 모듈이 꼴을 맞추지 않는다.
//! - 가림은 **비어 있는 `Redactor`**다(`terminal_service_tool`과 같은 불변식: Rust 세션은 시크릿을 쥐지 않는다). 오류 글은 가림 → 조립 순서를 지킨다. 로그는 `service_logs`가 가림 → 자르기를 한 것을 그대로 쓴다.
//!
//! # 근거를 읽는 대상과 쓰는 대상
//! 동기화할 파일은 **이 호출이 읽은** `changed_files()` 하나에서 나오고, 재시작은 그 뒤에 한다. 그 사이에 CLI가 더 고친 파일은 이번 재시작이 모른다(Node도 같다: 다음 재시작이나 턴 끝 게이트가 다시 맞춘다).
//! 작업 공간의 바뀐 표는 마지막 `tracker.sync()` 시점의 것이다. 이 도구는 추적기를 먼저 돌리지 않는다(Node도 같다).
//!
//! # 끊기면 무엇이 남나(ADR-296)
//! - 세션 중지·실행 취소·턴 끝 상한(`ToolCtx::aborted`)이 서면 동기화 확인과 `docker compose` 자식을 죽이고 닫힘 글로 돌아온다. 이미 닫혔으면 아무것도 시작하지 않는다.
//! - **`up`이 override 파일에 쓴 포트·마스크는 `CreatedSandbox`가 돌려받아야 파일과 맞는다.** 정상 끝·실패·취소는 돌려받고 표시(`boot_in_flight`)를 지운다.
//!   Future가 버려지거나 패닉하면 돌려받지 못해 표시가 **참으로 남는다**: 그 `created`로는 다시 켜지도 다시 띄우지도 않는다(`boot_sandbox`와 같은 방식, 모름으로 닫는다). 만든 컨테이너는 남는다.
//! - 처리기가 도구 처리 전체를 `tokio::spawn`으로 돌리므로 호출 연결이 끊겨도 이 본체는 끝까지 돈다. 서비스 상태 알림은 세션이 멈췄거나 켜기 세대가 바뀌었으면 쓰지 않는다(`silent`).
//! - 재시작이 실패하면 프로세스 기준선은 **옛것 그대로**다(Node도 같다). 새 컨테이너의 프로세스는 옛 기준선에 없으므로 게이트는 더 많이 의심하는 쪽이다.

use std::sync::Arc;
use std::time::Duration;

use jangseung_guard::js_json::{object, JsValue};
use jangseung_guard::secrets::Redactor;
use jangseung_guard::services::{services_for_files, ManagedService};
use jangseung_io::container_verify::Cancel;
use jangseung_io::sync_relay::{sync_files, SyncInput, SyncOutcome};
use jangseung_session::terminal_text::TERMINAL_RUN_CLOSED_DENY;

use super::boot_run::{apply_service_status, LiveBoot};
use super::cleanup::iso_now;
use super::sandbox_boot::{restart_sandbox_service, BootError, BootErrorKind, BootEvent, BootOptions};
use super::sandbox_create::{error as sandbox_error, SandboxConfig};
use super::serve::{locked, Shared};
use super::terminal_core::BoxFut;
use super::terminal_tool::{BodyOutcome, ToolBody, ToolCtx};
use super::terminal_verification::VerificationError;

/// `SYNC_HELPER_IMAGE`(`packages/sandbox/src/docker/sync-relay.ts`): 반영 확인에 쓰는 작은 이미지
pub const SYNC_HELPER_IMAGE: &str = "busybox:1.37";
/// `SYNC_POLL_MS`: 반영을 다시 확인하기 전에 쉬는 시간
pub const SYNC_POLL_MS: u64 = 250;
/// `sync()`의 기본 시간 상한(`timeoutMs = 60_000`)
pub const SYNC_TIMEOUT: Duration = Duration::from_millis(60_000);
/// 실패 때 붙이는 최근 로그의 줄 수(`tailLogs(sandbox, target, 60)`)
pub const RECENT_LOG_LINES: f64 = 60.0;
/// 컨테이너 안에서 호스트 파일의 해시를 확인하는 스크립트(`SYNC_SCRIPT`, `packages/sandbox/src/docker/format.ts`). 시험이 TS 원문과 같은 글인지 견준다
pub const SYNC_SCRIPT: &str = r#"cd "${SYNC_ROOT:-/project}" || exit 2
for f in "$@"; do
  p="$f"
  listed=1
  while [ "$p" != "." ] && [ "$p" != "/" ]; do
    d=$(dirname "$p")
    b=$(basename "$p")
    case "$d" in /) t="/$b" ;; *) t="$d/$b" ;; esac
    if ! find -H "$d" -mindepth 1 -maxdepth 1 2>/dev/null | grep -Fxq -- "$t"; then listed=0; break; fi
    p="$d"
  done
  if [ "$listed" = 1 ]; then
    h=$(sha256sum "$f" 2>/dev/null | cut -d " " -f 1)
    echo "${h:-UNREADABLE} $f"
  else
    echo "MISSING $f"
  fi
done"#;

/// 데이터베이스 서비스의 거절 글(Node `restartAddonService` 원문)
fn database_text(target: &str) -> String {
    format!("'{target}' is a database service. This tool does not restart addon databases because a checkpoint save/restore could be running against it at the same time. Ask the user to restart it outside the session if it is really stuck.")
}

/// 꺼 둔 서비스의 거절 글(Node 원문)
fn off_text(target: &str) -> String {
    format!("'{target}' is turned off in this session's service selection, so it was not restarted. Ask the user to turn it on from the service menu first.")
}

/// `restart_service`를 돌리고 나머지 도구는 `inner`에 맡기는 본체
pub struct RestartTool {
    boot: Arc<LiveBoot>,
    /// 읽지 못했으면 `Err`(`restart_service`가 거절한다)
    config: Result<SandboxConfig, String>,
    options: BootOptions,
    shared: Shared,
    id: String,
    inner: Arc<dyn ToolBody>,
    /// **비어 있다**(모듈 머리말). 시험만 `with_redactor`로 바꿔 가림 순서를 본다
    redactor: Redactor,
    sync_timeout: Duration,
}

impl RestartTool {
    pub(super) fn new(boot: Arc<LiveBoot>, config: Result<SandboxConfig, String>, options: BootOptions, shared: Shared, id: &str, inner: Arc<dyn ToolBody>) -> Self {
        RestartTool { boot, config, options, shared, id: id.to_owned(), inner, redactor: Redactor::new(Vec::new()), sync_timeout: SYNC_TIMEOUT }
    }

    /// **시험 전용**: 반영 확인의 시간 상한을 줄인다
    #[doc(hidden)]
    #[must_use]
    pub fn with_sync_timeout(mut self, timeout: Duration) -> Self {
        self.sync_timeout = timeout;
        self
    }

    /// **시험 전용**: 가림 값을 넣어 오류 글의 가림을 본다. 실제 세션은 부르지 않는다
    #[doc(hidden)]
    #[must_use]
    pub fn with_redactor(mut self, redactor: Redactor) -> Self {
        self.redactor = redactor;
        self
    }
}

fn closed() -> BodyOutcome {
    BodyOutcome { ok: false, content: TERMINAL_RUN_CLOSED_DENY.to_owned(), raw_chars: None }
}

fn failed(content: String) -> BodyOutcome {
    BodyOutcome { ok: false, content, raw_chars: None }
}

/// `project.managed`에서 이 서비스 몫 거름이 읽는 것(이름·path·includes). 모양을 읽지 못하면 `Err`다(몫이 없는 것으로 읽지 않는다)
pub(super) fn managed_of(project: &JsValue) -> Result<Vec<ManagedService>, String> {
    let Some(JsValue::Arr(entries)) = project.prop("managed") else { return Err("프로젝트 값의 managed를 읽지 못했습니다".to_owned()) };
    entries
        .iter()
        .map(|entry| {
            let JsValue::Arr(pair) = entry else { return Err("managed 항목이 [이름, 서비스] 꼴이 아닙니다".to_owned()) };
            let (Some(JsValue::Str(name)), Some(spec)) = (pair.first(), pair.get(1)) else { return Err("managed 항목이 [이름, 서비스] 꼴이 아닙니다".to_owned()) };
            let Some(JsValue::Str(path)) = spec.prop("path") else { return Err(format!("서비스 {name}의 path를 읽지 못했습니다")) };
            let includes = match spec.prop("includes") {
                None | Some(JsValue::Null) => Vec::new(),
                Some(JsValue::Arr(items)) => items.iter().map(|item| item.as_str().map(str::to_owned)).collect::<Option<Vec<_>>>().ok_or_else(|| format!("서비스 {name}의 includes 항목이 글이 아닙니다"))?,
                Some(_) => return Err(format!("서비스 {name}의 includes가 배열이 아닙니다")),
            };
            Ok(ManagedService { name: name.clone(), path: path.clone(), includes })
        })
        .collect()
}

/// `project.root ?? ''`·`project.composePath ?? ''`
pub(super) fn text_or_empty<'a>(project: &'a JsValue, key: &str) -> Result<&'a str, String> {
    match project.prop(key) {
        None | Some(JsValue::Null) => Ok(""),
        Some(JsValue::Str(text)) => Ok(text),
        Some(_) => Err(format!("프로젝트 값의 {key}가 글이 아닙니다")),
    }
}

/// 켜기·재시작이 내는 알림을 세션의 스냅샷과 기록에 옮긴다. 세션이 멈췄거나 켜기 세대가 바뀌었으면 쓰지 않는다(`Run::silent`와 같다).
/// `restart_service` 도구와 되돌린 뒤 서비스 다시 띄우기(`revert_restart`)가 함께 쓴다
pub(super) fn apply_boot_event(boot: &LiveBoot, shared: &Shared, id: &str, generation: u64, event: BootEvent) {
    let silent = || boot.is_cancelled() || !boot.state().live(generation);
    match event {
        BootEvent::Status { service, phase } => {
            let mut table = locked(shared);
            if silent() {
                return;
            }
            let Some(entry) = table.entry_mut(id) else { return };
            if let Err(reason) = apply_service_status(entry, &service, phase) {
                eprintln!("[b-studio] 세션 기록에 이벤트를 쌓지 못했습니다 {id}: {reason}");
            }
        }
        BootEvent::TransientRetry { service, reason } => {
            let text = format!("[jangseung] {service} 서비스가 일시 오류로 죽어 한 번 더 띄웁니다: {reason}");
            let event = object(vec![("type", Some(JsValue::str("log"))), ("service", Some(JsValue::str(service))), ("text", Some(JsValue::Str(text))), ("at", Some(JsValue::Str(iso_now())))]);
            let mut table = locked(shared);
            if silent() {
                return;
            }
            if let Some(entry) = table.entry_mut(id) {
                if let Err(reason) = entry.emit_event(&event, iso_now()) {
                    eprintln!("[b-studio] 세션 기록에 이벤트를 쌓지 못했습니다 {id}: {reason}");
                }
            }
        }
        // 재시작은 부팅 네트워크를 읽지 않는다(Node의 `restart`도 `reportBootNetwork`를 부르지 않는다)
        BootEvent::BootNetwork { .. } => {}
    }
}

/// `sync_files`의 결과를 Node의 `SandboxError`와 같은 글로 바꾼다. 성공이면 걸린 시간(ms), 실패면 `(글, 플랫폼 쪽 문제인가)`.
/// 호스트 파일을 읽지 못한 것만 플랫폼 문제가 아니다(`sync-relay.ts`: 나머지는 `platform: true`). 모르는 결과는 통과가 아니라 실패다
pub(super) fn sync_result(outcome: SyncOutcome) -> Result<f64, (String, bool)> {
    match outcome {
        SyncOutcome::Done { elapsed_ms, .. } => Ok(elapsed_ms as f64),
        // 호스트 파일을 읽지 못하면 반영됐는지 알 수 없다
        SyncOutcome::HostRead { file, message } => Err((sandbox_error("샌드박스 파일 반영을 확인하려고 호스트 파일을 읽지 못했습니다", Some(if message.is_empty() { &file } else { &message }), false).message, false)),
        SyncOutcome::Docker { stderr } => Err((sandbox_error("샌드박스 파일 반영 확인에 실패했습니다", Some(&stderr), true).message, true)),
        SyncOutcome::Timeout(message) => Err((message, true)),
        // 취소 신호가 서지 않았는데 취소로 끝났다: 모르는 결과는 통과가 아니다
        SyncOutcome::Aborted => Err((sandbox_error("샌드박스 파일 반영 확인 결과를 알 수 없습니다", Some("aborted"), true).message, true)),
    }
}

/// 바뀐 파일 가운데 이 서비스 몫(`servicesForFiles(project, [file]).services.includes(target)`). 파일마다 따로 본다(Node와 같다)
pub fn owned_files(project: &JsValue, cwd: &str, target: &str, changed: &[String]) -> Result<Vec<String>, String> {
    let managed = managed_of(project)?;
    let (root, compose_path) = (text_or_empty(project, "root")?, text_or_empty(project, "composePath")?);
    Ok(changed
        .iter()
        .filter(|file| {
            let mapping = services_for_files(&managed, root, compose_path, cwd, std::slice::from_ref(*file));
            mapping.services.iter().any(|index| managed[*index].name == target)
        })
        .cloned()
        .collect())
}

impl RestartTool {
    /// 서비스 상태·일시 오류 알림을 세션의 스냅샷과 기록에 옮긴다(`apply_boot_event`)
    fn on_event(&self, generation: u64, event: BootEvent) {
        apply_boot_event(&self.boot, &self.shared, &self.id, generation, event);
    }

    /// 실패 글 + `--- recent logs` + 최근 60줄. 로그는 `service_logs`와 같은 코드(`inner`)로 읽는다(가림 → 자르기 순서·docker 실패 글이 같다)
    async fn with_recent_logs(&self, message: String, target: &str, ctx: &ToolCtx<'_>) -> BodyOutcome {
        let args = object(vec![("service", Some(JsValue::str(target))), ("lines", Some(JsValue::Num(RECENT_LOG_LINES)))]);
        let logs = match self.inner.run("service_logs", &args, ctx).await {
            Ok(outcome) => outcome.content,
            Err(text) => text,
        };
        // 가림 → 조립: 오류 글은 Node의 `SandboxError`가 만들 때 가린다
        failed(format!("{}\n--- recent logs\n{logs}", self.redactor.redact(&message)))
    }

    /// `sandbox.sync(owned, { signal })`: 이 서비스 몫 파일이 컨테이너에 보일 때까지 확인한다. 실패하면 Node의 `SandboxError`와 같은 글을 돌려준다. 취소되면 `Ok(false)`
    async fn sync(&self, config: &SandboxConfig, files: Vec<String>, ctx: &ToolCtx<'_>) -> Result<bool, String> {
        if files.is_empty() {
            return Ok(true);
        }
        let input = SyncInput {
            compose: self.boot.base().compose_ref(config.docker_bin()),
            files,
            timeout_ms: self.sync_timeout.as_secs_f64() * 1000.0,
            script: SYNC_SCRIPT.to_owned(),
            image: SYNC_HELPER_IMAGE.to_owned(),
            poll_ms: SYNC_POLL_MS,
        };
        let cancel = Cancel::default();
        let work = sync_files(&input, &cancel);
        tokio::pin!(work);
        let mut fired = false;
        let outcome = loop {
            tokio::select! {
                biased;
                () = ctx.aborted(), if !fired => {
                    cancel.cancel();
                    fired = true;
                }
                outcome = &mut work => break outcome,
            }
        };
        if ctx.is_aborted() {
            return Ok(false);
        }
        sync_result(outcome).map(|_| true).map_err(|(message, _)| message)
    }

    async fn restart_service(&self, args: &JsValue, ctx: &ToolCtx<'_>) -> Result<BodyOutcome, String> {
        let config = self.config.as_ref().map_err(Clone::clone)?;
        let target = args.prop("service").and_then(JsValue::as_str).ok_or("service가 글이 아닙니다")?;
        let managed = super::terminal_tools::service_names(&self.boot.project())?;
        // 여는 쪽이 아니라 막는 쪽: managed가 아니면 거절한다(결정 ②). 데이터베이스·꺼 둔 서비스는 Node 원문의 거절이다
        if !managed.iter().any(|name| name == target) {
            if database_declared(&self.boot.project(), target)? {
                return Ok(failed(database_text(target)));
            }
            if self.boot.selection().off_services.iter().any(|name| name == target) {
                return Ok(failed(off_text(target)));
            }
            return Err(format!("restart_service는 managed 서비스만 다시 띄웁니다 (부가 서비스는 다시 띄우지 않습니다): {target}"));
        }
        // `up … <서비스>`는 옵션 뒤에 서비스 이름을 받아 `-`로 시작하는 이름이 옵션으로 읽힐 수 있다
        if target.starts_with('-') {
            return Err(format!("서비스 이름이 '-'로 시작해 compose 옵션으로 읽힐 수 있어 실행하지 않았습니다: {target}"));
        }
        // 이미 닫혔으면 아무것도 시작하지 않는다
        if ctx.is_aborted() {
            return Ok(closed());
        }
        // 이 실행의 변경 전 기준(작업 공간). 도구 호출 순서(`run_terminal_tool`)가 이미 만들어 둔 것이다: 없으면 여기서 만들지 않고 거절한다
        let verification = ctx
            .run
            .ensure_verification(|| async { Err(VerificationError::failed("변경 전 기준이 없어 바뀐 파일을 알 수 없습니다")) })
            .await
            .map_err(|error| format!("변경 전 기준을 읽지 못했습니다: {}", error.message))?;
        let changed = verification.workspace.changed_files();
        let owned = owned_files(&self.boot.project(), self.process_cwd(), target, &changed)?;
        // 방금 쓴 파일을 샌드박스가 보기 전에 재시작하면 옛 코드가 빌드된다
        match self.sync(config, owned, ctx).await {
            Ok(true) => {}
            Ok(false) => return Ok(closed()),
            Err(message) => return Ok(self.with_recent_logs(message, target, ctx).await),
        }
        // 켜기와 재시작은 같은 `created`를 쓴다(마스크·포트 상태). 기다리는 동안 신호가 서면 놓는다
        let mut created = tokio::select! {
            biased;
            () = ctx.aborted() => return Ok(closed()),
            created = self.boot.created().lock() => created,
        };
        let generation = self.boot.state().generation();
        let cancel = Cancel::default();
        let sink = |event: BootEvent| self.on_event(generation, event);
        // 다시 만드는 동안 쓸 프로젝트 값(그 사이 `reload_project`가 갈아 끼워도 이 재시작은 시작할 때의 값으로 끝까지 간다)
        let project = self.boot.project();
        let result = {
            let work = restart_sandbox_service(config, &mut created, &project, target, &self.options, &cancel, &sink);
            tokio::pin!(work);
            let mut fired = false;
            loop {
                tokio::select! {
                    biased;
                    () = ctx.aborted(), if !fired => {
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
                self.boot.baselines().record(vec![(target.to_owned(), done.baseline)]);
                Ok(BodyOutcome { ok: true, content: format!("{target} is ready at {}", done.endpoint.url), raw_chars: None })
            }
            Err(error) => Ok(self.failure_of(error, target, ctx).await),
        }
    }

    fn process_cwd(&self) -> &str {
        // `config`가 `Err`이면 여기까지 오지 않는다. 읽을 수 없으면 거름이 상대 경로를 풀 수 없으므로 빈 글이 아니라 `/`로 둔다
        self.config.as_ref().map_or("/", |config| config.process_cwd())
    }

    async fn failure_of(&self, error: BootError, target: &str, ctx: &ToolCtx<'_>) -> BodyOutcome {
        // 취소: 닫힌 실행에는 닫힘 글만 돌려준다(로그를 더 읽지 않는다)
        if ctx.is_aborted() {
            return closed();
        }
        match error.kind {
            // docker를 한 번도 부르지 않았다(거름·시크릿·끊긴 표시): 읽을 로그가 없다
            BootErrorKind::Unsupported => failed(format!("[jangseung] restart_service: {}", error.message)),
            BootErrorKind::Failed | BootErrorKind::Cancelled => self.with_recent_logs(error.message, target, ctx).await,
        }
    }
}

/// `(context.project.databases ?? []).some(([name]) => name === target)`. 모양을 읽지 못하면 `Err`다(데이터베이스가 아니라고 읽지 않는다)
fn database_declared(project: &JsValue, target: &str) -> Result<bool, String> {
    match project.prop("databases") {
        None | Some(JsValue::Null) => Ok(false),
        Some(JsValue::Arr(items)) => {
            for item in items {
                let JsValue::Arr(pair) = item else { return Err("databases 항목이 [이름, 설정] 꼴이 아닙니다".to_owned()) };
                let Some(JsValue::Str(name)) = pair.first() else { return Err("databases 항목의 이름이 글이 아닙니다".to_owned()) };
                if name == target {
                    return Ok(true);
                }
            }
            Ok(false)
        }
        Some(_) => Err("databases가 배열이 아닙니다".to_owned()),
    }
}

impl ToolBody for RestartTool {
    fn run<'a>(&'a self, name: &'a str, args: &'a JsValue, ctx: &'a ToolCtx<'a>) -> BoxFut<'a, Result<BodyOutcome, String>> {
        Box::pin(async move {
            match name {
                "restart_service" => self.restart_service(args, ctx).await,
                _ => self.inner.run(name, args, ctx).await,
            }
        })
    }
}


#[cfg(test)]
mod tests {
    use super::*;
    use jangseung_guard::js_json;

    fn project(text: &str) -> JsValue {
        js_json::parse(text).unwrap()
    }

    const PROJECT: &str = r#"{"root":"/p","composePath":"/p/compose.yaml","managed":[["api",{"path":"api","includes":["shared"]}],["web",{"path":"web"}]]}"#;

    fn files(list: &[&str]) -> Vec<String> {
        list.iter().map(|file| (*file).to_owned()).collect()
    }

    #[test]
    fn 이_서비스_몫만_고른다() {
        let changed = files(&["api/a.ts", "web/b.ts", "shared/c.ts", "other/d.txt", "compose.yaml", "studio.yaml"]);
        // api: 자기 폴더, includes, 프로젝트 전체 파일(compose·studio.yaml)
        assert_eq!(owned_files(&project(PROJECT), "/w", "api", &changed).unwrap(), files(&["api/a.ts", "shared/c.ts", "compose.yaml", "studio.yaml"]));
        assert_eq!(owned_files(&project(PROJECT), "/w", "web", &changed).unwrap(), files(&["web/b.ts", "compose.yaml", "studio.yaml"]));
        // 어느 서비스에도 속하지 않는 파일은 어느 쪽에도 없다
        assert!(!owned_files(&project(PROJECT), "/w", "api", &changed).unwrap().contains(&"other/d.txt".to_owned()));
    }

    #[test]
    fn 몫을_가릴_입력을_읽지_못하면_빈_몫이_아니라_오류다() {
        let changed = files(&["api/a.ts"]);
        for text in [
            r#"{"root":"/p"}"#,
            r#"{"root":"/p","managed":[["api",{}]]}"#,
            r#"{"root":"/p","managed":[["api",{"path":"api","includes":[1]}]]}"#,
            r#"{"root":"/p","managed":[["api",{"path":"api","includes":"shared"}]]}"#,
            r#"{"root":"/p","managed":[5]}"#,
            r#"{"root":5,"managed":[["api",{"path":"api"}]]}"#,
            r#"{"composePath":[],"managed":[["api",{"path":"api"}]]}"#,
        ] {
            assert!(owned_files(&project(text), "/w", "api", &changed).is_err(), "{text}");
        }
        // root·composePath가 없으면 빈 글(Node의 `?? ''`)
        assert_eq!(owned_files(&project(r#"{"managed":[["api",{"path":"api"}]]}"#), "/w", "api", &changed).unwrap(), changed);
    }

    #[test]
    fn 데이터베이스_선언은_이름이_같을_때만_참이고_모양을_모르면_오류다() {
        assert!(!database_declared(&project("{}"), "db").unwrap());
        assert!(!database_declared(&project(r#"{"databases":null}"#), "db").unwrap());
        assert!(!database_declared(&project(r#"{"databases":[]}"#), "db").unwrap());
        assert!(database_declared(&project(r#"{"databases":[["db",{}],["cache",{}]]}"#), "cache").unwrap());
        assert!(!database_declared(&project(r#"{"databases":[["db",{}]]}"#), "d").unwrap());
        for text in [r#"{"databases":{}}"#, r#"{"databases":[null]}"#, r#"{"databases":[[5,{}]]}"#] {
            assert!(database_declared(&project(text), "db").is_err(), "{text}");
        }
    }

    /// TS의 `SYNC_SCRIPT`(`packages/sandbox/src/docker/format.ts`)와 같은 글이다. 어느 한쪽만 고치면 확인 스크립트가 어긋난다
    #[test]
    fn 반영_확인_스크립트는_ts_원문과_같다() {
        let source = include_str!("../../../../packages/sandbox/src/docker/format.ts");
        let start = source.find("export const SYNC_SCRIPT = [").expect("TS 원문") + "export const SYNC_SCRIPT = [".len();
        let body = &source[start..start + source[start..].find("].join('\\n');").expect("끝")];
        let lines: Vec<String> = body
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .map(|line| {
                let quote = line.chars().next().unwrap();
                assert!(quote == '\'', "{line}");
                line.trim_end_matches(',').trim_start_matches('\'').trim_end_matches('\'').to_owned()
            })
            .collect();
        assert_eq!(SYNC_SCRIPT, lines.join("\n"));
    }

    #[test]
    fn 거절_글은_node_원문이다() {
        assert!(database_text("db").starts_with("'db' is a database service. This tool does not restart addon databases"));
        assert!(off_text("cache").ends_with("Ask the user to turn it on from the service menu first."));
    }
}
