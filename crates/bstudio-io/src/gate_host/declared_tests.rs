//! 게이트 호스트의 선언한 시험 콜백(H6c-2a, ADR-313)의 단위·경계 시험. TS와 견주는 차등 시험은 `tests/gate_host_vectors.rs`다.
//! 훅에 요청을 직접 넣거나(`ask`) 호스트의 `check()`를 끝까지 돌려 응답·게이트 상태·효과 호출을 본다. 임시 폴더만 쓴다. docker·git·모델·네트워크를 쓰지 않는다.

use std::collections::HashMap;
use std::fs;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bstudio_guard::js_json::{self, JsValue};
use bstudio_guard::test_run::{clear_test_reports_command, report_roots_for_includes};

use super::declared::EXEC_OUTPUT_CAP;
use crate::gate_host::{AbortKind, ExecOutput, GateEffects, GateHost, GateHostOptions, GateOutcome, GateRunError, GateSignals, SandboxFailure, SandboxFuture, ServiceUsage};
use crate::gate_state::{Gate, GateOptions};
use crate::readiness_io::StrayReport;
use crate::workspace_state::Workspace;

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// 대본대로 답하는 가짜 샌드박스
struct Fx {
    events: Mutex<Vec<JsValue>>,
    /// `서비스 명령(공백으로 이음)` → 결과. 없으면 종료 코드 0·빈 출력
    exec: Mutex<HashMap<String, Result<ExecOutput, SandboxFailure>>>,
    exec_calls: Mutex<Vec<(String, Vec<String>)>>,
    exec_hang: AtomicBool,
    exec_missing: AtomicBool,
    stats: Mutex<Result<Vec<ServiceUsage>, SandboxFailure>>,
    stats_missing: AtomicBool,
    stats_calls: Mutex<u32>,
    stats_hang: AtomicBool,
    restarts: Mutex<HashMap<String, SandboxFailure>>,
    restart_calls: Mutex<Vec<String>>,
    redact_word: &'static str,
}

impl Fx {
    fn new() -> Self {
        Self {
            events: Mutex::new(Vec::new()),
            exec: Mutex::new(HashMap::new()),
            exec_calls: Mutex::new(Vec::new()),
            exec_hang: AtomicBool::new(false),
            exec_missing: AtomicBool::new(false),
            stats: Mutex::new(Ok(Vec::new())),
            stats_missing: AtomicBool::new(false),
            stats_calls: Mutex::new(0),
            stats_hang: AtomicBool::new(false),
            restarts: Mutex::new(HashMap::new()),
            restart_calls: Mutex::new(Vec::new()),
            redact_word: "SECRET",
        }
    }

    fn script(&self, service: &str, command: &str, result: Result<ExecOutput, SandboxFailure>) {
        lock(&self.exec).insert(format!("{service} {command}"), result);
    }
}

fn output(code: Option<i32>, stdout: &str, stderr: &str) -> ExecOutput {
    ExecOutput { exit_code: code, stdout: stdout.to_owned(), stderr: stderr.to_owned() }
}

impl GateEffects for Fx {
    fn emit(&self, event: &JsValue) -> Result<(), String> {
        lock(&self.events).push(event.clone());
        Ok(())
    }
    fn redact(&self, text: &str) -> String {
        text.replace(self.redact_word, "***")
    }
    fn test_changes(&self) -> crate::gate_host::EffectFuture<Vec<bstudio_guard::test_weakening::Change>> {
        Box::pin(async { Ok(Vec::new()) })
    }
    fn stray_processes(&self, _services: Vec<String>) -> SandboxFuture<Vec<StrayReport>> {
        Box::pin(async { Ok(Vec::new()) })
    }
    fn sync(&self, _files: Vec<String>) -> SandboxFuture<f64> {
        Box::pin(async { Ok(1.0) })
    }
    fn restart(&self, service: String) -> SandboxFuture<()> {
        lock(&self.restart_calls).push(service.clone());
        let failure = lock(&self.restarts).get(&service).cloned();
        Box::pin(async move {
            match failure {
                Some(failure) => Err(failure),
                None => Ok(()),
            }
        })
    }
    fn stats(&self) -> SandboxFuture<Vec<ServiceUsage>> {
        *lock(&self.stats_calls) += 1;
        let result = if self.stats_missing.load(Ordering::SeqCst) { Err(SandboxFailure::missing("서비스 자원 사용 읽기")) } else { lock(&self.stats).clone() };
        let hang = self.stats_hang.load(Ordering::SeqCst);
        Box::pin(async move {
            if hang {
                std::future::pending::<()>().await;
            }
            result
        })
    }
    fn exec(&self, service: String, command: Vec<String>) -> SandboxFuture<ExecOutput> {
        lock(&self.exec_calls).push((service.clone(), command.clone()));
        if self.exec_missing.load(Ordering::SeqCst) {
            return Box::pin(async { Err(SandboxFailure::missing("컨테이너 안 명령 실행")) });
        }
        let result = lock(&self.exec).get(&format!("{service} {}", command.join(" "))).cloned().unwrap_or_else(|| Ok(output(Some(0), "", "")));
        let hang = self.exec_hang.load(Ordering::SeqCst);
        Box::pin(async move {
            if hang {
                std::future::pending::<()>().await;
            }
            result
        })
    }
}

struct W {
    _tmp: tempfile::TempDir,
    gate: Arc<Gate>,
    fx: Arc<Fx>,
    host: GateHost,
    signals: GateSignals,
}

const API: &str = r#"[["api",{"path":"api","template":"fastapi","includes":["shared"]}],["web",{"path":"web","template":"nextjs"}]]"#;
const UNIT: &str = r#"{"name":"unit","service":"api","command":["npm","test"]}"#;

fn parse(text: &str) -> JsValue {
    js_json::parse_native(text).unwrap()
}

async fn world_with(spec: &str, timeout_ms: f64, effects: Option<Arc<Fx>>) -> W {
    let tmp = tempfile::tempdir().unwrap();
    let root = fs::canonicalize(tmp.path()).unwrap();
    let project = parse(&format!(r#"{{"root":{:?},"composePath":"compose.yaml","spec":{spec},"managed":{API}}}"#, root.to_string_lossy()));
    let workspace = Arc::new(Workspace::new(&root));
    let gate = Arc::new(Gate::create(GateOptions { project, workspace, allow_breaking: false, max_verify_attempts: 3, allow_check_changes: false, light: false, recheck: false }).await.unwrap());
    let fx = effects.unwrap_or_else(|| Arc::new(Fx::new()));
    let signals = GateSignals::default();
    let host = GateHost::new(gate.clone(), fx.clone(), GateHostOptions { retry_delay_ms: 1.0, signals: signals.clone(), cwd: root.to_string_lossy().into_owned(), test_timeout_ms: timeout_ms, ..GateHostOptions::default() });
    W { _tmp: tmp, gate, fx, host, signals }
}

async fn world(tests: &str) -> W {
    world_with(&format!(r#"{{"workflow":{{"tests":{tests}}}}}"#), 600_000.0, None).await
}

async fn ask(run: &Arc<crate::gate_host::HookRun>, request: &str) -> JsValue {
    parse(&run.hook()(request.to_owned()).await.expect("훅은 항상 응답한다"))
}

fn is_fatal(value: &JsValue) -> bool {
    matches!(value.prop("fatal"), Some(JsValue::Bool(true)))
}

fn is_ok(value: &JsValue) -> bool {
    matches!(value.prop("ok"), Some(JsValue::Bool(true)))
}

fn message_of(value: &JsValue) -> String {
    value.prop("error").and_then(|error| error.prop("message")).and_then(JsValue::as_str).unwrap_or("<없음>").to_owned()
}

fn flag(value: &JsValue, key: &str) -> bool {
    matches!(value.prop("error").and_then(|error| error.prop(key)), Some(JsValue::Bool(true)))
}

const EXEC_UNIT: &str = r#"{"op":"declaredExec","service":"api","command":["npm","test"]}"#;

fn track(w: &W) {
    w.gate.workspace().track_external_changes(&["api/a.py".to_owned()]).unwrap();
}

// ── declaredBegin ───────────────────────────────────────────────────────

#[tokio::test]
async fn tests만_있으면_계획을_답한다() {
    let w = world(&format!(r#"[{UNIT},{{"name":"e2e","service":"web","command":["pnpm","e2e"],"maxAttempts":2}}]"#)).await;
    let answer = ask(&w.host.hook_run(), r#"{"op":"declaredBegin"}"#).await;
    let expected = r#"{"ok":true,"pages":[],"pageChecks":[],"auto":null,"tests":[{"name":"unit","service":"api","command":["npm","test"]},{"name":"e2e","service":"web","command":["pnpm","e2e"],"maxAttempts":2}],"concurrency":[],"loads":[],"property":[]}"#;
    assert_eq!(answer, parse(expected));
}

#[tokio::test]
async fn 다른_선언이_하나라도_섞이면_fatal이다() {
    for other in [r#""pageChecks":[{"service":"web","path":"/","mode":"http"}]"#, r#""concurrencyChecks":[{"name":"c"}]"#, r#""loadChecks":[{"name":"l"}]"#, r#""autoPageChecks":{"service":"web","mode":"http"}"#] {
        let w = world_with(&format!(r#"{{"workflow":{{"tests":[{UNIT}],{other}}}}}"#), 600_000.0, None).await;
        let run = w.host.hook_run();
        assert!(is_fatal(&ask(&run, r#"{"op":"declaredBegin"}"#).await), "{other}");
        assert!(matches!(run.first_error(), Some(GateRunError::Hook(_))), "{other}");
    }
}

#[tokio::test]
async fn 계약을_선언한_서비스가_있으면_tests만_있어도_fatal이다() {
    let w = world(&format!("[{UNIT}]")).await;
    w.gate.with_state(|state| state.project = parse(&format!(r#"{{"root":"/x","spec":{{"workflow":{{"tests":[{UNIT}]}}}},"managed":[["api",{{"path":"api","contract":{{"extract":"/d"}}}}]]}}"#)));
    let run = w.host.hook_run();
    assert!(is_fatal(&ask(&run, r#"{"op":"declaredBegin"}"#).await));
    assert!(matches!(run.first_error(), Some(GateRunError::Hook(message)) if message.contains("계약")));
    assert!(is_fatal(&ask(&run, EXEC_UNIT).await), "계약 선언이 있는데 시험을 돌렸다");
}

#[tokio::test]
async fn 모르는_모양의_시험은_빈_계획이_아니라_fatal이다() {
    for tests in [
        r#"{}"#,
        r#""unit""#,
        r#"[5]"#,
        r#"[{"name":"u","service":"api"}]"#,
        r#"[{"name":"u","command":["a"]}]"#,
        r#"[{"service":"api","command":["a"]}]"#,
        r#"[{"name":7,"service":"api","command":["a"]}]"#,
        r#"[{"name":"u","service":"api","command":"npm test"}]"#,
        r#"[{"name":"u","service":"api","command":["a",1]}]"#,
        r#"[{"name":"u","service":"api","command":[]}]"#,
        r#"[{"name":"u","service":"api","command":["a"],"maxAttempts":"2"}]"#,
    ] {
        let w = world("[]").await;
        w.gate.with_state(|state| state.project = parse(&format!(r#"{{"root":"/x","spec":{{"workflow":{{"tests":{tests}}}}},"managed":[]}}"#)));
        assert!(is_fatal(&ask(&w.host.hook_run(), r#"{"op":"declaredBegin"}"#).await), "{tests}");
    }
}

#[tokio::test]
async fn 계획은_부를_때의_프로젝트를_읽는다() {
    let w = world(&format!("[{UNIT}]")).await;
    let run = w.host.hook_run();
    assert!(is_ok(&ask(&run, r#"{"op":"declaredBegin"}"#).await));
    w.gate.with_state(|state| state.project = parse(r#"{"root":"/x","spec":{"workflow":{"tests":[{"name":"other","service":"web","command":["x"]}],"pageChecks":[{"service":"web","path":"/"}]}},"managed":[]}"#));
    assert!(is_fatal(&ask(&run, r#"{"op":"declaredBegin"}"#).await), "생성 때의 값을 읽었다");
}

// ── declaredExec ────────────────────────────────────────────────────────

#[tokio::test]
async fn 시험_실행은_선언한_서비스와_명령일_때만_효과를_부른다() {
    let w = world(&format!("[{UNIT}]")).await;
    w.fx.script("api", "npm test", Ok(output(Some(0), "통과", "경고")));
    let run = w.host.hook_run();
    let answer = ask(&run, EXEC_UNIT).await;
    assert_eq!(answer, parse(r#"{"ok":true,"exitCode":0,"stdout":"통과","stderr":"경고"}"#));
    assert_eq!(*lock(&w.fx.exec_calls), vec![("api".to_owned(), vec!["npm".to_owned(), "test".to_owned()])]);
    // 선언하지 않은 명령·서비스·모양은 효과를 부르지 않고 fatal이다
    for request in [
        r#"{"op":"declaredExec","service":"api","command":["rm","-rf","/"]}"#,
        r#"{"op":"declaredExec","service":"web","command":["npm","test"]}"#,
        r#"{"op":"declaredExec","service":"api","command":["npm"]}"#,
        r#"{"op":"declaredExec","service":"api","command":["npm","test","x"]}"#,
        r#"{"op":"declaredExec","service":"api","command":"npm test"}"#,
        r#"{"op":"declaredExec","service":7,"command":["npm","test"]}"#,
        r#"{"op":"declaredExec","command":["npm","test"]}"#,
        r#"{"op":"declaredExec","service":"api"}"#,
    ] {
        assert!(is_fatal(&ask(&w.host.hook_run(), request).await), "{request}");
    }
    assert_eq!(lock(&w.fx.exec_calls).len(), 1, "선언하지 않은 요청이 효과까지 갔다");
}

#[tokio::test]
async fn 선언은_부를_때의_프로젝트에서_읽는다() {
    let w = world(&format!("[{UNIT}]")).await;
    let run = w.host.hook_run();
    w.gate.with_state(|state| state.project = parse(r#"{"root":"/x","spec":{"workflow":{"tests":[{"name":"u","service":"web","command":["pnpm","e2e"]}]}},"managed":[]}"#));
    assert!(is_fatal(&ask(&run, EXEC_UNIT).await), "옛 선언의 시험을 돌렸다");
    assert!(is_ok(&ask(&run, r#"{"op":"declaredExec","service":"web","command":["pnpm","e2e"]}"#).await));
}

#[tokio::test]
async fn 종료_코드를_읽지_못하면_exitCode를_담지_않는다() {
    let w = world(&format!("[{UNIT}]")).await;
    w.fx.script("api", "npm test", Ok(output(None, "", "")));
    let answer = ask(&w.host.hook_run(), EXEC_UNIT).await;
    assert!(is_ok(&answer));
    assert!(answer.prop("exitCode").is_none(), "{answer:?}");
}

#[tokio::test]
async fn 효과_오류는_값이고_가려서_내보내며_이어져_있지_않으면_fatal이다() {
    let w = world(&format!("[{UNIT}]")).await;
    w.fx.script("api", "npm test", Err(SandboxFailure::platform("도커 SECRET 끊김")));
    let answer = ask(&w.host.hook_run(), EXEC_UNIT).await;
    assert_eq!(answer.prop("ok"), Some(&JsValue::Bool(false)));
    assert_eq!(message_of(&answer), "도커 *** 끊김");
    assert!(flag(&answer, "platform"));
    let w = world(&format!("[{UNIT}]")).await;
    w.fx.exec_missing.store(true, Ordering::SeqCst);
    let run = w.host.hook_run();
    assert!(is_fatal(&ask(&run, EXEC_UNIT).await));
    assert!(matches!(run.first_error(), Some(GateRunError::Hook(message)) if message.contains("이어져 있지 않습니다")));
}

#[tokio::test]
async fn 출력은_가린_뒤_자른다() {
    let w = world(&format!("[{UNIT}]")).await;
    // 자르는 경계가 SECRET 한가운데에 걸린다: 자른 뒤에 가리면 `RET…`이 남는다
    let stdout = format!("{}SECRET{}", "x".repeat(10), "y".repeat(EXEC_OUTPUT_CAP - 3));
    w.fx.script("api", "npm test", Ok(output(Some(1), &stdout, "")));
    let answer = ask(&w.host.hook_run(), EXEC_UNIT).await;
    let text = answer.prop("stdout").and_then(JsValue::as_str).unwrap().to_owned();
    assert!(!text.contains("SECRET") && !text.contains("RET"), "가리지 못한 조각이 남았다: {}", &text[..20]);
    assert_eq!(text.chars().count(), EXEC_OUTPUT_CAP);
    assert!(text.ends_with('y'));
}

#[tokio::test]
async fn 시간_상한을_넘기면_실패다() {
    let w = world_with(&format!(r#"{{"workflow":{{"tests":[{UNIT}]}}}}"#), 30.0, None).await;
    w.fx.exec_hang.store(true, Ordering::SeqCst);
    let run = w.host.hook_run();
    let answer = ask(&run, EXEC_UNIT).await;
    assert_eq!(answer.prop("ok"), Some(&JsValue::Bool(false)), "{answer:?}");
    assert!(message_of(&answer).contains("안에 끝나지"), "{}", message_of(&answer));
    assert!(!flag(&answer, "platform"));
    assert!(run.first_error().is_none());
}

#[tokio::test]
async fn 세_신호는_시작_전에도_긴_실행_중에도_먹힌다() {
    let cancels: [fn(&GateSignals); 3] = [|s| s.session_stop.cancel(), |s| s.run_cancel.cancel(), |s| s.turn_deadline.cancel()];
    for cancel in cancels {
        // 이미 선 신호: 효과를 시작하지 않는다
        let w = world(&format!("[{UNIT}]")).await;
        cancel(&w.signals);
        let answer = ask(&w.host.hook_run(), EXEC_UNIT).await;
        assert_eq!(answer.prop("ok"), Some(&JsValue::Bool(false)));
        assert!(lock(&w.fx.exec_calls).is_empty());
        // 긴 실행 중에 선다
        let w = world(&format!("[{UNIT}]")).await;
        w.fx.exec_hang.store(true, Ordering::SeqCst);
        let run = w.host.hook_run();
        let signals = w.signals.clone();
        let (answer, ()) = tokio::join!(ask(&run, EXEC_UNIT), async move {
            tokio::time::sleep(Duration::from_millis(30)).await;
            cancel(&signals);
        });
        assert_eq!(answer.prop("ok"), Some(&JsValue::Bool(false)), "{answer:?}");
        assert!(!is_fatal(&answer));
        assert_eq!(lock(&w.fx.exec_calls).len(), 1);
    }
}

// ── declaredClearReports ────────────────────────────────────────────────

#[tokio::test]
async fn 보고서_비우기는_선언한_서비스의_includes로_만든_명령을_돌린다() {
    let w = world(&format!("[{UNIT}]")).await;
    let answer = ask(&w.host.hook_run(), r#"{"op":"declaredClearReports","service":"api"}"#).await;
    assert!(is_ok(&answer));
    let expected = clear_test_reports_command(&report_roots_for_includes(&["shared".to_owned()], "/workspace"));
    assert_eq!(*lock(&w.fx.exec_calls), vec![("api".to_owned(), expected)]);
}

#[tokio::test]
async fn 보고서_비우기는_managed에_없는_서비스는_건너뛰고_선언하지_않은_서비스는_fatal이다() {
    let w = world(r#"[{"name":"u","service":"ghost","command":["x"]}]"#).await;
    let answer = ask(&w.host.hook_run(), r#"{"op":"declaredClearReports","service":"ghost"}"#).await;
    assert!(is_ok(&answer));
    assert!(lock(&w.fx.exec_calls).is_empty());
    assert!(is_fatal(&ask(&w.host.hook_run(), r#"{"op":"declaredClearReports","service":"api"}"#).await));
    assert!(is_fatal(&ask(&w.host.hook_run(), r#"{"op":"declaredClearReports"}"#).await));
}

#[tokio::test]
async fn 보고서_비우기_실패는_값이고_이어져_있지_않으면_fatal이다() {
    let w = world(&format!("[{UNIT}]")).await;
    let command = clear_test_reports_command(&report_roots_for_includes(&["shared".to_owned()], "/workspace")).join(" ");
    w.fx.script("api", &command, Err(SandboxFailure::new("지우지 못함")));
    let answer = ask(&w.host.hook_run(), r#"{"op":"declaredClearReports","service":"api"}"#).await;
    assert_eq!(answer.prop("ok"), Some(&JsValue::Bool(false)));
    let w = world(&format!("[{UNIT}]")).await;
    w.fx.exec_missing.store(true, Ordering::SeqCst);
    assert!(is_fatal(&ask(&w.host.hook_run(), r#"{"op":"declaredClearReports","service":"api"}"#).await));
}

// ── declaredStats·declaredRestart ───────────────────────────────────────

#[tokio::test]
async fn 사용량은_서비스_이름과_한도를_답한다() {
    let w = world(&format!("[{UNIT}]")).await;
    *lock(&w.fx.stats) = Ok(vec![ServiceUsage { service: "api".to_owned(), oom_killed: true, memory_limit_bytes: Some(536_870_912.0) }, ServiceUsage { service: "web".to_owned(), oom_killed: false, memory_limit_bytes: None }]);
    let answer = ask(&w.host.hook_run(), r#"{"op":"declaredStats"}"#).await;
    assert_eq!(answer, parse(r#"{"ok":true,"usage":[{"service":"api","oomKilled":true,"memoryLimitBytes":536870912},{"service":"web","oomKilled":false}]}"#));
}

#[tokio::test]
async fn 사용량_오류는_값이고_이어져_있지_않으면_fatal이다() {
    let w = world(&format!("[{UNIT}]")).await;
    *lock(&w.fx.stats) = Err(SandboxFailure::new("통계 SECRET 실패"));
    let answer = ask(&w.host.hook_run(), r#"{"op":"declaredStats"}"#).await;
    assert_eq!(answer.prop("ok"), Some(&JsValue::Bool(false)));
    assert_eq!(message_of(&answer), "통계 *** 실패");
    w.fx.stats_missing.store(true, Ordering::SeqCst);
    assert!(is_fatal(&ask(&w.host.hook_run(), r#"{"op":"declaredStats"}"#).await));
}

#[tokio::test]
async fn 사용량도_세_신호가_먹힌다() {
    let cancels: [fn(&GateSignals); 3] = [|s| s.session_stop.cancel(), |s| s.run_cancel.cancel(), |s| s.turn_deadline.cancel()];
    for cancel in cancels {
        let w = world(&format!("[{UNIT}]")).await;
        cancel(&w.signals);
        let answer = ask(&w.host.hook_run(), r#"{"op":"declaredStats"}"#).await;
        assert_eq!(answer.prop("ok"), Some(&JsValue::Bool(false)), "{answer:?}");
        assert_eq!(*lock(&w.fx.stats_calls), 0, "이미 선 신호인데 효과를 시작했다");
        let w = world(&format!("[{UNIT}]")).await;
        w.fx.stats_hang.store(true, Ordering::SeqCst);
        let run = w.host.hook_run();
        let signals = w.signals.clone();
        let (answer, ()) = tokio::join!(ask(&run, r#"{"op":"declaredStats"}"#), async move {
            tokio::time::sleep(Duration::from_millis(30)).await;
            cancel(&signals);
        });
        assert_eq!(answer.prop("ok"), Some(&JsValue::Bool(false)), "{answer:?}");
    }
}

#[tokio::test]
async fn 다시_띄우기는_선언한_시험의_서비스만_한다() {
    let w = world(&format!("[{UNIT}]")).await;
    assert!(is_ok(&ask(&w.host.hook_run(), r#"{"op":"declaredRestart","service":"api"}"#).await));
    assert_eq!(*lock(&w.fx.restart_calls), vec!["api".to_owned()]);
    assert!(is_fatal(&ask(&w.host.hook_run(), r#"{"op":"declaredRestart","service":"web"}"#).await));
    assert!(is_fatal(&ask(&w.host.hook_run(), r#"{"op":"declaredRestart"}"#).await));
    assert_eq!(lock(&w.fx.restart_calls).len(), 1);
    lock(&w.fx.restarts).insert("api".to_owned(), SandboxFailure::platform("도커 끊김"));
    let answer = ask(&w.host.hook_run(), r#"{"op":"declaredRestart","service":"api"}"#).await;
    assert_eq!(answer.prop("ok"), Some(&JsValue::Bool(false)));
    assert!(flag(&answer, "platform"));
}

// ── 순수 계산 ───────────────────────────────────────────────────────────

#[tokio::test]
async fn 가리기는_효과의_가리기를_거친다() {
    let w = world("[]").await;
    let run = w.host.hook_run();
    assert_eq!(ask(&run, r#"{"op":"declaredRedact","text":"a SECRET b","rethrow":false}"#).await, parse(r#"{"ok":true,"text":"a *** b"}"#));
    assert!(is_fatal(&ask(&run, r#"{"op":"declaredRedact","text":5}"#).await));
    assert!(is_fatal(&ask(&run, r#"{"op":"declaredRedact"}"#).await));
}

#[tokio::test]
async fn 페이지_데이터는_이름마다_빈_항목을_답한다() {
    let w = world("[]").await;
    let run = w.host.hook_run();
    assert_eq!(ask(&run, r#"{"op":"declaredPageData","names":["unit","e2e"]}"#).await, parse(r#"{"ok":true,"items":[{"blocked":[],"warnings":[]},{"blocked":[],"warnings":[]}]}"#));
    assert_eq!(ask(&run, r#"{"op":"declaredPageData","names":[]}"#).await, parse(r#"{"ok":true,"items":[]}"#));
    assert!(is_fatal(&ask(&run, r#"{"op":"declaredPageData","names":"unit"}"#).await));
    assert!(is_fatal(&ask(&run, r#"{"op":"declaredPageData","names":[1]}"#).await));
}

#[tokio::test]
async fn 그래프_오류는_받은_글로_check를_닫는다() {
    let w = world("[]").await;
    let run = w.host.hook_run();
    assert!(is_fatal(&ask(&run, r#"{"op":"declaredThrowGraphError","message":"task id가 중복됩니다"}"#).await));
    assert_eq!(run.first_error(), Some(GateRunError::Hook("task id가 중복됩니다".to_owned())));
    let run = w.host.hook_run();
    assert!(is_fatal(&ask(&run, r#"{"op":"declaredThrowGraphError"}"#).await));
    assert!(run.first_error().is_some());
}

#[tokio::test]
async fn 기준_라벨은_모름으로_답한다() {
    let w = world(&format!("[{UNIT}]")).await;
    let answer = ask(&w.host.hook_run(), r#"{"op":"declaredBaseline","service":"api","command":["npm","test"]}"#).await;
    assert_eq!(answer, parse(r#"{"ok":true,"label":"unknown","reason":"no-baseline"}"#));
    assert!(lock(&w.fx.exec_calls).is_empty(), "기준 라벨이 컨테이너에서 명령을 돌렸다");
    assert!(is_fatal(&ask(&w.host.hook_run(), r#"{"op":"declaredBaseline","service":"api","command":["rm"]}"#).await));
}

#[tokio::test]
async fn 이번_조각이_답하지_않는_선언_콜백은_모두_fatal이다() {
    let w = world(&format!("[{UNIT}]")).await;
    for op in ["declaredEndpoint", "declaredResolveUrl", "declaredRequest", "declaredPageFetch", "declaredServiceUrl", "declaredBrowserRun", "declaredWarn", "declaredAutoReady", "declaredLoadSupported", "declaredRunLoad", "declaredNope"] {
        assert!(is_fatal(&ask(&w.host.hook_run(), &format!(r#"{{"op":"{op}"}}"#)).await), "{op}");
    }
}

// ── check() 끝까지 ──────────────────────────────────────────────────────

fn feedback(outcome: &Result<GateOutcome, GateRunError>) -> String {
    match outcome {
        Ok(GateOutcome::Retry { feedback }) => feedback.clone(),
        other => panic!("재시도여야 한다: {other:?}"),
    }
}

#[tokio::test]
async fn 시험이_통과하면_통과한다() {
    let w = world(&format!("[{UNIT}]")).await;
    track(&w);
    assert_eq!(w.host.check().await, Ok(GateOutcome::Pass));
    assert_eq!(lock(&w.fx.exec_calls).len(), 2, "보고서 비우기와 시험");
    assert!(w.gate.snapshot().passed_stages.iter().any(|stage| stage == "test"));
}

#[tokio::test]
async fn 시험이_실패하면_재시도이고_기준은_모름이다() {
    let w = world(&format!("[{UNIT}]")).await;
    w.fx.script("api", "npm test", Ok(output(Some(1), "", "expected 1 got 2")));
    track(&w);
    let text = feedback(&w.host.check().await);
    assert!(text.contains("종료 코드 1") && text.contains("expected 1 got 2"), "{text}");
    assert!(text.contains("변경 전 결과 모름"), "{text}");
    assert!(!w.gate.snapshot().passed_stages.iter().any(|stage| stage == "test"));
}

#[tokio::test]
async fn 종료_코드를_읽지_못하거나_효과가_실패하면_통과가_아니다() {
    for result in [Ok(output(None, "ok", "")), Err(SandboxFailure::new("컨테이너가 없습니다"))] {
        let w = world(&format!("[{UNIT}]")).await;
        w.fx.script("api", "npm test", result);
        track(&w);
        let outcome = w.host.check().await;
        assert!(matches!(outcome, Ok(GateOutcome::Retry { .. })), "{outcome:?}");
    }
}

#[tokio::test]
async fn 시간_초과는_통과가_아니다() {
    let w = world_with(&format!(r#"{{"workflow":{{"tests":[{UNIT}]}}}}"#), 30.0, None).await;
    track(&w);
    // 보고서 비우기는 끝나고 시험만 끝나지 않는다
    let command = clear_test_reports_command(&report_roots_for_includes(&["shared".to_owned()], "/workspace")).join(" ");
    w.fx.script("api", &command, Ok(output(Some(0), "", "")));
    w.fx.exec_hang.store(true, Ordering::SeqCst);
    let outcome = w.host.check().await;
    assert!(matches!(outcome, Ok(GateOutcome::Retry { .. })), "{outcome:?}");
    assert!(!w.gate.snapshot().passed_stages.iter().any(|stage| stage == "test"));
}

#[tokio::test]
async fn 시험_여럿_가운데_하나만_실패해도_통과가_아니다() {
    let w = world(&format!(r#"[{UNIT},{{"name":"e2e","service":"web","command":["pnpm","e2e"]}}]"#)).await;
    w.fx.script("web", "pnpm e2e", Ok(output(Some(2), "", "화면 시험 실패")));
    track(&w);
    let text = feedback(&w.host.check().await);
    assert!(text.contains("e2e") && text.contains("화면 시험 실패"), "{text}");
    assert!(!w.gate.snapshot().passed_stages.iter().any(|stage| stage == "test"));
}

#[tokio::test]
async fn 메모리_한도로_죽었으면_서비스를_되살리고_환경_문제로_적는다() {
    let w = world(&format!("[{UNIT}]")).await;
    w.fx.script("api", "npm test", Ok(output(Some(137), "", "Killed")));
    *lock(&w.fx.stats) = Ok(vec![ServiceUsage { service: "api".to_owned(), oom_killed: true, memory_limit_bytes: Some(536_870_912.0) }]);
    track(&w);
    let text = feedback(&w.host.check().await);
    assert!(text.contains("환경 문제") && text.contains("메모리 한도"), "{text}");
    assert!(lock(&w.fx.restart_calls).contains(&"api".to_owned()));
}

#[tokio::test]
async fn maxAttempts만큼_다시_돌린다() {
    let w = world(r#"[{"name":"flaky","service":"api","command":["npm","test"],"maxAttempts":3}]"#).await;
    w.fx.script("api", "npm test", Ok(output(Some(1), "", "실패")));
    track(&w);
    feedback(&w.host.check().await);
    let tests = lock(&w.fx.exec_calls).iter().filter(|(_, command)| command == &vec!["npm".to_owned(), "test".to_owned()]).count();
    assert_eq!(tests, 3);
}

#[tokio::test]
async fn 시험을_돌릴_곳을_꽂지_않으면_통과가_아니라_Err다() {
    let w = world(&format!("[{UNIT}]")).await;
    w.fx.exec_missing.store(true, Ordering::SeqCst);
    track(&w);
    match w.host.check().await {
        Err(GateRunError::Hook(message)) => assert!(message.contains("이어져 있지 않습니다"), "{message}"),
        other => panic!("{other:?}"),
    }
    assert_eq!(w.gate.last_outcome(), None);
}

#[tokio::test]
async fn 다른_선언이_섞인_프로젝트는_check가_Err다() {
    let w = world_with(&format!(r#"{{"workflow":{{"tests":[{UNIT}],"pageChecks":[{{"service":"web","path":"/","mode":"http"}}]}}}}"#), 600_000.0, None).await;
    track(&w);
    assert!(matches!(w.host.check().await, Err(GateRunError::Hook(_))));
    assert!(lock(&w.fx.exec_calls).is_empty());
}

#[tokio::test]
async fn 긴_실행_중에_신호가_서면_Aborted로_닫는다() {
    let cancels: [(AbortKind, fn(&GateSignals)); 3] = [(AbortKind::SessionStop, |s| s.session_stop.cancel()), (AbortKind::RunCancel, |s| s.run_cancel.cancel()), (AbortKind::TurnDeadline, |s| s.turn_deadline.cancel())];
    for (kind, cancel) in cancels {
        let w = world(&format!("[{UNIT}]")).await;
        w.fx.exec_hang.store(true, Ordering::SeqCst);
        track(&w);
        let signals = w.signals.clone();
        let (outcome, ()) = tokio::join!(w.host.check(), async move {
            tokio::time::sleep(Duration::from_millis(40)).await;
            cancel(&signals);
        });
        assert_eq!(outcome, Err(GateRunError::Aborted(kind)));
        assert_eq!(w.gate.last_outcome(), None);
    }
}
