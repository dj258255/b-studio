//! 이 프로세스가 만든 살아 있는 세션을 멈춘다(`stopSession`, `apps/studio/lib/server/sessions.ts`, ⑤e-3a, ADR-266, #1563). 라우트는 `mutate::stop`(`DELETE /api/sessions/:id`)이고 지우기의 "failed면 먼저 멈춤"도 여기를 부른다.
//!
//! 순서(Node와 같다): 멈추기 시작(`begin_stop`: 이미 멈췄으면 그대로 스냅샷, 다른 호출이 멈추는 중이면 그 끝을 기다림) → 켜기 취소 신호(`session.stop.abort()`) →
//! `allowCheckChangesNext` 지움 → 수명 코어 `run_stop`의 단계 순서(`STOP_STEPS`, 마지막에 저장) → 스냅샷.
//!
//! **단계마다 이 엔진에 대상이 있는가**(없는 단계는 빈 단계다. 근거는 코드에서 찾은 것이고 아래 `NO_TARGET`의 주석에 적었다):
//! - 실제로 한다: `abort_log_follower`·`clear_usage_timer`(ready 뒤 감시를 끊고 끝나기를 기다린다, ADR-272), `dispose_terminal`(세션 터미널 방식의 백엔드 하나가 남긴 컨테이너·관문 설정을 지움, 열린 적이 없어도 늘 부른다), `destroy_sandbox`(compose down → 이미지 → 작업 폴더 → 복사본),
//!   `mark_services_stopped`, `apply_status`(상태 거울과 `status` 이벤트, 점유 거울), `clear_sandbox_link`, `flush_persist`.
//! - 빈 단계(이 엔진이 그 대상을 만들지 않는다): 위반(`pendingViolation`)·터미널 주의·터미널 실행·정체 감시·파일 감시·관문·미리보기 프록시.
//!
//! 이 Future가 버려지면: 멈추기는 따로 띄운 작업이라 요청이 끊겨도 끝까지 돈다(`begin_stop`이 `Started`를 돌려준 뒤에는 `await` 없이 작업을 띄운다: 멈추는 중으로 남지 않는다).
//! 패닉하면: 단계마다 패닉을 잡아 그 단계의 실패로 센다. 던지는 단계면 멈추기가 그 오류로 끝나고(코어가 "멈추는 중"을 풀어 다시 멈출 수 있다) 삼키는 단계면 이어 간다.
//! 종료 신호가 오면: `shutdown`이 `stopped`가 아닌 세션을 치운다. 멈추는 중이던 세션은 상태가 아직 `stopped`가 아니라 같이 치워진다(같은 `compose down`이 두 번 불려도 같다).
//!
//! **켜는 중 멈추기**: 멈추기는 켜기 작업이 끝나기를 먼저 기다리지 않는다(Node도 취소만 하고 기다리지 않는다). 상태는 코어가 정한다: `begin_stop`이 세대를 올려 켜기의 늦은 결과가
//! 상태를 바꾸지 않고, 켜기 작업의 알림(서비스·부팅 네트워크·로그)도 취소 신호를 보면 거울에 쓰지 않는다(`boot_run`의 `silent`). `destroy_sandbox` 단계만 **켜기 작업이 취소를 듣고 끝나기를
//! 최대 `boot_grace`(기본 15초) 기다린 뒤** 내린다: 켜기가 `up`을 도는 사이에 `down`을 하면 `up`이 컨테이너를 다시 만들 수 있어서다. 기다림이 끝나도록 켜기가 끝나지 않으면(#1545의 취소를 듣지 않는
//! docker 호출이 멈춰 있음) 기다리지 않고 내리고, 그 켜기가 끝난 뒤 **한 번 더 내린다**(따로 띄운 작업. 멈춘 호출이 풀리지 않으면 이 작업만 남고 멈추기 응답은 늦지 않는다).
//! 내리는 호출과 터미널 정리는 각각 `destroy_limit`(기본 5분) 안에 끝나야 한다: 넘으면 자식을 죽이고 그 단계는 실패로 센다(삼키는 단계라 멈추기는 계속된다, Node와 같다). 멈추기 전체의 상한은
//! `boot_grace + 2 * destroy_limit`이다(영원히 기다리는 길이 없다). Node에는 이 상한이 없다.
//!
//! 막는 쪽/여는 쪽: 이 모듈이 지우는 것(컨테이너·이미지·작업 폴더·복사본·관문 설정)은 모두 거부 목록처럼 동작한다. 지우는 함수가 샌드박스 id의 꼴(`is_sandbox_id`)을 스스로 다시 확인하고,
//! 작업 폴더 이름이 `b-studio-<6자>`가 아니면 지우지 않으며, 링크는 링크 자리만 지운다(`bstudio_io::lifecycle_io::destroy_sandbox`, `cleanup`). 이 모듈은 `remove_dir_all`을 부르지 않는다.
//! 설정을 읽지 못하거나(상대 경로·홈을 모름) 터미널 방식을 모르면(`B_STUDIO_TERMINAL` 오타) **아무것도 바꾸기 전에** 모른다(501)로 닫는다.
//!
//! 잠금 순서: 표 전체의 잠금(`locked(shared)`)은 짧게만 든다(파일·docker 일을 하는 동안 들지 않는다). 저장은 `LiveBoot`의 `persist_lock` → 표 잠금 순서다(`persist_now`). 표 잠금을 쥔 채 다른 잠금을 기다리지 않는다.
//! 켜기 작업이 쥔 샌드박스 잠금(`created`)은 잡지 않는다(내리는 값은 `LiveBoot::base`가 따로 쥐고 있고 켜는 동안 바뀌지 않는다).

use std::sync::Arc;
use std::time::Duration;

use bstudio_guard::js_json::{object, JsValue};
use bstudio_io::lifecycle_io::DestroyOutcome;
use bstudio_session::status::BeginStop;
use bstudio_session::store::TempName;

use super::boot_run::{mirror_status, service_mut, LiveBoot};
use super::cleanup::{iso_now, remove_container_backend, remove_host_backend, TerminalMode};
use super::create_run::CatchPanic;
use super::sandbox_create::{destroy_created, SandboxConfig};
use super::serve::{locked, EngineApp, Shared};

/// 멈추기의 기다림 상한(기본값은 위 설명). 시험이 줄인다
#[derive(Debug, Clone, Copy)]
pub struct StopLimits {
    /// `destroy_sandbox` 앞에서 켜기 작업이 취소를 듣고 끝나기를 기다리는 시간
    pub boot_grace: Duration,
    /// 내리는 호출 하나(`destroy_sandbox`, `dispose_terminal`)의 시간 상한
    pub destroy_limit: Duration,
}

impl Default for StopLimits {
    fn default() -> Self {
        StopLimits { boot_grace: Duration::from_secs(15), destroy_limit: Duration::from_secs(300) }
    }
}

/// 멈추기의 결과
#[derive(Debug)]
pub(super) enum StopResult {
    /// 멈췄다(이미 멈춘 세션 포함). 응답 본문은 `JSON.stringify(session.snapshot)`
    Snapshot(String),
    /// Node가 이 상태와 글로 거절한다
    Failed { status: u16, message: String },
    /// Node와 같게 한다고 확신할 수 없다. 아무것도 바꾸지 않았다
    Unknown(String),
    /// 표에 없거나 이 엔진이 켜기 값을 쥔 살아 있는 세션이 아니다
    NotLive,
}

/// 이 엔진에 대상이 없어 빈 단계로 두는 단계들. 각 단계가 가리키는 대상을 이 엔진이 만들지 않는다는 근거:
/// - `clear_violation`: `pendingViolation`은 파일 감시가 담는다. 파일 감시를 켜지 않는다.
/// - `clear_terminal_attention`·`settle_terminal_run`·`stop_stall_watch`: 터미널 실행·주의·정체 감시는 터미널 요청이 만든다. 이 엔진은 터미널 라우트를 옮기지 않았다(`Route::Other` 501).
/// - `close_file_watcher`: 파일 감시는 옮기지 않았다(사람이 정했다). `abort_log_follower`·`clear_usage_timer`는 ADR-272가 실제 정리로 바꿨다(`watch_run`).
/// - `close_gateway`: 관문은 터미널·만들기의 `start_gateway`가 연다. 이 엔진은 `start_gateway`를 빈 단계로 둔다(`create_run`).
/// - `close_preview_proxies`: 미리보기 프록시는 요청이 열고, 이 엔진은 미리보기 관문을 열지 않는다(`create_run`이 그 설정을 거른다).
const NO_TARGET: [&str; 7] = ["clear_violation", "clear_terminal_attention", "settle_terminal_run", "stop_stall_watch", "close_file_watcher", "close_gateway", "close_preview_proxies"];
/// 실제로 하는 단계들(수명 코어의 단계 이름과 같다). `step`의 분기와 같아야 한다(아래 시험이 코어의 단계와 맞춰 본다)
#[cfg(test)]
const DONE_HERE: [&str; 7] = ["abort_log_follower", "clear_usage_timer", "dispose_terminal", "destroy_sandbox", "mark_services_stopped", "apply_status", "clear_sandbox_link"];

struct StopCtx {
    shared: Shared,
    id: String,
    boot: Arc<LiveBoot>,
    config: SandboxConfig,
    limits: StopLimits,
    /// 시험용: 이 단계에서 패닉한다
    panic_step: Option<&'static str>,
    /// 한 번 더 내리기를 맡긴 샌드박스 목록(`EngineApp::pending_down`)
    pending: Arc<std::sync::Mutex<Vec<(u64, String, String)>>>,
}

impl StopCtx {
    async fn step(self: &Arc<Self>, name: &'static str) -> Result<(), String> {
        if self.panic_step == Some(name) {
            panic!("시험이 시킨 패닉: 멈추기 {name}");
        }
        match name {
            _ if NO_TARGET.contains(&name) => Ok(()),
            "abort_log_follower" => {
                self.boot.watchers().stop_logs().await;
                Ok(())
            }
            "clear_usage_timer" => {
                self.boot.watchers().stop_usage().await;
                Ok(())
            }
            "dispose_terminal" => self.dispose_terminal().await,
            "destroy_sandbox" => self.destroy_sandbox().await,
            "mark_services_stopped" => self.mark_services_stopped(),
            "apply_status" => self.apply_status(),
            "clear_sandbox_link" => self.clear_sandbox_link(),
            "flush_persist" => self.flush_persist().await,
            other => Err(format!("알 수 없는 멈추기 단계입니다: {other}")),
        }
    }

    /// `disposeSessionTerminal`: 터미널을 연 적이 없어도 지금 방식의 백엔드가 남긴 것을 지운다(`backend.remove(sandboxId).catch(() => {})`: 실패는 삼킨다).
    /// 터미널 방식을 읽지 못하는 경우는 멈추기 전에 걸러 이 단계에는 오지 않는다
    async fn dispose_terminal(&self) -> Result<(), String> {
        let sandbox_id = self.boot.base().id.clone();
        let cleanup = &self.config.cleanup;
        let run = async {
            match cleanup.terminal_mode {
                Some(TerminalMode::Container) => remove_container_backend(cleanup, &sandbox_id).await,
                Some(TerminalMode::Host) => remove_host_backend(cleanup, &sandbox_id).await,
                None => {}
            }
        };
        if tokio::time::timeout(self.limits.destroy_limit, run).await.is_err() {
            eprintln!("[b-studio] 세션 {} 터미널 정리가 {}초 안에 끝나지 않아 멈추고 이어 갑니다", self.id, self.limits.destroy_limit.as_secs());
        }
        Ok(())
    }

    /// `session.sandbox.destroy()`: 켜기가 취소를 듣고 끝나기를 상한까지 기다린 뒤 내린다. 끝나지 않았으면 내린 뒤 그 켜기가 끝나면 한 번 더 내린다
    async fn destroy_sandbox(self: &Arc<Self>) -> Result<(), String> {
        let mut late = None;
        if let Some(mut done) = self.boot.boot_done() {
            if !*done.borrow() && tokio::time::timeout(self.limits.boot_grace, done.wait_for(|finished| *finished)).await.is_err() {
                eprintln!("[b-studio] 세션 {}의 켜기가 취소를 듣고 {}초 안에 끝나지 않아 기다리지 않고 내립니다(끝난 뒤 한 번 더 내립니다)", self.id, self.limits.boot_grace.as_secs());
                late = Some(done);
            }
        }
        let result = self.destroy_once().await;
        if let Some(mut done) = late {
            let ctx = self.clone();
            // 이 작업이 끝나기 전에 서버가 종료되면 사라진다: 종료 정리가 이 목록의 샌드박스도 내린다(세션이 `stopped`여도, 지워져도)
            static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
            let token = NEXT.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            ctx.pending.lock().unwrap_or_else(std::sync::PoisonError::into_inner).push((token, ctx.id.clone(), ctx.boot.base().id.clone()));
            tokio::spawn(async move {
                let _ = done.wait_for(|finished| *finished).await;
                if let Err(reason) = ctx.destroy_once().await {
                    eprintln!("[b-studio] 세션 {}를 멈춘 뒤 끝난 켜기의 샌드박스를 다시 내리지 못했습니다: {reason}", ctx.id);
                }
                ctx.pending.lock().unwrap_or_else(std::sync::PoisonError::into_inner).retain(|(at, _, _)| *at != token);
            });
        }
        if let Err(reason) = &result {
            eprintln!("[b-studio] 세션 {}의 샌드박스를 내리지 못했습니다(멈추기는 이어 갑니다): {reason}", self.id);
        }
        result
    }

    /// 내리는 호출 하나. 상한을 넘으면 자식을 죽이고(Future를 버린다) 실패로 센다. 실패 글에는 docker의 출력을 싣지 않는다(Node도 이 오류를 삼킨다)
    async fn destroy_once(&self) -> Result<(), String> {
        match tokio::time::timeout(self.limits.destroy_limit, destroy_created(&self.config, self.boot.base())).await {
            Err(_) => Err(format!("샌드박스를 {}초 안에 내리지 못했습니다", self.limits.destroy_limit.as_secs())),
            Ok(DestroyOutcome::InvalidId) => Err(format!("b-studio가 만든 샌드박스 id가 아닙니다: {}", self.boot.base().id)),
            Ok(DestroyOutcome::Done { down, images, work_dir, assets }) => {
                let mut failed: Vec<&str> = Vec::new();
                if down.is_some() {
                    failed.push("compose down");
                }
                if images.is_some() {
                    failed.push("이미지 지우기");
                }
                if work_dir.is_some() {
                    failed.push("작업 폴더 지우기");
                }
                if assets.is_some() {
                    failed.push("평가 자산 복사본 지우기");
                }
                if failed.is_empty() {
                    Ok(())
                } else {
                    Err(format!("{} 실패", failed.join("·")))
                }
            }
        }
    }

    /// 서비스를 모두 `stopped`로 바꾸고 알린다(사라진 주소로 미리보기를 계속 띄우지 않게 한다). 세션이 표에서 이미 빠졌으면 할 일이 없다
    fn mark_services_stopped(&self) -> Result<(), String> {
        let mut table = locked(&self.shared);
        let Some(entry) = table.entry_mut(&self.id) else { return Ok(()) };
        let names: Vec<String> = match entry.snapshot().prop("services") {
            Some(JsValue::Arr(items)) => items.iter().filter_map(|item| item.prop("name").and_then(JsValue::as_str).map(str::to_owned)).collect(),
            _ => Vec::new(),
        };
        for name in names {
            if let Some(service) = service_mut(entry.snapshot_mut(), &name) {
                service.set("state", JsValue::str("stopped"));
                for key in ["url", "previewUrl", "detail"] {
                    service.remove(key);
                }
            }
            let event = object(vec![("type", Some(JsValue::str("service"))), ("service", Some(JsValue::str(name.clone()))), ("state", Some(JsValue::str("stopped")))]);
            // Node의 `emit`은 기록에 쌓지 못해도 던지지 않는다
            if let Err(reason) = entry.emit_event(&event, iso_now()) {
                eprintln!("[b-studio] 세션 기록에 이벤트를 쌓지 못했습니다 {}: {reason}", self.id);
            }
        }
        Ok(())
    }

    /// 코어가 이 단계 앞에서 상태를 `stopped`로 바꿨다: 거울에 옮기고 알린다(`applyStatus`). 점유 거울도 맞춘다(`mirrorBusy`)
    fn apply_status(&self) -> Result<(), String> {
        let change = self.boot.state().current();
        let busy = self.boot.state().busy();
        let mut table = locked(&self.shared);
        let Some(entry) = table.entry_mut(&self.id) else { return Ok(()) };
        if let Err(reason) = mirror_status(entry, &change) {
            eprintln!("[b-studio] 세션 기록에 이벤트를 쌓지 못했습니다 {}: {reason}", self.id);
        }
        if let JsValue::Obj(snapshot) = entry.snapshot_mut() {
            snapshot.set("running", JsValue::Bool(busy));
            if !busy {
                snapshot.remove("cancelling");
            }
        }
        Ok(())
    }

    /// 중지한 세션에는 재는 것이 없다: 연결 상태를 지우고 알린다. 상태를 바꾼 뒤에 지운다(먼저 지우면 정리하는 동안 화면이 "준비됨"으로 돌아간다)
    fn clear_sandbox_link(&self) -> Result<(), String> {
        let mut table = locked(&self.shared);
        let Some(entry) = table.entry_mut(&self.id) else { return Ok(()) };
        let has_link = entry.snapshot().prop("sandboxLink").is_some_and(JsValue::truthy);
        if has_link {
            if let JsValue::Obj(snapshot) = entry.snapshot_mut() {
                snapshot.remove("sandboxLink");
            }
            let event = object(vec![("type", Some(JsValue::str("sandbox_link")))]);
            if let Err(reason) = entry.emit_event(&event, iso_now()) {
                eprintln!("[b-studio] 세션 기록에 이벤트를 쌓지 못했습니다 {}: {reason}", self.id);
            }
        }
        Ok(())
    }

    /// `flushPersist`: 지금 상태를 저장 파일에 쓰고 끝나기를 기다린다. 쓰지 못해도 던지지 않는다(Node의 `flush()`는 던지지 않고 로그만 남긴다)
    async fn flush_persist(&self) -> Result<(), String> {
        let (boot, shared, id) = (self.boot.clone(), self.shared.clone(), self.id.clone());
        match tokio::task::spawn_blocking(move || boot.persist_now(&shared, &id, TempName::Random)).await {
            Ok(Ok(())) => {}
            Ok(Err(reason)) => eprintln!("[b-studio] 멈춘 세션 {}를 저장하지 못했습니다: {reason}", self.id),
            Err(error) => eprintln!("[b-studio] 멈춘 세션 {}의 저장 작업이 중단됐습니다: {error}", self.id),
        }
        Ok(())
    }
}

impl EngineApp {
    /// `stopSession(id)`. 이 프로세스가 만든(켜기 값을 쥔) 세션만 다룬다
    pub(super) async fn stop_live(self: &Arc<Self>, shared: &Shared, id: &str) -> StopResult {
        let boot = match locked(shared).get(id).and_then(|entry| entry.live_boot()) {
            Some(boot) => boot,
            None => return StopResult::NotLive,
        };
        // 아무것도 바꾸기 전에 설정을 읽는다: Node와 같은 자리를 가리킨다고 확신할 수 없으면 모른다
        let config = match self.sandbox_config() {
            Ok(config) => config,
            Err(reason) => return StopResult::Unknown(format!("샌드박스 설정을 Node와 같게 읽지 못해 멈추지 않았습니다: {reason}")),
        };
        if config.cleanup.terminal_mode.is_none() {
            return StopResult::Unknown("B_STUDIO_TERMINAL이 container, host 중 하나가 아니라 세션 터미널을 정리하는 방식을 알 수 없어 멈추지 않았습니다".to_owned());
        }
        let snapshot_text = || locked(shared).snapshot(id).map(super::json_out::stringify);
        match boot.state().begin_stop() {
            BeginStop::AlreadyStopped => snapshot_text().map_or(StopResult::NotLive, StopResult::Snapshot),
            BeginStop::Joined => match boot.state().join_stop().await {
                Ok(()) => snapshot_text().map_or(StopResult::NotLive, StopResult::Snapshot),
                Err(failure) => StopResult::Failed { status: 500, message: failure.message },
            },
            BeginStop::Started => {
                // 이 줄부터 작업을 띄울 때까지 `await`가 없다: 이 Future가 버려져도 "멈추는 중"으로 남지 않는다
                boot.cancel();
                if let Some(entry) = locked(shared).entry_mut(id) {
                    // 켜 둔 확인 선언 변경 허용은 멈추면 지운다(N2, ADR-215)
                    if let JsValue::Obj(snapshot) = entry.snapshot_mut() {
                        snapshot.remove("allowCheckChangesNext");
                    }
                }
                let ctx = Arc::new(StopCtx { shared: shared.clone(), id: id.to_owned(), boot: boot.clone(), config, limits: self.stop_limits(), panic_step: self.take_stop_panic(), pending: self.pending_down() });
                let task = tokio::spawn(run_steps(ctx));
                match task.await {
                    Ok(Ok(())) => snapshot_text().map_or(StopResult::NotLive, StopResult::Snapshot),
                    Ok(Err(failure)) => StopResult::Failed { status: 500, message: failure.message },
                    Err(error) => StopResult::Failed { status: 500, message: format!("멈추는 중 서버 내부 오류가 났습니다: {error}") },
                }
            }
        }
    }
}

/// 수명 코어의 단계 순서대로 부른다. 단계의 패닉은 그 단계의 실패로 센다
async fn run_steps(ctx: Arc<StopCtx>) -> bstudio_session::status::StopOutcome {
    let core = ctx.boot.clone();
    core.state()
        .run_stop(|name| {
            let ctx = ctx.clone();
            async move {
                match CatchPanic::new(ctx.step(name)).await {
                    Ok(result) => result,
                    Err(()) => Err(format!("멈추는 중 서버 내부 오류가 났습니다(서버 로그): {name}")),
                }
            }
        })
        .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use bstudio_session::status::STOP_STEPS;

    /// 수명 코어가 단계를 더하거나 이름을 바꾸면 이 엔진이 모르는 채 빈 단계가 되지 않는다: 코어의 모든 단계가 둘 중 하나로 분류돼 있어야 한다
    #[test]
    fn 코어의_모든_멈추기_단계는_하는_단계나_빈_단계로_분류돼_있다() {
        for step in STOP_STEPS.iter() {
            let classified = NO_TARGET.contains(&step.name) || DONE_HERE.contains(&step.name);
            assert!(classified, "분류하지 않은 멈추기 단계: {}", step.name);
        }
        for name in NO_TARGET.iter().chain(DONE_HERE.iter()) {
            assert!(STOP_STEPS.iter().any(|step| step.name == *name), "코어에 없는 단계: {name}");
        }
        assert_eq!(STOP_STEPS.len(), NO_TARGET.len() + DONE_HERE.len());
    }
}
