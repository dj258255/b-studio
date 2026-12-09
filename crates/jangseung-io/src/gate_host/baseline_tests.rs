//! 변경 전 기준 라벨(`declaredBaseline`, H6c-2b, ADR-315)의 단위·경계 시험. TS와 견주는 차등 시험은 `tests/gate_host_vectors.rs`다.
//! 훅에 요청을 직접 넣어 응답과 효과 호출을 본다. 임시 폴더만 쓴다. docker·git·모델·네트워크를 쓰지 않는다.

use std::fs;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use jangseung_guard::js_json::{self, JsValue};

use super::baseline::{baseline_input, BASELINE_READY_MARK, BASELINE_SCRIPT};
use crate::checkpoint_changes::{BaselineFile, BaselineReason, BaselineSnapshot, MAX_BASELINE_BYTES, MAX_BASELINE_FILES};
use crate::gate_host::{ExecOutput, GateEffects, GateHost, GateHostOptions, GateSignals, SandboxFailure, SandboxFuture};
use crate::gate_state::{Gate, GateOptions};
use crate::workspace_state::Workspace;

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// 대본대로 답하는 가짜 샌드박스. 기본은 "재료를 읽는 곳도, 표준 입력 exec도 꽂지 않음"이다(`missing`)
struct Fx {
    snapshot: Mutex<Option<Result<BaselineSnapshot, SandboxFailure>>>,
    snapshot_calls: Mutex<u32>,
    snapshot_hang: AtomicBool,
    run: Mutex<Option<Result<ExecOutput, SandboxFailure>>>,
    run_hang: AtomicBool,
    /// 부른 `(service, command, input)`
    runs: Mutex<Vec<(String, Vec<String>, String)>>,
}

impl Fx {
    fn new() -> Self {
        Self { snapshot: Mutex::new(None), snapshot_calls: Mutex::new(0), snapshot_hang: AtomicBool::new(false), run: Mutex::new(None), run_hang: AtomicBool::new(false), runs: Mutex::new(Vec::new()) }
    }
    fn with(snapshot: BaselineSnapshot, run: Result<ExecOutput, SandboxFailure>) -> Arc<Self> {
        let fx = Self::new();
        *lock(&fx.snapshot) = Some(Ok(snapshot));
        *lock(&fx.run) = Some(run);
        Arc::new(fx)
    }
}

impl GateEffects for Fx {
    fn emit(&self, _event: &JsValue) -> Result<(), String> {
        Ok(())
    }
    fn redact(&self, text: &str) -> String {
        text.to_owned()
    }
    fn baseline_snapshot(&self) -> SandboxFuture<BaselineSnapshot> {
        *lock(&self.snapshot_calls) += 1;
        let result = lock(&self.snapshot).clone().unwrap_or_else(|| Err(SandboxFailure::missing("변경 전 나무의 재료 읽기")));
        let hang = self.snapshot_hang.load(Ordering::SeqCst);
        Box::pin(async move {
            if hang {
                std::future::pending::<()>().await;
            }
            result
        })
    }
    fn exec_with_input(&self, service: String, command: Vec<String>, input: String) -> SandboxFuture<ExecOutput> {
        lock(&self.runs).push((service, command, input));
        let result = lock(&self.run).clone().unwrap_or_else(|| Err(SandboxFailure::missing("표준 입력을 넣은 컨테이너 안 명령 실행")));
        let hang = self.run_hang.load(Ordering::SeqCst);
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
    fx: Arc<Fx>,
    host: GateHost,
    signals: GateSignals,
}

const UNIT: &str = r#"{"name":"unit","service":"api","command":["npm","test"]}"#;
const ASK: &str = r#"{"op":"declaredBaseline","service":"api","command":["npm","test"]}"#;

fn parse(text: &str) -> JsValue {
    js_json::parse_native(text).unwrap()
}

async fn world(fx: Arc<Fx>, timeout_ms: f64) -> W {
    let tmp = tempfile::tempdir().unwrap();
    let root = fs::canonicalize(tmp.path()).unwrap();
    let project = parse(&format!(r#"{{"root":{:?},"composePath":"compose.yaml","spec":{{"workflow":{{"tests":[{UNIT}]}}}},"managed":[["api",{{"path":"api","template":"fastapi"}}]]}}"#, root.to_string_lossy()));
    let workspace = Arc::new(Workspace::new(&root));
    let gate = Arc::new(Gate::create(GateOptions { project, workspace, allow_breaking: false, max_verify_attempts: 3, allow_check_changes: false, light: false, recheck: false }).await.unwrap());
    let signals = GateSignals::default();
    let host = GateHost::new(gate, fx.clone(), GateHostOptions { retry_delay_ms: 1.0, signals: signals.clone(), cwd: root.to_string_lossy().into_owned(), test_timeout_ms: timeout_ms, ..GateHostOptions::default() });
    W { _tmp: tmp, fx, host, signals }
}

async fn ask(run: &Arc<crate::gate_host::HookRun>, request: &str) -> JsValue {
    parse(&run.hook()(request.to_owned()).await.expect("훅은 항상 응답한다"))
}

fn label(reason: Option<&str>, label: &str) -> JsValue {
    match reason {
        Some(reason) => parse(&format!(r#"{{"ok":true,"label":"{label}","reason":"{reason}"}}"#)),
        None => parse(&format!(r#"{{"ok":true,"label":"{label}"}}"#)),
    }
}

fn unknown(reason: &str) -> JsValue {
    label(Some(reason), "unknown")
}

fn ran(code: Option<i32>, stdout: &str) -> Result<ExecOutput, SandboxFailure> {
    Ok(ExecOutput { exit_code: code, stdout: stdout.to_owned(), stderr: String::new() })
}

fn marked(code: Option<i32>) -> Result<ExecOutput, SandboxFailure> {
    ran(code, &format!("{BASELINE_READY_MARK}\n테스트 출력\n"))
}

fn one_file() -> BaselineSnapshot {
    BaselineSnapshot::Ok(vec![BaselineFile { path: "api/a.py".to_owned(), content: Some(b"print(0)\n".to_vec()), executable: false }])
}

fn file(path: &str, bytes: Option<usize>) -> BaselineFile {
    BaselineFile { path: path.to_owned(), content: bytes.map(|n| vec![b'x'; n]), executable: false }
}

async fn label_for(snapshot: BaselineSnapshot, run: Result<ExecOutput, SandboxFailure>) -> (JsValue, Arc<Fx>) {
    let w = world(Fx::with(snapshot, run), 600_000.0).await;
    let answer = ask(&w.host.hook_run(), ASK).await;
    (answer, w.fx)
}

#[tokio::test]
async fn 표시를_받고_0이_아닌_코드로_끝나면_변경_전에도_실패다() {
    let (answer, fx) = label_for(one_file(), marked(Some(1))).await;
    assert_eq!(answer, label(None, "before"));
    let runs = lock(&fx.runs);
    assert_eq!(runs.len(), 1);
    let (service, command, input) = &runs[0];
    assert_eq!(service, "api");
    assert_eq!(command.iter().map(String::as_str).collect::<Vec<_>>(), vec!["sh", "-c", BASELINE_SCRIPT, "sh", "npm", "test"]);
    assert_eq!(input, "W - YXBpL2EucHk= cHJpbnQoMCkK\n");
}

#[tokio::test]
async fn 표시를_받고_0으로_끝나면_이번_변경으로_실패다() {
    assert_eq!(label_for(one_file(), marked(Some(0))).await.0, label(None, "now"));
}

#[tokio::test]
async fn 종료_코드_126_127_없음은_모름이다() {
    for code in [Some(126), Some(127), None] {
        assert_eq!(label_for(one_file(), marked(code)).await.0, unknown("setup-failed"), "{code:?}");
    }
    for code in [1, 2, 125, 128, 137, 143, 255, -1] {
        assert_eq!(label_for(one_file(), marked(Some(code))).await.0, label(None, "before"), "{code}");
    }
}

#[tokio::test]
async fn 표시가_정확히_맨_앞_한_줄이_아니면_종료_코드가_무엇이든_모름이다() {
    let mark = BASELINE_READY_MARK;
    for stdout in ["", "\n", mark, &format!("{mark}x\n"), &format!("{mark}\r\n"), &format!(" {mark}\n"), &format!("앞 출력\n{mark}\n"), &mark.to_lowercase(), &format!("{}\n", &mark[..mark.len() - 1])] {
        for code in [Some(0), Some(1), Some(2), None] {
            assert_eq!(label_for(one_file(), ran(code, stdout)).await.0, unknown("setup-failed"), "{stdout:?} {code:?}");
        }
    }
    // 표시 뒤에 오는 출력은 상관없다
    assert_eq!(label_for(one_file(), ran(Some(3), &format!("{BASELINE_READY_MARK}\n"))).await.0, label(None, "before"));
}

#[tokio::test]
async fn 재료가_모름이면_그_사유로_모름이고_명령을_돌리지_않는다() {
    for (reason, code) in [
        (BaselineReason::NoBaseline, "no-baseline"),
        (BaselineReason::TooLarge, "too-large"),
        (BaselineReason::UntrackedChanges, "untracked-changes"),
        (BaselineReason::UnsupportedFile, "unsupported-file"),
        (BaselineReason::SetupFailed, "setup-failed"),
        (BaselineReason::Timeout, "timeout"),
        (BaselineReason::Platform, "platform"),
        (BaselineReason::Aborted, "aborted"),
    ] {
        let (answer, fx) = label_for(BaselineSnapshot::Unknown(reason), marked(Some(1))).await;
        assert_eq!(answer, unknown(code));
        assert!(lock(&fx.runs).is_empty(), "{code}: 재료가 모르는데 명령을 돌렸다");
    }
}

#[tokio::test]
async fn 재료를_읽는_곳이_없거나_읽지_못하면_모름이다() {
    // 효과를 꽂지 않음(기본 구현): TS가 기준 출처가 없을 때와 같다
    let w = world(Arc::new(Fx::new()), 600_000.0).await;
    assert_eq!(ask(&w.host.hook_run(), ASK).await, unknown("no-baseline"));
    assert!(lock(&w.fx.runs).is_empty());
    // 읽다가 실패
    let fx = Fx::new();
    *lock(&fx.snapshot) = Some(Err(SandboxFailure::new("git 실패")));
    *lock(&fx.run) = Some(marked(Some(1)));
    let w = world(Arc::new(fx), 600_000.0).await;
    assert_eq!(ask(&w.host.hook_run(), ASK).await, unknown("setup-failed"));
    assert!(lock(&w.fx.runs).is_empty());
}

#[tokio::test]
async fn 표준_입력_exec를_꽂지_않았거나_실패하면_모름이다() {
    for failure in [SandboxFailure::missing("표준 입력을 넣은 컨테이너 안 명령 실행"), SandboxFailure::new("컨테이너가 없습니다"), SandboxFailure::platform("도커가 응답하지 않습니다")] {
        assert_eq!(label_for(one_file(), Err(failure.clone())).await.0, unknown("platform"), "{failure:?}");
    }
}

#[tokio::test]
async fn 상한을_넘는_재료는_다시_봐서_모름이다() {
    let many = |n: usize| BaselineSnapshot::Ok((0..n).map(|i| file(&format!("f{i}.txt"), Some(0))).collect());
    assert_eq!(label_for(many(MAX_BASELINE_FILES), marked(Some(1))).await.0, label(None, "before"), "200개까지는 된다");
    let (answer, fx) = label_for(many(MAX_BASELINE_FILES + 1), marked(Some(1))).await;
    assert_eq!(answer, unknown("too-large"));
    assert!(lock(&fx.runs).is_empty());
    // 바이트: 256KiB까지는 되고 1바이트 넘으면 모름. 여러 파일의 합이다. 내용이 없는 파일(삭제)은 세지 않는다
    let sized = |sizes: &[Option<usize>]| BaselineSnapshot::Ok(sizes.iter().enumerate().map(|(i, n)| file(&format!("f{i}.txt"), *n)).collect());
    assert_eq!(label_for(sized(&[Some(MAX_BASELINE_BYTES)]), marked(Some(1))).await.0, label(None, "before"));
    assert_eq!(label_for(sized(&[Some(MAX_BASELINE_BYTES), None, None]), marked(Some(1))).await.0, label(None, "before"));
    assert_eq!(label_for(sized(&[Some(MAX_BASELINE_BYTES + 1)]), marked(Some(1))).await.0, unknown("too-large"));
    assert_eq!(label_for(sized(&[Some(MAX_BASELINE_BYTES / 2), Some(MAX_BASELINE_BYTES / 2 + 1)]), marked(Some(1))).await.0, unknown("too-large"));
}

#[tokio::test]
async fn 선언하지_않은_시험의_기준을_묻거나_모양이_틀리면_fatal이고_효과를_부르지_않는다() {
    let w = world(Fx::with(one_file(), marked(Some(1))), 600_000.0).await;
    for request in [
        r#"{"op":"declaredBaseline","service":"api","command":["rm"]}"#,
        r#"{"op":"declaredBaseline","service":"web","command":["npm","test"]}"#,
        r#"{"op":"declaredBaseline","service":"api","command":["npm","test","x"]}"#,
        r#"{"op":"declaredBaseline","service":"api","command":[]}"#,
        r#"{"op":"declaredBaseline","service":"api","command":"npm test"}"#,
        r#"{"op":"declaredBaseline","service":7,"command":["npm","test"]}"#,
        r#"{"op":"declaredBaseline","command":["npm","test"]}"#,
        r#"{"op":"declaredBaseline","service":"api"}"#,
    ] {
        let answer = ask(&w.host.hook_run(), request).await;
        assert!(matches!(answer.prop("fatal"), Some(JsValue::Bool(true))), "{request}");
    }
    assert!(lock(&w.fx.runs).is_empty() && *lock(&w.fx.snapshot_calls) == 0, "선언하지 않은 요청이 효과를 불렀다");
}

#[tokio::test]
async fn 시간_상한을_넘기면_모르고_효과_Future는_버려진다() {
    let fx = Fx::with(one_file(), marked(Some(1)));
    fx.run_hang.store(true, Ordering::SeqCst);
    let w = world(fx, 50.0).await;
    assert_eq!(ask(&w.host.hook_run(), ASK).await, unknown("timeout"));
    assert_eq!(lock(&w.fx.runs).len(), 1);
}

#[tokio::test]
async fn 시험_시간_상한이_0이하거나_유한하지_않으면_돌리지_않고_모름이다() {
    for ms in [0.0, -1.0, f64::NAN, f64::INFINITY] {
        let w = world(Fx::with(one_file(), marked(Some(1))), ms).await;
        assert_eq!(ask(&w.host.hook_run(), ASK).await, unknown("setup-failed"), "{ms}");
        assert!(lock(&w.fx.runs).is_empty(), "{ms}");
    }
}

#[tokio::test]
async fn 세_신호는_미리_서_있으면_효과를_부르지_않고_모름이다() {
    for variant in 0..3 {
        let w = world(Fx::with(one_file(), marked(Some(1))), 600_000.0).await;
        match variant {
            0 => w.signals.session_stop.cancel(),
            1 => w.signals.run_cancel.cancel(),
            _ => w.signals.turn_deadline.cancel(),
        }
        assert_eq!(ask(&w.host.hook_run(), ASK).await, unknown("aborted"), "{variant}");
        assert!(lock(&w.fx.runs).is_empty() && *lock(&w.fx.snapshot_calls) == 0, "{variant}: 신호가 섰는데 효과를 불렀다");
    }
}

#[tokio::test]
async fn 기다리는_동안_신호가_서면_모름이다() {
    for during_snapshot in [false, true] {
        let fx = Fx::with(one_file(), marked(Some(1)));
        if during_snapshot {
            fx.snapshot_hang.store(true, Ordering::SeqCst);
        } else {
            fx.run_hang.store(true, Ordering::SeqCst);
        }
        let w = world(fx, 600_000.0).await;
        let signals = w.signals.clone();
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            signals.run_cancel.cancel();
        });
        assert_eq!(ask(&w.host.hook_run(), ASK).await, unknown("aborted"), "{during_snapshot}");
    }
}

#[tokio::test]
async fn 변경_전에도_실패와_이번_변경으로_실패는_같은_검사_안에서_한_번만_돌리고_모름은_다시_해_본다() {
    let w = world(Fx::with(one_file(), marked(Some(1))), 600_000.0).await;
    let run = w.host.hook_run();
    assert_eq!(ask(&run, ASK).await, label(None, "before"));
    assert_eq!(ask(&run, ASK).await, label(None, "before"));
    assert_eq!(lock(&w.fx.runs).len(), 1, "같은 검사 안에서 두 번 돌렸다");
    // 다음 검사(새 훅)는 다시 돈다
    assert_eq!(ask(&w.host.hook_run(), ASK).await, label(None, "before"));
    assert_eq!(lock(&w.fx.runs).len(), 2);
    // 모름은 기억하지 않는다
    let w = world(Fx::with(one_file(), ran(Some(1), "")), 600_000.0).await;
    let run = w.host.hook_run();
    assert_eq!(ask(&run, ASK).await, unknown("setup-failed"));
    *lock(&w.fx.run) = Some(marked(Some(0)));
    assert_eq!(ask(&run, ASK).await, label(None, "now"));
    assert_eq!(lock(&w.fx.runs).len(), 2);
}

#[test]
fn 표준_입력은_파일마다_한_줄이고_없던_파일은_D_줄이다() {
    let files = [
        BaselineFile { path: "a/b.sh".to_owned(), content: Some(b"echo hi\n".to_vec()), executable: true },
        BaselineFile { path: "새 파일.txt".to_owned(), content: None, executable: true },
        BaselineFile { path: "c".to_owned(), content: Some(Vec::new()), executable: false },
        BaselineFile { path: "bin".to_owned(), content: Some(vec![0, 255, 10]), executable: false },
    ];
    assert_eq!(baseline_input(&files), "W x YS9iLnNo ZWNobyBoaQo=\nD - 7IOIIO2MjOydvC50eHQ= \nW - Yw== \nW - Ymlu AP8K\n");
    assert_eq!(baseline_input(&[]), "");
}

#[test]
fn 스크립트는_복사본_밖을_쓰지_못하게_닫는_자리를_가진다() {
    // 원문 전체는 차등 벡터가 TS 상수와 바이트까지 견준다. 여기서는 닫는 자리가 남아 있는지만 본다
    for needle in ["cp -a \"$W/.\" \"$B/\"", "case \"$rel\" in \"\"|/*|..|../*|*/..|*/../*) exit 73;; esac", "[ -L \"$d\" ] && exit 74", "rm -f \"$f\" || exit 75", "trap 'rm -rf \"$B\"' EXIT", "\"$@\""] {
        assert!(BASELINE_SCRIPT.contains(needle), "{needle}");
    }
    assert!(!BASELINE_SCRIPT.ends_with('\n') && BASELINE_SCRIPT.contains(&format!("printf '%s\\n' {BASELINE_READY_MARK}")));
}
