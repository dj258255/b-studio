//! 되돌린 뒤 서비스를 다시 띄우고 `reverted` 이벤트를 내는 모듈(H6a-3, ADR-299, #1660). `apps/studio/lib/server/sessions.ts`의 `revertRunDetailed` 끝(15·16단계)과 `packages/agent/src/verify.ts`의 `restartServicesFor`(훅 연산)를 옮겼다.
//! **어디에도 잇지 않았다**: 되돌리기 순서(H6a-2)와 닫기 조립(H6a-4)이 이 모듈을 부른다. 지금은 시험이 직접 부른다.
//!
//! 조율(재시도·지운 파일 언급·unverified·꺼 둔 서비스)은 이미 Rust에 있는 `jangseung_io::verify_io::run("restartServicesFor", …)`가 한다. 이 모듈은 그 조율이 부르는 훅 연산을 엔진의 값으로 구현한다.
//! 동기화(`sync_files`)·재시작(`restart_sandbox_service`)·프로세스 기준선·서비스 상태 거울은 `restart_service` 도구(H7b-6)와 같은 부품이다(새로 쓰지 않았다).
//!
//! # 훅 연산과 Node 대응
//! - `loadProject`: `load_project(root)`를 **지역 값**(`declared`)에 읽는다. 세션의 `project`는 바꾸지 않는다(Node의 `loadProject` 훅도 지역 `declared`만 바꾼다. 세션의 갈아 끼우기는 되돌리기 쪽 `reload_project`의 몫이다).
//! - `servicesForFiles`: 지역 `declared`의 managed로 `services_for_files`(코어). managed 모양을 읽지 못하면 빈 몫이 아니라 **오류**다(트러블슈팅 560, H7b-6과 같다).
//! - `syncSystemPackages`: **이 엔진은 Dockerfile을 쓰지 않는다.** `screen_project`는 `systemPackages` 선언을 거르지 않는다(확인함: 거름 목록에 없다). 그래서 다시 띄울 서비스마다 생성 Dockerfile(`Dockerfile.b-studio`)을 읽어
//!   `apply_system_packages`(코어)가 낸 결과가 지금 파일과 **같을 때만** 통과한다. 다르면(선언이 있는데 Dockerfile에 아직 없음, 선언을 지웠는데 옛 설치 블록이 남음, 베이스 이미지를 몰라 적용 불가) 오류로 닫는다.
//!   파일이 없으면(`NotFound`) 건너뛴다(Node와 같다: b-studio가 만든 Dockerfile이 아니면 건드리지 않는다). 다른 읽기 오류는 건너뛰지 않고 오류다(Node는 모든 읽기 오류를 "없음"으로 읽는다 — 이 엔진이 더 엄격하다).
//! - `sync`: `sync_files`(H7b-6과 같은 입력). 실패는 Node의 `SandboxError`와 같은 글(`sync_result`)로 `{ok:false, error:{message, platform}}`다.
//! - `restart`: `restart_sandbox_service`(켜기와 같은 줄·마스크·포트 상태) + 준비 확인 + 기준선 기록. 서비스 상태는 `apply_boot_event`로 스냅샷과 `service` 이벤트에 옮긴다. 세션 종료 신호가 서 있으면 `aborted: true`로 알린다.
//!   Node는 서비스를 병렬로 다시 띄우지만 이 엔진은 `created`(포트·마스크 상태)의 잠금 때문에 **차례로** 띄운다. 결과(점검 목록의 순서)는 같다.
//! - `stats`·`logs`: `read_stats`·`docker compose logs --tail 60`(`service_logs`와 같은 줄 해석). 가림은 **비어 있는 `Redactor`**다(Rust 세션은 시크릿을 쥐지 않는다, 켜기 거름이 시크릿 선언을 거절한다).
//! - `egressDenials`: **빈 목록**이다. 엔진에 edge 로그의 막힌 접속 해석기(`parseEgressDenial`)가 없다. 실패한 재시작의 `blockedEgress` 진단이 비는 것뿐이다(통과를 정하는 값이 아니다. 남긴 한계).
//! - `sleep`: 취소 신호를 지킨다. 신호가 서면 던진다(Node의 `sleep(…, { signal })`이 거절하는 것과 같다 → 훅 오류).
//! - `composeInfo`·`ensureInfra`·`contract`·`findSecrets`: **부르지 않는다**(`hasEnsureInfra=false`라 조율이 새 부가 서비스 올리기를 건너뛴다. 이 엔진은 부가 서비스를 다시 띄우지 않는다, ADR-296 결정 ②). 불리면 오류다.
//!
//! # 막는 쪽/여는 쪽 (함수를 부르는 자리마다)
//! - `screen_project(boot.project())`(`finish_revert`): **막는 쪽**. 되돌린 뒤 다시 읽은 studio.yaml이 켜기 거름에 걸리면 서비스를 다시 띄우지 않고 `notice`만 낸다(사용자 결정 2026-12-05). 모르는 모양은 걸린 것으로 읽는다(거름이 그렇다).
//!   다음 실행 열기가 같은 거름으로 거절하는 것은 이음의 몫이다(이 모듈은 열기를 건드리지 않는다).
//! - `unsettled_of`: **여는 쪽에 가까운 넓히기**다(다시 띄울 서비스를 늘린다). 틀려서 넓어지면 남의 서비스도 다시 뜰 뿐이고, 모르는 모양(서비스 목록·이름)은 빼지 않고 오류로 닫는다.
//! - `services_for_files`(코어, 훅 `servicesForFiles`): 동기화·재시작 대상을 **좁히는** 칸이라 코어를 그대로 부르고 이 모듈이 꼴을 맞추지 않는다. 입력을 읽지 못하면 오류다.
//! - `apply_system_packages` 결과 비교(훅 `syncSystemPackages`): **막는 쪽**. 같을 때만 통과, 모르면 오류다.
//!
//! # 끊기면 무엇이 남나 (H7b-6 규칙 그대로)
//! - 재시작이 끊기거나(종료 신호) 실패해도 `created`의 마스크·포트는 `restart_sandbox_service`가 돌려받고 `boot_in_flight`를 지운다. **Future가 버려지거나 패닉하면 표시가 참으로 남아** 그 `created`로는 다시 켜지도 다시 띄우지도 않는다(모름으로 닫는다).
//! - 되돌리기는 이미 파일을 버렸다. 재시작이 훅 오류(Err)로 끝나면 이 모듈은 `reverted` 이벤트를 **내지 않고** 오류를 돌려준다(Node도 `restartServicesFor`가 던지면 이벤트 없이 던진다). 닫기 조립이 "변경을 되돌리지 못했습니다: …"로 적는다.
//!   서비스 하나가 준비되지 않은 것은 오류가 아니라 `restarted` 목록의 `ready:false` 항목이고 이벤트는 나간다(Node와 같다).

use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use jangseung_guard::compose_args::{compose_command_args, compose_logs_args};
use jangseung_guard::docker_format::parse_log_line;
use jangseung_guard::edge_config::EDGE_SERVICE;
use jangseung_guard::js_json::{self, object, JsValue};
use jangseung_guard::services::{is_compose_file, services_for_files, SPEC_FILE};
use jangseung_guard::system_packages::apply_system_packages;
use jangseung_guard::usage::format_bytes;
use jangseung_io::checkpoint_remote::Hook;
use jangseung_io::process::run_command_with_limit_flagged;
use jangseung_io::snapshot_io::{read_stats, StatsInput, StatsOutcome};
use jangseung_io::sync_relay::{sync_files, SyncInput};
use jangseung_session::git_realign::{revert_tail, RevertTail};

use super::boot_run::{spec_failure_text, LiveBoot};
use super::cleanup::iso_now;
use super::sandbox_boot::{restart_sandbox_service, Guarded, screen_project, BootErrorKind, BootEvent, BootOptions, BootRequest};
use super::sandbox_create::SandboxConfig;
use super::serve::{locked, Shared};
use super::session_effects::{emit_notice, schedule_persist};
use super::terminal_restart_tool::{apply_boot_event, managed_of, sync_result, SYNC_HELPER_IMAGE, SYNC_POLL_MS, SYNC_SCRIPT, SYNC_TIMEOUT};
use super::terminal_service_tool::STREAM_LIMIT;

/// b-studio가 만든 Dockerfile의 이름(`GENERATED_DOCKERFILE`, `packages/agent/src/system-packages-sync.ts`)
const GENERATED_DOCKERFILE: &str = "Dockerfile.b-studio";
/// 실패한 재시작에 붙이는 최근 로그 줄 수(`tail: 60`)
const LOG_TAIL: &str = "60";
/// 지운 파일 때문에 실패했을 때 다시 시도하기 전 기다리는 시간의 기본값(`deletedFileRetryDelayMs`)
const RETRY_DELAY_MS: f64 = 3_000.0;

/// 훅 연산을 돌릴 때 필요한 세션의 값. 모두 빌린 값이고 훅 안에서는 복제본을 쓴다
pub struct RestartContext<'a> {
    pub boot: &'a Arc<LiveBoot>,
    pub shared: &'a Shared,
    pub id: &'a str,
    pub config: &'a SandboxConfig,
    pub options: &'a BootOptions,
    /// 지운 파일 때문에 실패했을 때 다시 시도하기 전 기다리는 시간(`deletedFileRetryDelayMs`, 기본 `RETRY_DELAY_MS`). 시험이 줄인다
    pub retry_delay_ms: f64,
}

impl<'a> RestartContext<'a> {
    pub fn new(boot: &'a Arc<LiveBoot>, shared: &'a Shared, id: &'a str, config: &'a SandboxConfig, options: &'a BootOptions) -> Self {
        RestartContext { boot, shared, id, config, options, retry_delay_ms: RETRY_DELAY_MS }
    }
}

/// 되돌리기(H6a-2)가 돌려주는 값 중 이 조각이 쓰는 것. 입력 타입은 이 조각이 정하고 H6a-2가 맞춘다
#[derive(Debug, Clone, PartialEq)]
pub struct RevertedFiles {
    /// 되돌린 파일(정렬된 합집합, `finalFiles`)
    pub files: Vec<String>,
    /// 되돌린 변경의 패치 글(`finalPatch`)
    pub patch: String,
    /// 되살리기 보관본(`DiscardBackup` JSON). 없으면 이벤트에 키가 없다
    pub backup: Option<JsValue>,
}

/// `finish_revert`의 입력
pub struct RevertRequest<'a> {
    pub run_id: &'a str,
    /// 사용자가 취소한 실행인가(`cancelled`). 참일 때만 이벤트에 키가 생긴다
    pub cancelled: bool,
    /// 샌드박스를 한 번도 켜지 않은 세션인가
    pub host_only: bool,
    pub reverted: &'a RevertedFiles,
    /// 파일과 무관하게 함께 다시 띄울 서비스(Node의 `alsoRestart` = 데이터베이스 의존 서비스 + `unsettled`). 이 엔진은 데이터베이스가 없다
    pub also_restart: &'a [String],
    /// 되돌리기가 정한 뒷일. `revert_tail(files가 비었나, false, also_restart가 비었나, host_only)`와 같아야 한다(아니면 오류)
    pub tail: RevertTail,
}

/// `finish_revert`가 한 일
#[derive(Debug, Clone, PartialEq)]
pub enum AfterRevert {
    /// 되돌린 것도 다시 띄울 것도 없어 아무것도 내지 않았다
    NoEvent,
    /// 켜지 않은 세션: `reverted`(host_only 모양)만 냈다
    HostOnly,
    /// 서비스를 다시 띄우고 `reverted`를 냈다. 값은 `restartServicesFor`의 보고(`sync`·`restarted`·`unverifiedFiles`·`skippedOff`·`specError?`)
    Restarted(JsValue),
    /// 되돌린 studio.yaml이 켜기 거름에 걸려 서비스를 다시 띄우지 않았다(`notice` 한 줄과 `restarted: []`인 `reverted`를 냈다). 값은 거른 이유들
    Skipped(Vec<String>),
}

// ───────────────────────── unsettled ─────────────────────────

/// 취소하면 게이트나 도구가 다시 띄우던 서비스가 중간에 멈춰 있을 수 있어 준비되지 않은 서비스도 함께 다시 띄운다(`abandonTerminalRun`의 `unsettled`).
/// 취소이고 host_only가 아닐 때만 `services`(스냅샷) 중 `state != 'ready'`의 이름이다. 모양을 모르면 오류다(빼지 않는다)
pub fn unsettled_of(services: Option<&JsValue>, cancelled: bool, host_only: bool) -> Result<Vec<String>, String> {
    if !cancelled || host_only {
        return Ok(Vec::new());
    }
    let Some(JsValue::Arr(items)) = services else { return Err("스냅샷의 서비스 목록을 읽지 못했습니다".to_owned()) };
    let mut names = Vec::new();
    for item in items {
        let Some(name) = item.prop("name").and_then(JsValue::as_str) else { return Err("스냅샷의 서비스 이름을 읽지 못했습니다".to_owned()) };
        if item.prop("state").and_then(JsValue::as_str) != Some("ready") {
            names.push(name.to_owned());
        }
    }
    Ok(names)
}

/// 세션 표의 스냅샷에서 `unsettled_of`를 읽는다. 표에 세션이 없으면 오류다
pub fn unsettled_services(shared: &Shared, id: &str, cancelled: bool, host_only: bool) -> Result<Vec<String>, String> {
    let table = locked(shared);
    let Some(entry) = table.get(id) else { return Err("세션이 표에 없습니다".to_owned()) };
    let view = entry.view().ok_or("세션 스냅샷을 읽지 못했습니다")?;
    unsettled_of(view.services(), cancelled, host_only)
}

// ───────────────────────── reverted 이벤트 ─────────────────────────

fn strings(items: &[String]) -> JsValue {
    JsValue::Arr(items.iter().map(JsValue::str).collect())
}

/// `reverted` 이벤트(`sessions.ts` 2309·2321). 키 순서: `type, runId, cancelled?, files, patch, restarted, databases, sync?, backup?`.
/// `restart`가 `None`이면 host_only 모양(`restarted: []`, `sync` 키 없음)이다. 데이터베이스가 없는 엔진이라 `databases`는 늘 `[]`다. `cancelled`는 참일 때만(`cancelled || undefined`), `backup`은 있을 때만 키가 있다
pub fn reverted_event(request: &RevertRequest<'_>, restart: Option<(&JsValue, &JsValue)>) -> JsValue {
    let (restarted, sync) = match restart {
        Some((restarted, sync)) => (restarted.clone(), Some(sync.clone())),
        None => (JsValue::Arr(Vec::new()), None),
    };
    object(vec![
        ("type", Some(JsValue::str("reverted"))),
        ("runId", Some(JsValue::str(request.run_id))),
        ("cancelled", request.cancelled.then_some(JsValue::Bool(true))),
        ("files", Some(strings(&request.reverted.files))),
        ("patch", Some(JsValue::str(&request.reverted.patch))),
        ("restarted", Some(restarted)),
        ("databases", Some(JsValue::Arr(Vec::new()))),
        ("sync", sync),
        ("backup", request.reverted.backup.clone()),
    ])
}

fn emit_reverted(ctx: &RestartContext<'_>, event: &JsValue) -> Result<(), String> {
    let at = iso_now();
    match locked(ctx.shared).entry_mut(ctx.id) {
        Some(entry) => entry.emit_event(event, at),
        None => Err("세션이 표에 없어 reverted 이벤트를 기록하지 못했습니다".to_owned()),
    }
}

// ───────────────────────── 되돌린 뒤 일 ─────────────────────────

/// 되돌린 뒤의 일: 서비스를 다시 띄우고(켜지 않은 세션이면 알리기만) `reverted` 이벤트를 낸다. 이벤트를 낸 뒤 저장을 예약하고 그 끝을 기다린다(Node의 `emit`이 `schedulePersist`를 부르는 것과 같다).
/// 오류(`Err`)면 이벤트를 내지 않았다. 되돌리기는 이미 끝난 뒤이므로 부르는 쪽이 "변경을 되돌리지 못했습니다"로 쓸 수 있게 삼키지 않는다.
/// `request.tail`이 입력과 어긋나면 아무것도 하지 않고 오류다
pub async fn finish_revert(ctx: &RestartContext<'_>, request: &RevertRequest<'_>) -> Result<AfterRevert, String> {
    let expected = revert_tail(request.reverted.files.is_empty(), false, request.also_restart.is_empty(), request.host_only);
    if expected != request.tail {
        return Err(format!("되돌린 뒤의 일이 입력과 맞지 않습니다: 받은 {:?}, 계산한 {expected:?}", request.tail));
    }
    let after = match request.tail {
        RevertTail::Nothing => return Ok(AfterRevert::NoEvent),
        RevertTail::HostOnlyReport => {
            emit_reverted(ctx, &reverted_event(request, None))?;
            AfterRevert::HostOnly
        }
        RevertTail::RestartServices => {
            // 막는 쪽: 되돌린 studio.yaml이 켜기 거름에 걸리면 다시 띄우지 않는다(사용자 결정). `restart_sandbox_service`도 같은 거름으로 거절하지만 여기서 먼저 알린다
            if let Err(reasons) = screen_project(&ctx.boot.project(), &BootRequest::default()) {
                let text = format!("되돌린 studio.yaml에 이 엔진이 다루지 않는 선언이 있어 서비스를 다시 띄우지 않았습니다: {}", reasons.join("; "));
                emit_notice(ctx.shared, ctx.id, &text)?;
                emit_reverted(ctx, &reverted_event(request, None))?;
                AfterRevert::Skipped(reasons)
            } else {
                let report = restart_services_for(ctx, &request.reverted.files, request.also_restart).await?;
                let (Some(restarted), Some(sync)) = (report.prop("restarted"), report.prop("sync")) else { return Err("재시작 보고의 모양을 알 수 없습니다".to_owned()) };
                emit_reverted(ctx, &reverted_event(request, Some((restarted, sync))))?;
                AfterRevert::Restarted(report)
            }
        }
    };
    if let Some(done) = schedule_persist(ctx.boot, ctx.shared, ctx.id) {
        if done.await.is_err() {
            eprintln!("[b-studio] 세션 {}의 저장 작업이 끝나지 못했습니다", ctx.id);
        }
    }
    Ok(after)
}

// ───────────────────────── restartServicesFor ─────────────────────────

/// 훅이 여럿 병렬로 돌 때 함께 쥐는 값
struct HookState {
    boot: Arc<LiveBoot>,
    shared: Shared,
    id: String,
    config: SandboxConfig,
    options: BootOptions,
    files: Vec<String>,
    /// `declared`: `loadProject` 훅이 다시 읽은 선언(처음엔 세션의 값)
    declared: Mutex<Arc<JsValue>>,
    cwd: String,
}

impl HookState {
    fn declared(&self) -> Arc<JsValue> {
        self.declared.lock().unwrap_or_else(PoisonError::into_inner).clone()
    }

    fn root_of(project: &JsValue) -> Result<String, String> {
        project.prop("root").and_then(JsValue::as_str).map(str::to_owned).ok_or_else(|| "프로젝트 값의 root를 읽지 못했습니다".to_owned())
    }
}

fn ok(pairs: Vec<(&'static str, Option<JsValue>)>) -> JsValue {
    let mut all = vec![("ok", Some(JsValue::Bool(true)))];
    all.extend(pairs);
    object(all)
}

/// `{ ok: false, error: { message, platform?, aborted? }, ...extra }`
fn failed(message: String, platform: bool, aborted: bool, extra: Vec<(&'static str, Option<JsValue>)>) -> JsValue {
    let error = object(vec![("message", Some(JsValue::Str(message))), ("platform", platform.then_some(JsValue::Bool(true))), ("aborted", aborted.then_some(JsValue::Bool(true)))]);
    let mut all = vec![("ok", Some(JsValue::Bool(false))), ("error", Some(error))];
    all.extend(extra);
    object(all)
}

fn text_or_empty(project: &JsValue, key: &str) -> Result<String, String> {
    super::terminal_restart_tool::text_or_empty(project, key).map(str::to_owned)
}

/// 훅 하나. `Err`는 Node에서 훅이 던진 것과 같다(조율이 `{fatal:true}`로 받고 이 모듈이 첫 오류 글을 돌려준다)
async fn handle(state: Arc<HookState>, request: JsValue) -> Result<JsValue, String> {
    let op = request.prop("op").and_then(JsValue::as_str).ok_or("훅 요청에 op가 없습니다")?.to_owned();
    match op.as_str() {
        "loadProject" => {
            let root = HookState::root_of(&state.boot.project())?;
            match jangseung_io::spec_load::load_project(&root).await {
                Ok(project) => {
                    *state.declared.lock().unwrap_or_else(PoisonError::into_inner) = Arc::new(project);
                    Ok(ok(vec![]))
                }
                Err(failure) => Ok(failed(spec_failure_text(failure), false, false, vec![])),
            }
        }
        "servicesForFiles" => {
            let declared = state.declared();
            let managed = managed_of(&declared)?;
            let (root, compose_path) = (text_or_empty(&declared, "root")?, text_or_empty(&declared, "composePath")?);
            let mapping = services_for_files(&managed, &root, &compose_path, &state.cwd, &state.files);
            let names: Option<Vec<String>> = mapping.services.iter().map(|index| managed.get(*index).map(|service| service.name.clone())).collect();
            let unmatched: Option<Vec<String>> = mapping.unmatched.iter().map(|index| state.files.get(*index).cloned()).collect();
            let (Some(names), Some(unmatched)) = (names, unmatched) else { return Err("서비스 몫 계산의 위치가 범위를 벗어났습니다".to_owned()) };
            Ok(ok(vec![("services", Some(strings(&names))), ("unmatched", Some(strings(&unmatched)))]))
        }
        "syncSystemPackages" => {
            let services = match request.prop("services") {
                Some(JsValue::Arr(items)) => items.iter().map(|item| item.as_str().map(str::to_owned)).collect::<Option<Vec<_>>>().ok_or("syncSystemPackages의 services가 글 목록이 아닙니다")?,
                _ => return Err("syncSystemPackages의 services가 목록이 아닙니다".to_owned()),
            };
            check_system_packages(&state.declared(), &services).await?;
            Ok(ok(vec![]))
        }
        "sync" => {
            let input = SyncInput {
                compose: state.boot.base().compose_ref(state.config.docker_bin()),
                files: state.files.clone(),
                timeout_ms: SYNC_TIMEOUT.as_secs_f64() * 1000.0,
                script: SYNC_SCRIPT.to_owned(),
                image: SYNC_HELPER_IMAGE.to_owned(),
                poll_ms: SYNC_POLL_MS,
            };
            // 세션 종료 신호를 그대로 넘긴다(서면 확인 자식을 죽이고 `Aborted`로 돌아온다)
            Ok(match sync_result(sync_files(&input, state.boot.stop_signal()).await) {
                Ok(elapsed) => ok(vec![("elapsedMs", Some(JsValue::Num(elapsed)))]),
                Err((message, platform)) => failed(message, platform, false, vec![]),
            })
        }
        "restart" => {
            let service = request.prop("service").and_then(JsValue::as_str).ok_or("restart의 service가 글이 아닙니다")?.to_owned();
            Ok(restart_one(&state, &service).await)
        }
        "stats" => Ok(stats(&state).await),
        "logs" => {
            let service = request.prop("service").and_then(JsValue::as_str).ok_or("logs의 service가 글이 아닙니다")?.to_owned();
            Ok(logs(&state, &service).await)
        }
        // 막힌 접속 진단은 비워 둔다(모듈 머리말)
        "egressDenials" => Ok(ok(vec![("denials", Some(JsValue::Arr(Vec::new())))])),
        "sleep" => {
            let ms = match request.prop("ms") {
                Some(JsValue::Num(ms)) if ms.is_finite() && *ms >= 0.0 => *ms,
                _ => return Err("sleep의 ms가 숫자가 아닙니다".to_owned()),
            };
            tokio::select! {
                biased;
                () = state.boot.stop_signal().cancelled() => Err("세션이 멈춰 기다림이 취소됐습니다".to_owned()),
                () = tokio::time::sleep(Duration::from_secs_f64(ms / 1000.0)) => Ok(ok(vec![])),
            }
        }
        other => Err(format!("이 엔진이 지원하지 않는 검증 콜백입니다: {other}")),
    }
}

/// `syncSystemPackages`: 다시 띄울 서비스의 생성 Dockerfile이 지금 선언과 이미 같은지 본다. 같지 않으면 쓰지 않고 오류다(모듈 머리말)
async fn check_system_packages(declared: &JsValue, services: &[String]) -> Result<(), String> {
    let managed = match declared.prop("managed") {
        Some(JsValue::Arr(items)) => items,
        _ => return Err("프로젝트 값의 managed를 읽지 못했습니다".to_owned()),
    };
    let root = HookState::root_of(declared)?;
    for entry in managed {
        let JsValue::Arr(pair) = entry else { return Err("managed 항목이 [이름, 서비스] 꼴이 아닙니다".to_owned()) };
        let (Some(JsValue::Str(name)), Some(spec)) = (pair.first(), pair.get(1)) else { return Err("managed 항목이 [이름, 서비스] 꼴이 아닙니다".to_owned()) };
        if !services.iter().any(|wanted| wanted == name) {
            continue;
        }
        let Some(JsValue::Str(path)) = spec.prop("path") else { return Err(format!("서비스 {name}의 path를 읽지 못했습니다")) };
        let packages: Vec<String> = match spec.prop("systemPackages") {
            None | Some(JsValue::Null) => Vec::new(),
            Some(JsValue::Arr(items)) => items.iter().map(|item| item.as_str().map(str::to_owned)).collect::<Option<Vec<_>>>().ok_or_else(|| format!("서비스 {name}의 systemPackages 항목이 글이 아닙니다"))?,
            Some(_) => return Err(format!("서비스 {name}의 systemPackages가 배열이 아닙니다")),
        };
        let relative = if path == "." { GENERATED_DOCKERFILE.to_owned() } else { format!("{path}/{GENERATED_DOCKERFILE}") };
        let file = jangseung_guard::node_path::join(&[&root, &relative]);
        let current = match tokio::fs::read(&file).await {
            Ok(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
            // b-studio가 만든 Dockerfile이 아니면 건드리지 않는다
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => return Err(format!("{relative}를 읽지 못해 systemPackages를 맞출 수 있는지 알 수 없습니다: {error}")),
        };
        let next = apply_system_packages(&current, &packages).map_err(|reason| format!("{relative}에 systemPackages를 적용하지 못했습니다: {reason}"))?;
        if next != current {
            return Err(format!("{relative}가 studio.yaml의 systemPackages 선언과 달라 맞춰야 하지만, 이 엔진은 Dockerfile을 고쳐 쓰지 않아 서비스 {name}를 다시 띄우지 않았습니다"));
        }
    }
    Ok(())
}

async fn restart_one(state: &Arc<HookState>, service: &str) -> JsValue {
    let stop = state.boot.stop_signal();
    // 이미 멈췄으면 아무것도 시작하지 않는다
    if stop.is_cancelled() {
        return failed("세션이 멈춰 서비스를 다시 띄우지 않았습니다".to_owned(), false, true, vec![]);
    }
    let mut created = tokio::select! {
        biased;
        () = stop.cancelled() => return failed("세션이 멈춰 서비스를 다시 띄우지 않았습니다".to_owned(), false, true, vec![]),
        created = state.boot.created().lock() => created,
    };
    let generation = state.boot.state().generation();
    // 다시 만드는 동안 쓸 프로젝트 값(되돌리기가 갈아 끼운 세션의 값)
    let project = state.boot.project();
    let sink = |event: BootEvent| apply_boot_event(&state.boot, &state.shared, &state.id, generation, event);
    let result = restart_sandbox_service(&state.config, &mut created, &project, service, &state.options, stop, &sink).await;
    drop(created);
    match result {
        Ok(done) => {
            // 기준선은 샌드박스의 것이라 늦은 결과여도 기록한다(읽지 못한 서비스는 옛 것을 지운다)
            state.boot.baselines().record(vec![(service.to_owned(), done.baseline)]);
            ok(vec![])
        }
        Err(error) => {
            let aborted = stop.is_cancelled() || matches!(error.kind, BootErrorKind::Cancelled);
            failed(error.message, error.platform, aborted, vec![])
        }
    }
}

async fn stats(state: &Arc<HookState>) -> JsValue {
    let base = state.boot.base();
    let managed = super::sandbox_boot::managed_names(&state.boot.project());
    let input = StatsInput { compose: base.compose_ref(state.config.docker_bin()), override_path: base.override_path.clone(), managed, edge_service: EDGE_SERVICE.to_owned(), timeout_ms: state.options.stats_timeout_ms };
    let id = &base.id;
    let message = match read_stats(&input).await {
        StatsOutcome::Done(json) => {
            let rows = match js_json::parse_native(&json) {
                Ok(JsValue::Arr(rows)) => rows,
                _ => return failed("컨테이너 사용량의 모양을 알 수 없습니다".to_owned(), false, false, vec![]),
            };
            let entries = rows
                .iter()
                .map(|row| {
                    // `memoryLimitBytes ? ` (${formatBytes(…)})` : ''`
                    let limit = match row.prop("memoryLimitBytes") {
                        Some(limit) if limit.truthy() => format!(" ({})", format_bytes(Some(limit.to_number()))),
                        _ => String::new(),
                    };
                    object(vec![
                        ("service", row.prop("service").cloned()),
                        ("oomKilled", Some(JsValue::Bool(row.prop("oomKilled").is_some_and(JsValue::truthy)))),
                        ("limit", Some(JsValue::Str(limit))),
                    ])
                })
                .collect();
            return ok(vec![("entries", Some(JsValue::Arr(entries)))]);
        }
        StatsOutcome::ListFailed { .. } => format!("컨테이너 목록을 읽지 못했습니다 ({id})"),
        StatsOutcome::InspectFailed { .. } => format!("컨테이너 상태를 읽지 못했습니다 ({id})"),
        StatsOutcome::TimedOut => format!("컨테이너 사용량을 읽지 못했습니다 ({id})"),
        StatsOutcome::Parse(message) => message,
    };
    // 조율은 사용량을 못 읽으면 "없는 것"으로 본다(옛 `.catch(() => [])`)
    failed(message, false, false, vec![])
}

async fn logs(state: &Arc<HookState>, service: &str) -> JsValue {
    // `docker compose logs`는 옵션 뒤에 서비스 이름을 받아 `-`로 시작하는 이름이 옵션으로 읽힐 수 있다
    if service.starts_with('-') {
        return failed(format!("서비스 이름이 '-'로 시작해 compose 옵션으로 읽힐 수 있어 읽지 않았습니다: {service}"), false, false, vec![("lines", Some(JsValue::Arr(Vec::new())))]);
    }
    let base = state.boot.base();
    let compose = base.compose_ref(state.config.docker_bin());
    let argv = compose_command_args(&base.id, &compose.project_root, &compose.compose_path, &base.override_path, &compose_logs_args(&[service.to_owned()], false, LOG_TAIL));
    let (result, overflowed) = run_command_with_limit_flagged(&compose.docker_bin, &argv, None, compose.env.as_deref(), None, state.boot.stop_signal().cancelled(), STREAM_LIMIT).await;
    let lines: Vec<JsValue> = result
        .stdout
        .lines()
        .filter_map(|raw| match parse_log_line(raw).as_ref().and_then(|line| line.prop("text")) {
            Some(JsValue::Str(text)) => Some(JsValue::Str(text.clone())),
            _ => None,
        })
        .collect();
    if result.exit_code != 0 && !overflowed {
        return failed(format!("로그를 읽지 못했습니다 (docker 종료 코드 {})", result.exit_code), false, false, vec![("lines", Some(JsValue::Arr(lines)))]);
    }
    ok(vec![("lines", Some(JsValue::Arr(lines)))])
}

/// 바뀐 파일이 샌드박스에 반영됐는지 확인한 뒤 그 파일이 속한 서비스를 다시 띄운다(`restartServicesFor(sandbox, project, files, { signal, onStatus }, { alsoRestart })`).
/// 돌려주는 값은 보고(`sync`·`restarted`·`unverifiedFiles`·`skippedOff`·`specError?`·`addedAddons?`·`addonError?`). 훅 오류·취소·입력 오류는 `Err`(첫 훅 오류 글)다. 서비스 하나가 준비되지 않은 것은 `Err`가 아니다
pub async fn restart_services_for(ctx: &RestartContext<'_>, files: &[String], also_restart: &[String]) -> Result<JsValue, String> {
    let project = ctx.boot.project();
    // 근거를 읽는 대상: 몫을 가릴 입력을 읽지 못하면 빈 몫으로 읽지 않고 오류다(트러블슈팅 560)
    let managed = managed_of(&project)?;
    let (root, compose_path) = (HookState::root_of(&project)?, text_or_empty(&project, "composePath")?);
    let cwd = ctx.config.process_cwd().to_owned();
    let compose_changed = files.iter().any(|file| is_compose_file(&root, &compose_path, &cwd, file));
    let input = object(vec![
        ("root", Some(JsValue::Str(root))),
        ("files", Some(strings(files))),
        ("alsoRestart", Some(strings(also_restart))),
        ("offServices", Some(strings(&ctx.boot.selection().off_services))),
        (
            "managed",
            Some(JsValue::Arr(managed.iter().map(|service| object(vec![("name", Some(JsValue::str(&service.name))), ("hasContract", Some(JsValue::Bool(false)))])).collect())),
        ),
        ("specFile", Some(JsValue::str(SPEC_FILE))),
        ("composeChanged", Some(JsValue::Bool(compose_changed))),
        // 이 엔진은 부가 서비스를 다시 띄우지 않는다(ADR-296 결정 ②)
        ("hasEnsureInfra", Some(JsValue::Bool(false))),
        ("retryDelayMs", Some(JsValue::Num(ctx.retry_delay_ms))),
    ]);
    let state = Arc::new(HookState {
        boot: ctx.boot.clone(),
        shared: ctx.shared.clone(),
        id: ctx.id.to_owned(),
        config: ctx.config.clone(),
        options: ctx.options.clone(),
        files: files.to_vec(),
        declared: Mutex::new(project),
        cwd,
    });
    // 훅이 던진 첫 오류 글(Node의 `thrown`)
    let thrown: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let hook: Hook = {
        let (state, thrown) = (state.clone(), thrown.clone());
        Arc::new(move |text: String| {
            let (state, thrown) = (state.clone(), thrown.clone());
            Box::pin(async move {
                let fatal = || Some(js_json::to_native(&object(vec![("fatal", Some(JsValue::Bool(true)))])));
                let request = match js_json::parse_native(&text) {
                    Ok(request) => request,
                    Err(reason) => {
                        thrown.lock().unwrap_or_else(PoisonError::into_inner).get_or_insert(format!("훅 요청을 읽지 못했습니다: {reason}"));
                        return fatal();
                    }
                };
                // 훅이 패닉해도 통과가 아니다: 오류로 닫는다. 따로 띄우지 않고 이 Future 안에서 돌린다: 호출이 버려지면 훅도 함께 버려진다(`restart_sandbox_service`의 "버려지면"과 같다)
                match Guarded(Box::pin(handle(state, request))).await {
                    Ok(Ok(response)) => Some(js_json::to_native(&response)),
                    Ok(Err(message)) | Err(message) => {
                        thrown.lock().unwrap_or_else(PoisonError::into_inner).get_or_insert(message);
                        fatal()
                    }
                }
            })
        })
    };
    let text = jangseung_io::verify_io::run("restartServicesFor", &js_json::to_native(&input), Some(hook)).await;
    let value = js_json::parse_native(&text).map_err(|_| "재시작 결과를 읽지 못했습니다".to_owned())?;
    if matches!(value.prop("ok"), Some(JsValue::Bool(true))) {
        return value.prop("value").cloned().ok_or_else(|| "재시작 결과에 value가 없습니다".to_owned());
    }
    let first = thrown.lock().unwrap_or_else(PoisonError::into_inner).take();
    Err(match value.prop("kind").and_then(JsValue::as_str) {
        Some("aborted") => "세션이 멈춰 서비스를 다시 띄우지 못했습니다".to_owned(),
        Some("hook") => first.unwrap_or_else(|| "검증 콜백이 실패했습니다".to_owned()),
        _ => value.prop("message").and_then(JsValue::as_str).map_or_else(|| "검증 입력을 읽지 못했습니다".to_owned(), str::to_owned),
    })
}

// ───────────────────────── 시험이 쓰는 입구 ─────────────────────────

impl super::serve::EngineApp {
    /// 시험용: 이 엔진이 만든 살아 있는 세션에 `finish_revert`를 부른다(되돌리기·닫기 조립이 아직 이 모듈을 부르지 않는다). 세션이 없으면 오류다
    #[doc(hidden)]
    pub async fn finish_revert_for_test(&self, session_id: &str, request: &RevertRequest<'_>, retry_delay_ms: f64) -> Result<AfterRevert, String> {
        let (boot, shared) = self.live_session(session_id).ok_or("살아 있는 세션이 없습니다")?;
        let config = self.sandbox_config()?;
        let mut ctx = RestartContext::new(&boot, &shared, session_id, &config, self.boot_options());
        ctx.retry_delay_ms = retry_delay_ms;
        finish_revert(&ctx, request).await
    }

    /// 시험용: 이 엔진이 만든 살아 있는 세션에 `restart_services_for`를 부른다
    #[doc(hidden)]
    pub async fn restart_services_for_test(&self, session_id: &str, files: &[String], also_restart: &[String], retry_delay_ms: f64) -> Result<JsValue, String> {
        let (boot, shared) = self.live_session(session_id).ok_or("살아 있는 세션이 없습니다")?;
        let config = self.sandbox_config()?;
        let mut ctx = RestartContext::new(&boot, &shared, session_id, &config, self.boot_options());
        ctx.retry_delay_ms = retry_delay_ms;
        restart_services_for(&ctx, files, also_restart).await
    }

    /// 시험용: 세션 스냅샷에서 `unsettled` 서비스를 읽는다
    #[doc(hidden)]
    pub fn unsettled_services_for_test(&self, session_id: &str, cancelled: bool, host_only: bool) -> Result<Vec<String>, String> {
        let (_, shared) = self.live_session(session_id).ok_or("살아 있는 세션이 없습니다")?;
        unsettled_services(&shared, session_id, cancelled, host_only)
    }
}
