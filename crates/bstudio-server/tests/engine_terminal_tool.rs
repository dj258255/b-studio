//! 터미널 도구 호출의 판정 순서와 공통 처리(`engine/terminal_tool.rs`, H7b-2, ADR-292, #1636)를 본다. 도구 본체는 옮기지 않았고(모두 거절) 어디에도 잇지 않았다.
//!
//! 층 셋: (1) 순수 판정(`judge_call`)을 진짜 TS(`executeTool`·`dedupeResult`)가 낸 벡터와 견준다. (2) 가짜 호스트·가짜 효과로 순서·줄·최종 판정·이벤트·결과 반복 대체를 본다.
//! (3) 진짜 세션(가짜 docker)에서 처리기(`TerminalHooks::run_tool`)가 Node와 같은 글로 거절하고 통과 갈래가 이벤트를 내는지 본다.
//! 모든 폴더는 임시 폴더다. docker·실제 GitHub·모델·3000번 포트를 쓰지 않는다.
#![allow(dead_code, unused_imports)]
mod common;
use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU16, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bstudio_guard::js as guard_js;
use bstudio_guard::js_json::{self, JsValue};
use bstudio_io::change_tracker::{ChangeTracker, Fingerprinter, PendingFiles, TrackerOptions};
use bstudio_io::container_verify::Cancel;
use bstudio_io::gate_state::{Gate, GateOptions};
use bstudio_io::workspace_state::Workspace;
use bstudio_server::auth::Env;
use bstudio_server::engine::sandbox_boot::{BootOptions, ReadinessOverride};
use bstudio_server::engine::serve::EngineApp;
use bstudio_server::engine::terminal_core::BoxFut;
use bstudio_server::engine::terminal_gateway::{dispatch, GatewayHandlers, PreToolOutcome, HOOK_ROUTES};
use bstudio_server::engine::terminal_pretool::{PreToolEffects, PreToolHost};
use bstudio_server::engine::terminal_service_tool::{assemble, self_check_of, ExecLimits, ExecTarget, SelfCheck, ServiceTools, INFRA_NOTE};
use bstudio_server::engine::terminal_tool::{judge_call, run_terminal_tool, BodyOutcome, NotRunningYet, ToolBody, ToolCtx, ToolDeps, Verdict};
use bstudio_server::engine::terminal_tools::{NOT_LISTED, NOT_RUNNING_YET, SECRET_SESSION};
use bstudio_server::engine::terminal_gateway::ToolOutcome;
use bstudio_server::engine::terminal_prompt::{PromptEffects, PromptHost, UsageSource};
use bstudio_server::engine::terminal_run::{begin_terminal_run, open_terminal_run, ActiveRun, BeginOptions, Begun, EligibilityFacts, RunEffects, RunHost, RunSlot};
use bstudio_server::engine::terminal_verification::{BootFailure, Verification, VerificationError};
use bstudio_server::proxy::{engine_router, serve, AuthGate};
use bstudio_session::outcome::FinishedStatus;
use bstudio_session::status::{SessionState, SessionStatus};
use bstudio_session::terminal::CloseKind;
use bstudio_session::terminal_text::{terminal_read_only_deny, TERMINAL_RUN_CLOSED_DENY, TERMINAL_UNDECIDED_TOOL_DENY, TERMINAL_USAGE_SILENT_DENY, TERMINAL_USAGE_UNREADABLE_DENY};
use common::{raw_request, RawResponse};
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::{oneshot, Notify};

static SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

const TIMEOUT: Duration = Duration::from_secs(30);
const PASS_PHOTO: &str = include_str!("../../../apps/studio/server/baseline/__baselines__/terminal-pass-checkpoint.json");
const BOOT_FAILS_PHOTO: &str = include_str!("../../../apps/studio/server/baseline/__baselines__/terminal-sandbox-boot-fails-denies-write.json");
const POLICY_PHOTO: &str = include_str!("../../../apps/studio/server/baseline/__baselines__/terminal-policy-violation-boot.json");
const READ_ONLY_PHOTO: &str = include_str!("../../../apps/studio/server/baseline/__baselines__/terminal-read-only-denies-writes.json");
const FAKE_DOCKER: &str = include_str!("vectors/boot-fake-docker.sh");

fn guard<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn js(value: &Value) -> JsValue {
    js_json::parse(&value.to_string()).unwrap()
}

// ═════════════════════════ 가짜 호스트·가짜 효과 ═════════════════════════

/// 변경 전 기준 자리를 채우는 값(가짜 읽개·임시 작업 공간)
async fn verified() -> Arc<Verification> {
    let root = PathBuf::from("/nonexistent-h5-pretool");
    let workspace = Arc::new(Workspace::new(&root));
    let pending: PendingFiles = Arc::new(|| Box::pin(async { Ok(Vec::new()) }));
    let fingerprint: Fingerprinter = Arc::new(|_| Box::pin(async { Ok(BTreeMap::new()) }));
    let tracker = Arc::new(ChangeTracker::new(workspace.clone(), pending, TrackerOptions { tolerate_existing: false, fingerprint }));
    let project = js_json::parse_native(&format!(r#"{{"root":{:?},"spec":{{}},"managed":[]}}"#, root.to_string_lossy())).unwrap();
    let gate = Gate::create(GateOptions { project, workspace: workspace.clone(), allow_breaking: false, max_verify_attempts: 3, allow_check_changes: false, light: false, recheck: false }).await.unwrap();
    Arc::new(Verification { workspace, tracker, gate: Arc::new(gate), gate_tests: JsValue::Arr(Vec::new()) })
}

struct FakeHost {
    state: SessionState,
    runs: RunSlot,
    log: Arc<Mutex<Vec<String>>>,
    env: Mutex<HashMap<String, String>>,
    allow_next: AtomicBool,
    next_id: AtomicU64,
    events: Mutex<Vec<Value>>,
    label: Mutex<Option<String>>,
    token_limit: Mutex<Result<Option<f64>, String>>,
    tokens: Mutex<Option<JsValue>>,
    owner: Mutex<Option<String>>,
    kind: Mutex<String>,
    silent: AtomicBool,
    stop: Cancel,
    current: AtomicBool,
    now: AtomicU64,
    /// 시험용: `now_ms`를 이 횟수만큼 더 부르면 한 번 실행하는 일(최종 판정의 읽기 자리를 가리킨다)
    now_hook: Mutex<Option<(usize, Box<dyn Fn() + Send + Sync>)>>,
}

const NOW: u64 = 1_800_000_000_000;

impl FakeHost {
    fn new() -> Arc<Self> {
        Arc::new(FakeHost {
            state: SessionState::new(SessionStatus::Idle).unwrap(),
            runs: RunSlot::default(),
            log: Arc::new(Mutex::new(Vec::new())),
            env: Mutex::new(HashMap::new()),
            allow_next: AtomicBool::new(false),
            next_id: AtomicU64::new(1),
            events: Mutex::new(Vec::new()),
            label: Mutex::new(None),
            token_limit: Mutex::new(Ok(None)),
            tokens: Mutex::new(None),
            owner: Mutex::new(Some("kim".to_owned())),
            kind: Mutex::new("claude".to_owned()),
            silent: AtomicBool::new(false),
            stop: Cancel::default(),
            current: AtomicBool::new(true),
            now: AtomicU64::new(NOW),
            now_hook: Mutex::new(None),
        })
    }
    fn events(&self) -> Vec<Value> {
        guard(&self.events).clone()
    }
    fn log(&self) -> Vec<String> {
        guard(&self.log).clone()
    }
}

impl RunHost for FakeHost {
    fn state(&self) -> &SessionState {
        &self.state
    }
    fn runs(&self) -> &RunSlot {
        &self.runs
    }
    fn eligibility(&self) -> EligibilityFacts {
        EligibilityFacts { host_mode: true, backend: "claude-code".to_owned(), workspace_local: false, scope_bound: false }
    }
    fn still_current(&self) -> bool {
        self.current.load(Ordering::SeqCst)
    }
    fn new_run_id(&self) -> Result<String, String> {
        Ok(format!("run{}", self.next_id.fetch_add(1, Ordering::SeqCst)))
    }
    fn env_var(&self, name: &str) -> Option<String> {
        guard(&self.env).get(name).cloned()
    }
    fn now_ms(&self) -> u64 {
        let fire = {
            let mut hook = guard(&self.now_hook);
            match hook.as_mut() {
                Some((left, _)) if *left > 1 => {
                    *left -= 1;
                    None
                }
                Some(_) => hook.take().map(|(_, run)| run),
                None => None,
            }
        };
        if let Some(run) = fire {
            run();
        }
        self.now.load(Ordering::SeqCst)
    }
    fn iso_now(&self) -> String {
        "2026-12-03T00:00:00.000Z".to_owned()
    }
    fn owner(&self) -> Option<String> {
        guard(&self.owner).clone()
    }
    fn tokens(&self) -> Option<JsValue> {
        guard(&self.tokens).clone()
    }
    fn run_backend(&self) -> String {
        "claude-code".to_owned()
    }
    fn allow_check_changes_next(&self) -> bool {
        self.allow_next.load(Ordering::SeqCst)
    }
    fn clear_allow_check_changes_next(&self) {
        self.allow_next.store(false, Ordering::SeqCst);
    }
    fn emit(&self, event: &JsValue) {
        let value: Value = serde_json::from_str(&js_json::stringify(event)).unwrap();
        guard(&self.log).push(format!("emit:{}", value["type"].as_str().unwrap_or("")));
        guard(&self.events).push(value);
    }
    fn mirror_busy(&self) {}
    fn start_stall_watch(&self, _stall_ms: u64) {}
    fn watch_cancel(&self, _run: &Arc<ActiveRun>) {}
}

impl PromptHost for FakeHost {
    fn set_label(&self, label: &str) {
        *guard(&self.label) = Some(label.to_owned());
    }
    fn take_notes(&self) -> Vec<String> {
        Vec::new()
    }
    fn session_token_limit(&self) -> Result<Option<f64>, String> {
        guard(&self.token_limit).clone()
    }
}

impl PreToolHost for FakeHost {
    fn label(&self) -> Option<String> {
        guard(&self.label).clone()
    }
    fn cli_kind(&self) -> String {
        guard(&self.kind).clone()
    }
    fn work_dir(&self) -> Result<String, String> {
        Ok("/work".to_owned())
    }
    fn max_turns_text(&self) -> String {
        "3".to_owned()
    }
    fn usage_silent(&self) -> bool {
        self.silent.load(Ordering::SeqCst)
    }
    fn set_usage_silent(&self) {
        self.silent.store(true, Ordering::SeqCst);
    }
    fn session_stopped(&self) -> bool {
        self.stop.is_cancelled()
    }
    fn stopped(&self) -> BoxFut<'_, ()> {
        Box::pin(async move { self.stop.cancelled().await })
    }
}

struct Usage {
    result: Mutex<Result<f64, String>>,
    calls: AtomicU64,
}

impl UsageSource for Usage {
    fn user_tokens(&self, _user: &str, _period: &str) -> Result<f64, String> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        guard(&self.result).clone()
    }
}

struct FakeEffects {
    log: Arc<Mutex<Vec<String>>>,
    realign: Mutex<Result<(), String>>,
    /// 변경 전 기준 만들기의 결과(만들 때마다 읽는다)
    build_result: Mutex<Result<(), VerificationError>>,
    builds: AtomicU64,
    hold_build: AtomicBool,
    build_entered: Notify,
    build_release: Notify,
    panic_build: AtomicBool,
    pins: Mutex<Vec<String>>,
    hold_pin: AtomicBool,
    pin_entered: Notify,
    pin_release: Notify,
    /// 고정하는 사이에 일어나는 일(시험이 닫기를 시작하는 자리)
    on_pin: Mutex<Option<Box<dyn Fn() + Send + Sync>>>,
}

impl FakeEffects {
    fn new(host: &FakeHost) -> Arc<Self> {
        Arc::new(FakeEffects {
            log: host.log.clone(),
            realign: Mutex::new(Ok(())),
            build_result: Mutex::new(Ok(())),
            builds: AtomicU64::new(0),
            hold_build: AtomicBool::new(false),
            build_entered: Notify::new(),
            build_release: Notify::new(),
            panic_build: AtomicBool::new(false),
            pins: Mutex::new(Vec::new()),
            hold_pin: AtomicBool::new(false),
            pin_entered: Notify::new(),
            pin_release: Notify::new(),
            on_pin: Mutex::new(None),
        })
    }
    fn pins(&self) -> Vec<String> {
        guard(&self.pins).clone()
    }
}

impl RunEffects for FakeEffects {
    fn relaying(&self) -> BoxFut<'_, Result<(), String>> {
        Box::pin(async { Ok(()) })
    }
    fn realign_git(&self) -> BoxFut<'_, Result<(), String>> {
        Box::pin(async move {
            guard(&self.log).push("realign".to_owned());
            guard(&self.realign).clone()
        })
    }
    fn pending_fingerprint(&self) -> BoxFut<'_, Result<String, String>> {
        Box::pin(async { Ok("fp".to_owned()) })
    }
    fn live_watch_violation(&self) -> BoxFut<'_, Option<String>> {
        Box::pin(async { None })
    }
}

impl PromptEffects for FakeEffects {
    fn changes_outside_tools(&self) -> BoxFut<'_, Result<bool, String>> {
        Box::pin(async { Ok(false) })
    }
}

impl PreToolEffects for FakeEffects {
    fn verification<'a>(&'a self, run: &'a Arc<ActiveRun>) -> BoxFut<'a, Result<Arc<Verification>, VerificationError>> {
        Box::pin(async move {
            run.ensure_verification(|| async move {
                self.builds.fetch_add(1, Ordering::SeqCst);
                guard(&self.log).push("build".to_owned());
                if self.hold_build.load(Ordering::SeqCst) {
                    self.build_entered.notify_one();
                    self.build_release.notified().await;
                }
                assert!(!self.panic_build.load(Ordering::SeqCst), "기준 만들기 안의 패닉(시험)");
                let result = guard(&self.build_result).clone();
                match result {
                    Ok(()) => Ok(verified().await),
                    Err(error) => Err(error),
                }
            })
            .await
        })
    }

    fn pin<'a>(&'a self, _verification: &'a Verification, file: &'a str) -> BoxFut<'a, ()> {
        Box::pin(async move {
            guard(&self.log).push(format!("pin:{file}"));
            guard(&self.pins).push(file.to_owned());
            if let Some(hook) = guard(&self.on_pin).as_ref() {
                hook();
            }
            if self.hold_pin.load(Ordering::SeqCst) {
                self.pin_entered.notify_one();
                self.pin_release.notified().await;
            }
        })
    }
}

struct Rig {
    host: Arc<FakeHost>,
    effects: Arc<FakeEffects>,
    usage: Arc<Usage>,
}

fn rig() -> Rig {
    let host = FakeHost::new();
    let effects = FakeEffects::new(&host);
    Rig { host, effects, usage: Arc::new(Usage { result: Mutex::new(Ok(0.0)), calls: AtomicU64::new(0) }) }
}

impl Rig {
    /// 사람의 요청이 연 실행(읽기만 표시는 요청 글이 정한다)
    async fn open(&self, request: &str) -> Arc<ActiveRun> {
        let begun = begin_terminal_run(&*self.host, &*self.effects, request, BeginOptions { from_prompt: true, read_only: None }).await.unwrap();
        let Begun::Opened(run) = begun else { panic!("열려야 한다") };
        run
    }

    fn set_session_limit(&self, limit: f64, tokens: f64) {
        *guard(&self.host.token_limit) = Ok(Some(limit));
        *guard(&self.host.tokens) = Some(js(&json!({"inputTokens": tokens, "outputTokens": 0, "cacheReadTokens": 0, "cacheWriteTokens": 0})));
    }

    fn assert_nothing_started(&self) {
        assert!(open_terminal_run(&*self.host).is_none() && !self.host.state.busy(), "실행이 열렸다");
        assert_eq!(self.effects.builds.load(Ordering::SeqCst), 0, "기준을 만들었다");
        assert!(self.effects.pins().is_empty(), "고정했다");
        assert!(!self.host.log().iter().any(|line| line == "realign"), "실행을 열려고 했다");
    }
}

fn allowed() -> PreToolOutcome {
    PreToolOutcome::default()
}

fn denied(text: &str) -> Result<PreToolOutcome, String> {
    Ok(PreToolOutcome { deny: Some(text.to_owned()), message: None })
}

// ═════════════════════════ 진짜 세션 ═════════════════════════

const STUDIO_YAML: &str = "version: 1\nname: demo\nworkflow:\n  required: [implement, checkpoint]\nservices:\n  app:\n    source: managed\n    template: nextjs\n    path: app\n    port: 3000\n    preview: browser\n    ready: { path: /, timeoutSeconds: 20 }\n";
const COMPOSE_YAML: &str = "services:\n  app:\n    image: busybox:1.37\n    command: [\"sleep\", \"3600\"]\n";
const INSPECT: &str = "[{\"Id\":\"c1\",\"Name\":\"/c1\",\"Config\":{\"Labels\":{\"com.docker.compose.service\":\"app\"}},\"HostConfig\":{\"NetworkMode\":\"@ID@_b-studio-sandbox\",\"Memory\":0,\"NanoCpus\":0},\"NetworkSettings\":{\"Networks\":{\"@ID@_b-studio-sandbox\":{}}},\"State\":{\"Status\":\"running\",\"ExitCode\":0,\"OOMKilled\":false,\"StartedAt\":\"2026-12-01T00:00:00Z\"},\"RestartCount\":0,\"Mounts\":[]},{\"Id\":\"c2\",\"Name\":\"/c2\",\"Config\":{\"Labels\":{\"com.docker.compose.service\":\"b-studio-edge\"}},\"HostConfig\":{\"NetworkMode\":\"@ID@_b-studio-sandbox\",\"Memory\":0,\"NanoCpus\":0},\"NetworkSettings\":{\"Networks\":{\"@ID@_b-studio-sandbox\":{}}},\"State\":{\"Status\":\"running\",\"ExitCode\":0,\"OOMKilled\":false,\"StartedAt\":\"2026-12-01T00:00:00Z\"},\"RestartCount\":0,\"Mounts\":[]}]";
const INSPECT_PRIVILEGED: &str = "[{\"Id\":\"c1\",\"Name\":\"/c1\",\"Config\":{\"Labels\":{\"com.docker.compose.service\":\"app\"}},\"HostConfig\":{\"NetworkMode\":\"@ID@_b-studio-sandbox\",\"Memory\":0,\"NanoCpus\":0,\"Privileged\":true},\"NetworkSettings\":{\"Networks\":{\"@ID@_b-studio-sandbox\":{}}},\"State\":{\"Status\":\"running\",\"ExitCode\":0,\"OOMKilled\":false,\"StartedAt\":\"2026-12-01T00:00:00Z\"},\"RestartCount\":0,\"Mounts\":[]},{\"Id\":\"c2\",\"Name\":\"/c2\",\"Config\":{\"Labels\":{\"com.docker.compose.service\":\"b-studio-edge\"}},\"HostConfig\":{\"NetworkMode\":\"@ID@_b-studio-sandbox\",\"Memory\":0,\"NanoCpus\":0},\"NetworkSettings\":{\"Networks\":{\"@ID@_b-studio-sandbox\":{}}},\"State\":{\"Status\":\"running\",\"ExitCode\":0,\"OOMKilled\":false,\"StartedAt\":\"2026-12-01T00:00:00Z\"},\"RestartCount\":0,\"Mounts\":[]}]";

fn rows() -> String {
    "{\"Service\":\"app\",\"State\":\"running\"}\n{\"Service\":\"b-studio-edge\",\"State\":\"running\"}\n".to_owned()
}

fn success_answers() -> Vec<(String, String)> {
    let pairs: [(&str, String); 9] = [
        ("config.out", "{\"name\":\"x\",\"services\":{\"app\":{},\"b-studio-edge\":{}}}".to_owned()),
        ("list.out", "c1\nc2\n".to_owned()),
        ("inspect.out", INSPECT.to_owned()),
        ("statslist.out", "c1\nc2\n".to_owned()),
        ("stats.out", "{\"Name\":\"c1\",\"CPUPerc\":\"0.50%\",\"MemUsage\":\"10MiB / 1GiB\",\"NetIO\":\"1kB / 2kB\"}\n{\"Name\":\"c2\",\"CPUPerc\":\"0.50%\",\"MemUsage\":\"10MiB / 1GiB\",\"NetIO\":\"2.5kB / 3kB\"}\n".to_owned()),
        ("state.app.out", "{\"Service\":\"app\",\"State\":\"running\"}\n".to_owned()),
        ("state.b-studio-edge.out", rows()),
        ("port.20000.out", "0.0.0.0:@HTTP@\n".to_owned()),
        ("exec.app.out", "20 500 sleep 100\n3 40 sh\n".to_owned()),
    ];
    pairs.into_iter().map(|(name, text)| (name.to_owned(), text)).collect()
}

fn with(mut answers: Vec<(String, String)>, extra: &[(&str, &str)]) -> Vec<(String, String)> {
    for (name, text) in extra {
        answers.retain(|(existing, _)| existing != name);
        answers.push(((*name).to_owned(), (*text).to_owned()));
    }
    answers
}

struct World {
    _temp: tempfile::TempDir,
    root: PathBuf,
    sessions: PathBuf,
    home: PathBuf,
    projects: PathBuf,
    bin: PathBuf,
    http_port: u16,
}

impl World {
    async fn new() -> Self {
        let temp = common::short_dir();
        let root = std::fs::canonicalize(temp.path()).unwrap();
        let (sessions, home, projects, bin) = (root.join("sessions"), root.join("home"), root.join("projects"), root.join("bin"));
        for dir in [&sessions, &home, &projects, &bin.join("ans"), &root.join("tmp"), &root.join("gateway")] {
            std::fs::create_dir_all(dir).unwrap();
        }
        let docker = bin.join("docker");
        common::write_executable(&docker, FAKE_DOCKER);
        for _ in 0..500 {
            match std::process::Command::new(&docker).arg("__probe__").env_clear().output() {
                Err(error) if error.raw_os_error() == Some(26) => std::thread::sleep(Duration::from_millis(10)),
                Err(error) => panic!("가짜 docker를 실행하지 못했습니다: {error}"),
                Ok(_) => break,
            }
        }
        common::write_executable(&bin.join("claude"), "#!/bin/sh\necho '{\"loggedIn\":true}'\nexit 0\n");
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let http_port = listener.local_addr().unwrap().port();
        let status = Arc::new(AtomicU16::new(200));
        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else { return };
                let status = status.load(Ordering::SeqCst);
                tokio::spawn(async move {
                    let mut buffer = [0u8; 1024];
                    let _ = stream.read(&mut buffer).await;
                    let _ = stream.write_all(format!("HTTP/1.1 {status} X\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok").as_bytes()).await;
                });
            }
        });
        let world = World { _temp: temp, root, sessions, home, projects, bin, http_port };
        let dir = world.projects.join("demo");
        std::fs::create_dir_all(dir.join("app")).unwrap();
        std::fs::write(dir.join("studio.yaml"), STUDIO_YAML).unwrap();
        std::fs::write(dir.join("compose.yaml"), COMPOSE_YAML).unwrap();
        std::fs::write(dir.join("app/readme.txt"), "데모\n").unwrap();
        world.reset_docker();
        world
    }

    fn env(&self) -> Vec<(String, String)> {
        vec![
            ("HOME".to_owned(), self.home.to_string_lossy().into_owned()),
            ("B_STUDIO_AGENT_GATEWAY_DIR".to_owned(), self.root.join("gateway").to_string_lossy().into_owned()),
            ("TMPDIR".to_owned(), self.root.join("tmp").to_string_lossy().into_owned()),
            ("B_STUDIO_LOCAL_TOKEN_FILE".to_owned(), self.root.join("local-token/token").to_string_lossy().into_owned()),
            ("B_STUDIO_PROJECTS_DIR".to_owned(), self.projects.to_string_lossy().into_owned()),
            ("B_STUDIO_PROJECT_REGISTRY".to_owned(), self.root.join("registry.json").to_string_lossy().into_owned()),
            ("B_STUDIO_MODEL_DEFAULTS_FILE".to_owned(), self.root.join("model-defaults.json").to_string_lossy().into_owned()),
            ("B_STUDIO_MODE".to_owned(), "claude-code".to_owned()),
            ("B_STUDIO_USAGE_DIR".to_owned(), self.root.join("usage").to_string_lossy().into_owned()),
        ]
    }

    fn process_env(&self) -> Vec<(String, String)> {
        for place in [&self.home, &self.sessions, &self.projects, &self.root.join("tmp")] {
            assert!(place.starts_with(&self.root), "설정 위치가 시험의 임시 폴더 밖입니다: {}", place.display());
        }
        assert!(self.root.starts_with("/tmp") || self.root.starts_with("/private/tmp"), "시험의 임시 폴더가 /tmp 아래가 아닙니다: {}", self.root.display());
        vec![
            ("PATH".to_owned(), format!("{}:/usr/bin:/bin", self.bin.display())),
            ("HOME".to_owned(), self.home.to_string_lossy().into_owned()),
            ("TMPDIR".to_owned(), self.root.join("tmp").to_string_lossy().into_owned()),
            ("B_STUDIO_GIT_AUTHOR_NAME".to_owned(), "b-studio".to_owned()),
            ("B_STUDIO_GIT_AUTHOR_EMAIL".to_owned(), "b-studio@example.invalid".to_owned()),
        ]
    }

    fn reset_docker(&self) {
        let _ = std::fs::remove_file(self.bin.join("calls.log"));
        let _ = std::fs::remove_file(self.bin.join("hang.pid"));
        for entry in std::fs::read_dir(&self.bin).unwrap() {
            let entry = entry.unwrap();
            if entry.file_name().to_string_lossy().starts_with("n.") {
                std::fs::remove_file(entry.path()).unwrap();
            }
        }
        std::fs::write(self.bin.join("http.port"), self.http_port.to_string()).unwrap();
    }

    fn answers(&self, answers: &[(String, String)]) {
        let dir = self.bin.join("ans");
        for entry in std::fs::read_dir(&dir).unwrap() {
            std::fs::remove_file(entry.unwrap().path()).unwrap();
        }
        for (name, text) in answers {
            std::fs::write(dir.join(name), text).unwrap();
        }
    }

    fn calls(&self) -> Vec<Vec<String>> {
        let text = std::fs::read_to_string(self.bin.join("calls.log")).unwrap_or_default();
        text.lines()
            .filter(|line| !line.is_empty())
            .map(|line| {
                let (args, _) = line.split_once('\x1d').unwrap_or((line, ""));
                let mut items: Vec<String> = args.split('\x1f').map(|item| item.replace('\x1e', "\n")).collect();
                items.pop();
                items
            })
            .collect()
    }

    fn count(&self, word: &str) -> usize {
        self.calls().iter().filter(|args| args.iter().any(|arg| arg == word)).count()
    }

    fn stored(&self, id: &str) -> Value {
        serde_json::from_slice(&std::fs::read(self.sessions.join(format!("demo-{id}/.git/b-studio/session.json"))).unwrap()).unwrap()
    }

    fn work_dir(&self, id: &str) -> PathBuf {
        self.sessions.join(format!("demo-{id}"))
    }
}

struct Engine {
    port: u16,
    token: String,
    app: Arc<EngineApp>,
    _stop: oneshot::Sender<()>,
}

fn fast_options() -> BootOptions {
    BootOptions { dependency_poll_ms: 20, readiness: ReadinessOverride { interval_ms: Some(50.0), ..ReadinessOverride::default() }, ..BootOptions::default() }
}

async fn start(world: &World, boot_panic: bool) -> Engine {
    std::env::set_var("TMPDIR", world.root.join("tmp"));
    let pairs = world.env();
    let env = Env::from_pairs(pairs.clone());
    let token_file = bstudio_server::engine::local_token::create(&env).unwrap();
    let token = std::fs::read_to_string(token_file).unwrap().trim_end().to_string();
    let mut app = EngineApp::new(world.sessions.clone(), env).with_docker_bin(world.bin.join("docker").to_str().unwrap()).with_process_env(world.process_env()).with_boot_options(fast_options());
    if boot_panic {
        app = app.with_boot_panic();
    }
    let app = Arc::new(app);
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let (stop, stopped) = oneshot::channel::<()>();
    let router = engine_router(app.clone(), AuthGate::with_env(Env::from_pairs(pairs)));
    tokio::spawn(async move {
        serve(listener, router, async {
            let _ = stopped.await;
        })
        .await;
    });
    Engine { port, token, app, _stop: stop }
}

async fn send(engine: &Engine, method: &str, path: &str, body: Option<&str>) -> RawResponse {
    let mut head = format!("{method} {path} HTTP/1.1\r\nHost: localhost:3000\r\nCookie: b_studio_local={}\r\nConnection: close\r\n", engine.token);
    if let Some(body) = body {
        head.push_str(&format!("Content-Type: application/json\r\nContent-Length: {}\r\n", body.len()));
    }
    head.push_str("\r\n");
    if let Some(body) = body {
        head.push_str(body);
    }
    raw_request(engine.port, &head).await
}

fn json_of(response: &RawResponse) -> Value {
    serde_json::from_slice(&response.body).unwrap_or_else(|error| panic!("JSON이 아닙니다({error}): {}", String::from_utf8_lossy(&response.body)))
}

async fn wait_until(what: &str, mut condition: impl FnMut() -> bool) {
    for _ in 0..800 {
        if condition() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("기다리던 일이 일어나지 않았습니다: {what}");
}

struct Session {
    id: String,
    sandbox: String,
}

async fn make_session(world: &World, engine: &Engine, answers: Vec<(String, String)>) -> Session {
    world.answers(&[("config.out".to_owned(), "{\"name\":\"x\",\"services\":{\"app\":{},\"b-studio-edge\":{}}}".to_owned())]);
    let response = send(engine, "POST", "/api/sessions", Some(r#"{"projectId":"demo"}"#)).await;
    assert_eq!(response.status(), 201, "{}", String::from_utf8_lossy(&response.body));
    let id = json_of(&response)["id"].as_str().unwrap().to_owned();
    let sandbox = world.stored(&id)["sandbox"]["id"].as_str().unwrap().to_owned();
    std::fs::write(world.bin.join("sandbox.id"), &sandbox).unwrap();
    world.reset_docker();
    world.answers(&answers);
    Session { id, sandbox }
}

async fn stop(engine: &Engine, id: &str) {
    let response = tokio::time::timeout(Duration::from_secs(60), send(engine, "DELETE", &format!("/api/sessions/{id}"), None)).await.expect("멈추기가 60초 안에 끝나지 않았습니다");
    assert_eq!(response.status(), 200, "{}", String::from_utf8_lossy(&response.body));
}

fn git(dir: &std::path::Path, args: &[&str]) -> String {
    let output = std::process::Command::new("git").current_dir(dir).args(args).env("GIT_CONFIG_GLOBAL", "/dev/null").env("GIT_CONFIG_SYSTEM", "/dev/null").output().unwrap();
    assert!(output.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&output.stderr));
    String::from_utf8_lossy(&output.stdout).trim().to_owned()
}

fn route(name: &str) -> usize {
    HOOK_ROUTES.iter().position(|route| *route == name).unwrap()
}

/// 사진의 한 훅 교환(입력·출력). 입력의 자리표시자(`<root>`·`<sid>`)는 이 시험의 값으로 바꾼다
fn photo_exchange(photo: &str, path: &str, world: &World, session: &Session) -> (Value, Value) {
    let photo: Value = serde_json::from_str(photo).unwrap();
    let exchange = photo["http"].as_array().unwrap().iter().find(|exchange| exchange["path"] == path).unwrap_or_else(|| panic!("사진에 {path}가 없다"));
    let fill = |text: &str| text.replace("<root>", &world.root.to_string_lossy()).replace("<sid>", &session.id).replace("<sandbox>", &session.sandbox);
    let input: Value = serde_json::from_str(&fill(&exchange["body"]["input"].to_string())).unwrap();
    let output: Value = serde_json::from_str(&fill(&exchange["body"]["output"].to_string())).unwrap();
    (input, output)
}

async fn hook(handlers: &Arc<dyn GatewayHandlers>, path: &str, input: &Value) -> Value {
    let response = tokio::time::timeout(Duration::from_secs(90), dispatch(handlers, route(path), input.to_string().as_bytes())).await.unwrap_or_else(|_| panic!("{path} 훅이 90초 안에 끝나지 않았습니다"));
    assert_eq!(response.status, 200, "{}", String::from_utf8_lossy(&response.body));
    serde_json::from_slice(&response.body).unwrap()
}

async fn host_of(engine: &Engine, id: &str) -> bstudio_server::engine::terminal_run::EngineRunHost {
    engine.app.terminal_run_host(id).await.unwrap()
}

// ═════════════════════════ 도구 호출 순서(가짜 호스트) ═════════════════════════

const PROJECT: &str = r#"{"root":"/w","spec":{"workflow":{"deniedCommands":["make release"]}},"managed":[["app",{"port":3000}],["web",{"port":3001}]],"composeServices":["app","web","db"],"secrets":[]}"#;

/// 시험용 본체: 부른 입력을 적고, 결과를 고르고, 붙잡아 둘 수 있다
struct Body {
    calls: Mutex<Vec<String>>,
    content: Mutex<String>,
    fail: AtomicBool,
    panics: AtomicBool,
    hold: AtomicBool,
    entered: Notify,
    release: Notify,
}

impl Body {
    fn new(content: &str) -> Arc<Self> {
        Arc::new(Body { calls: Mutex::new(Vec::new()), content: Mutex::new(content.to_owned()), fail: AtomicBool::new(false), panics: AtomicBool::new(false), hold: AtomicBool::new(false), entered: Notify::new(), release: Notify::new() })
    }
    fn calls(&self) -> Vec<String> {
        guard(&self.calls).clone()
    }
}

impl ToolBody for Body {
    fn run<'a>(&'a self, name: &'a str, _args: &'a JsValue, _ctx: &'a ToolCtx<'a>) -> BoxFut<'a, Result<BodyOutcome, String>> {
        Box::pin(async move {
            guard(&self.calls).push(name.to_owned());
            if self.hold.load(Ordering::SeqCst) {
                self.entered.notify_one();
                self.release.notified().await;
            }
            assert!(!self.panics.load(Ordering::SeqCst), "본체 패닉(시험)");
            if self.fail.load(Ordering::SeqCst) {
                return Err("본체가 던졌다".to_owned());
            }
            Ok(BodyOutcome { ok: true, content: guard(&self.content).clone(), raw_chars: None })
        })
    }
}

impl Rig {
    fn deps(&self, body: Arc<dyn ToolBody>, project: &str) -> ToolDeps {
        ToolDeps { host: self.host.clone(), effects: self.effects.clone(), usage: self.usage.clone(), body, project: js_json::parse(project).unwrap() }
    }
    async fn call(&self, body: &Arc<Body>, name: &str, args: Value) -> Result<ToolOutcome, String> {
        self.call_in(body, PROJECT, name, args).await
    }
    async fn call_in(&self, body: &Arc<Body>, project: &str, name: &str, args: Value) -> Result<ToolOutcome, String> {
        let deps = self.deps(body.clone(), project);
        tokio::time::timeout(TIMEOUT, run_terminal_tool(deps, name.to_owned(), args.to_string())).await.expect("도구 호출이 제때 끝나지 않았습니다")
    }
    fn kinds(&self) -> Vec<String> {
        self.host.events().iter().filter_map(|event| event["event"]["type"].as_str().map(str::to_owned)).collect()
    }
}

fn fail_text(text: &str) -> Result<ToolOutcome, String> {
    Ok(ToolOutcome { ok: false, content: text.to_owned() })
}

fn svc(command: &[&str]) -> Value {
    json!({"service": "app", "command": command})
}

#[tokio::test]
async fn 목록_시크릿_다른_cli_밖은_실행을_열기_전에_node의_글로_거절한다() {
    let body = Body::new("ok");
    let r = rig();
    assert_eq!(r.call(&body, "Write", json!({})).await, fail_text(&format!("[b-studio] Write: {NOT_LISTED}")));
    assert_eq!(r.call(&body, "post_note", json!({})).await, fail_text(&format!("[b-studio] post_note: {NOT_LISTED}")));
    let secret = PROJECT.replace(r#""secrets":[]"#, r#""secrets":[{"name":"K"}]"#);
    assert_eq!(r.call_in(&body, &secret, "service_stats", json!({})).await, fail_text(&format!("[b-studio] service_stats: {SECRET_SESSION}")));
    *guard(&r.host.kind) = "codex".to_owned();
    let refused = r.call(&body, "service_stats", json!({})).await.unwrap();
    assert!(!refused.ok && refused.content.contains("codex CLI"), "{}", refused.content);
    r.assert_nothing_started();
    assert!(body.calls().is_empty() && r.kinds().is_empty());
}

#[tokio::test]
async fn 토큰_한도는_실행을_열기_전에_거절하고_바쁨_닫힘_기준_실패는_각자의_글이다() {
    let body = Body::new("ok");
    let r = rig();
    r.set_session_limit(100.0, 500.0);
    let refused = r.call(&body, "service_stats", json!({})).await.unwrap();
    assert!(!refused.ok && refused.content.contains("토큰"), "{}", refused.content);
    r.assert_nothing_started();

    let r = rig();
    let _other = r.host.state.begin_terminal_run("other").unwrap();
    let busy = bstudio_server::engine::terminal_run::terminal_busy(&*r.host).unwrap();
    assert_eq!(r.call(&body, "service_stats", json!({})).await, fail_text(&busy));

    // 닫기를 시작한 실행은 점유가 풀리기 전이라 바쁨이다
    let r = rig();
    let run = r.open("고쳐 주세요").await;
    r.host.state.begin_terminal_close(run.ticket, CloseKind::Settle(FinishedStatus::Done)).unwrap();
    let busy = bstudio_server::engine::terminal_run::terminal_busy(&*r.host).unwrap();
    assert_eq!(r.call(&body, "service_stats", json!({})).await, fail_text(&busy));

    // 이미 세션이 멈췄다: 기준을 기다리지 않고 닫힘
    let r = rig();
    r.open("고쳐 주세요").await;
    r.host.stop.cancel();
    assert_eq!(r.call(&body, "service_stats", json!({})).await.unwrap().content, TERMINAL_RUN_CLOSED_DENY);

    // 기준 실패: 쓰기 직전의 글("샌드박스를 준비하지 못해…")과 다른 Node 원문
    let r = rig();
    *guard(&r.effects.build_result) = Err(VerificationError::failed("compose가 깨졌다"));
    assert_eq!(r.call(&body, "service_stats", json!({})).await, fail_text("[b-studio] 샌드박스를 쓸 수 없습니다: compose가 깨졌다"));
    assert!(body.calls().is_empty());
}

#[tokio::test]
async fn 통과_갈래는_tool_call_policy_tool_result_순서로_이벤트를_내고_쓰기_훅을_센다() {
    let body = Body::new("결과");
    let r = rig();
    let out = r.call(&body, "run_in_service", svc(&["ls"])).await.unwrap();
    assert_eq!((out.ok, out.content.as_str()), (true, "결과"));
    let kinds: Vec<String> = r.kinds().into_iter().filter(|kind| kind != "run_started").collect();
    assert_eq!(kinds, ["tool_call", "policy", "tool_result"]);
    let events = r.host.events();
    let result = events.iter().find(|event| event["event"]["type"] == "tool_result").unwrap();
    assert_eq!(result["event"]["name"], "run_in_service");
    assert_eq!((result["event"]["ok"].clone(), result["event"]["content"].clone(), result["event"]["chars"].clone(), result["event"]["rawChars"].clone()), (json!(true), json!("결과"), json!(2), json!(2)));
    let policy = events.iter().find(|event| event["event"]["type"] == "policy").unwrap();
    assert_eq!(policy["event"], json!({"type": "policy", "tool": "run_in_service", "decision": "allow"}));
    let run = open_terminal_run(&*r.host).unwrap();
    assert_eq!(run.terminal().write_hooks, 1);
    r.call(&body, "service_stats", json!({})).await.unwrap();
    assert_eq!(run.terminal().write_hooks, 2);
}

#[tokio::test]
async fn 본체가_모두_거절인_기본_처리도_이벤트를_내고_반복_결과는_참조로_바뀐다() {
    let r = rig();
    let body: Arc<dyn ToolBody> = Arc::new(NotRunningYet);
    let call = |args: Value| {
        let deps = r.deps(body.clone(), PROJECT);
        async move { run_terminal_tool(deps, "service_stats".to_owned(), args.to_string()).await.unwrap() }
    };
    let first = call(json!({})).await;
    assert_eq!((first.ok, first.content.as_str()), (false, format!("[b-studio] service_stats: {NOT_RUNNING_YET}").as_str()));
    let second = call(json!({})).await;
    assert_eq!(second.content, "(앞의 1번째 호출 결과와 같습니다)");
    let kinds: Vec<String> = r.kinds().into_iter().filter(|kind| kind != "run_started").collect();
    assert_eq!(kinds, ["tool_call", "policy", "tool_result", "tool_call", "policy", "tool_result"]);
}

#[tokio::test]
async fn 반복_대체는_정확히_같을_때만이고_거절과_예외는_번호를_올리지_않는다() {
    let body = Body::new("A");
    let r = rig();
    let a = svc(&["ls"]);
    assert_eq!(r.call(&body, "run_in_service", a.clone()).await.unwrap().content, "A");
    // 키 순서가 달라도 같은 입력이다
    let reordered = json!({"command": ["ls"], "service": "app"});
    assert_eq!(r.call(&body, "run_in_service", reordered).await.unwrap().content, "(앞의 1번째 호출 결과와 같습니다)");
    // 결과가 달라지면 본문 그대로이고 그 호출이 새 기준이다
    *guard(&body.content) = "B".to_owned();
    assert_eq!(r.call(&body, "run_in_service", a.clone()).await.unwrap().content, "B");
    // 정책 거절: 번호가 오르지 않는다
    let denied = r.call(&body, "run_in_service", svc(&["make", "release"])).await.unwrap();
    assert_eq!(denied.content, "blocked by execution policy: command is blocked by execution policy: make release");
    // 입력 오류·본체 예외도 오르지 않는다
    assert_eq!(r.call(&body, "run_in_service", json!({"service": 1, "command": ["a"]})).await.unwrap().content, "\"service\" must be a string");
    body.fail.store(true, Ordering::SeqCst);
    assert_eq!(r.call(&body, "run_in_service", svc(&["pwd"])).await.unwrap().content, "본체가 던졌다");
    body.fail.store(false, Ordering::SeqCst);
    // 다음 정상 호출의 참조 번호는 3(위 B를 낸 호출)이다: 거절·예외가 번호를 올렸다면 어긋난다
    assert_eq!(r.call(&body, "run_in_service", a).await.unwrap().content, "(앞의 3번째 호출 결과와 같습니다)");
    let run = open_terminal_run(&*r.host).unwrap();
    assert_eq!(run.tool_results().calls(), 4);
    // 다른 실행의 캐시는 따로다
    let other = rig();
    assert_eq!(other.call(&body, "run_in_service", svc(&["ls"])).await.unwrap().content, "B");
}

#[tokio::test]
async fn 본체가_패닉해도_tool_result를_내고_줄이_풀려_다음_호출이_돈다() {
    let body = Body::new("ok");
    let r = rig();
    body.panics.store(true, Ordering::SeqCst);
    let out = r.call(&body, "service_stats", json!({})).await.unwrap();
    assert!(!out.ok && out.content.contains("비정상"), "{}", out.content);
    assert!(r.kinds().contains(&"tool_result".to_owned()));
    body.panics.store(false, Ordering::SeqCst);
    assert!(r.call(&body, "service_stats", json!({})).await.unwrap().ok);
    body.fail.store(true, Ordering::SeqCst);
    assert!(!r.call(&body, "service_stats", json!({"x": 1})).await.unwrap().ok);
    body.fail.store(false, Ordering::SeqCst);
    assert!(r.call(&body, "service_stats", json!({"x": 2})).await.unwrap().ok, "앞 호출이 실패해도 다음 호출은 돈다");
}

#[tokio::test]
async fn 앞_호출이_줄을_쥔_동안_실행이_닫히면_뒤_호출은_최종_판정에서_거절된다() {
    let body = Body::new("ok");
    let r = Arc::new(rig());
    let run = r.open("고쳐 주세요").await;
    body.hold.store(true, Ordering::SeqCst);
    let first = { let (r, body) = (r.clone(), body.clone()); tokio::spawn(async move { r.call(&body, "service_stats", json!({"n": 1})).await }) };
    tokio::time::timeout(TIMEOUT, body.entered.notified()).await.unwrap();
    let second = { let (r, body) = (r.clone(), body.clone()); tokio::spawn(async move { r.call(&body, "service_stats", json!({"n": 2})).await }) };
    for _ in 0..40 { tokio::time::sleep(Duration::from_millis(10)).await; }
    assert_eq!(body.calls().len(), 1, "뒤 호출은 줄에서 기다린다");
    r.host.state.begin_terminal_close(run.ticket, CloseKind::Settle(FinishedStatus::Done)).unwrap();
    body.hold.store(false, Ordering::SeqCst);
    body.release.notify_one();
    assert!(first.await.unwrap().unwrap().ok);
    let denied = second.await.unwrap().unwrap();
    assert!(!denied.ok, "{}", denied.content);
    assert_eq!(body.calls().len(), 1, "닫힌 실행에서 뒤 호출의 본체가 돌았다");
}

#[tokio::test]
async fn 줄을_기다리는_중_취소되면_줄에서_빠지고_닫힘으로_거절한다() {
    let body = Body::new("ok");
    let r = Arc::new(rig());
    let run = r.open("고쳐 주세요").await;
    body.hold.store(true, Ordering::SeqCst);
    let first = { let (r, body) = (r.clone(), body.clone()); tokio::spawn(async move { r.call(&body, "service_stats", json!({"n": 1})).await }) };
    tokio::time::timeout(TIMEOUT, body.entered.notified()).await.unwrap();
    let second = { let (r, body) = (r.clone(), body.clone()); tokio::spawn(async move { r.call(&body, "service_stats", json!({"n": 2})).await }) };
    for _ in 0..20 { tokio::time::sleep(Duration::from_millis(10)).await; }
    run.cancel.cancel();
    assert_eq!(tokio::time::timeout(TIMEOUT, second).await.unwrap().unwrap().unwrap().content, TERMINAL_RUN_CLOSED_DENY);
    body.release.notify_one();
    first.await.unwrap().unwrap();
    assert_eq!(body.calls().len(), 1);
}

#[tokio::test]
async fn 정책과_입력_거절의_글과_http_request의_경로는_파일_규칙에_들어가지_않는다() {
    let body = Body::new("ok");
    let r = rig();
    assert_eq!(r.call(&body, "run_in_service", json!({"service": "nope", "command": ["a"]})).await.unwrap().content, "Unknown service: nope");
    assert_eq!(r.call(&body, "http_request", json!({"service": "app", "method": "GET", "path": "x", "body": ""})).await.unwrap().content, "path must start with \"/\"");
    let ok = r.call(&body, "http_request", json!({"service": "app", "method": "GET", "path": "/api/../.git/config", "body": ""})).await.unwrap();
    assert!(ok.ok, "{}", ok.content);
    // 보호 경로 정책이 있어도 http 경로는 파일로 읽히지 않는다
    let protected = PROJECT.replace(r#""deniedCommands":["make release"]"#, r#""protectedPaths":["api"]"#);
    let ok = r.call_in(&body, &protected, "http_request", json!({"service": "app", "method": "POST", "path": "/api/x", "body": ""})).await.unwrap();
    assert!(ok.ok, "{}", ok.content);
}

#[test]
fn 판정은_본체_앞에서_끝나고_정책_선언의_모양을_모르면_거절이다() {
    let project = js_json::parse(PROJECT).unwrap();
    let input = js(&json!({"service": "app", "command": ["docker", "ps"]}));
    let judged = judge_call(&project, "run_in_service", &input);
    assert_eq!(judged.verdict, Verdict::Reject("blocked by execution policy: command is blocked by execution policy: docker".to_owned()));
    assert_eq!(judged.events.len(), 1);
    let bad = js_json::parse(r#"{"spec":{"workflow":{"allowedTools":5}},"managed":[["app",{}]]}"#).unwrap();
    let judged = judge_call(&bad, "service_stats", &js(&json!({})));
    assert!(matches!(judged.verdict, Verdict::Reject(_)) && judged.events.is_empty());
    let list = js_json::parse(r#"{"spec":{"workflow":{"allowedTools":["service_logs"]}},"managed":[["app",{}]]}"#).unwrap();
    let judged = judge_call(&list, "service_stats", &js(&json!({})));
    assert_eq!(judged.verdict, Verdict::Reject("blocked by execution policy: tool 'service_stats' is not in the allowed tool list".to_owned()));
}

// ═════════════════════════ 진짜 세션 ═════════════════════════

#[tokio::test]
async fn 진짜_세션에서_처리기는_node와_같은_글로_거절하고_통과_갈래는_이벤트를_내며_반복_결과를_참조로_바꾼다() {
    let _serial = SERIAL.lock().await;
    let world = World::new().await;
    let engine = start(&world, false).await;
    let session = make_session(&world, &engine, success_answers()).await;
    let handlers: Arc<dyn GatewayHandlers> = engine.app.terminal_handlers(&session.id).await.unwrap();
    let run = |name: &'static str, args: &'static str| {
        let handlers = handlers.clone();
        async move { tokio::time::timeout(Duration::from_secs(90), handlers.run_tool(name, args)).await.expect("도구 호출이 90초 안에 끝나지 않았습니다").unwrap() }
    };
    // 목록 밖: 실행을 열지 않는다
    assert_eq!(run("Write", "{}").await, ToolOutcome { ok: false, content: format!("[b-studio] Write: {NOT_LISTED}") });
    assert_eq!(world.count("build"), 0);
    // 통과 갈래: 기준을 만들고 본체(거절)를 거쳐 tool_result를 낸다
    let first = run("service_stats", "{}").await;
    assert_eq!(first, ToolOutcome { ok: false, content: format!("[b-studio] service_stats: {NOT_RUNNING_YET}") });
    assert!(world.count("build") >= 1, "{:?}", world.calls());
    let host = host_of(&engine, &session.id).await;
    let open = open_terminal_run(&host).expect("열린 실행");
    assert_eq!(open.terminal().write_hooks, 1);
    // 같은 호출의 같은 결과는 참조로 바뀐다
    assert_eq!(run("service_stats", "{}").await.content, "(앞의 1번째 호출 결과와 같습니다)");
    // 정책 거절(기본 금지 명령)은 번호를 올리지 않는다
    assert_eq!(run("run_in_service", r#"{"service":"app","command":["docker","ps"]}"#).await.content, "blocked by execution policy: command is blocked by execution policy: docker");
    let events = send(&engine, "GET", &format!("/api/sessions/{}/events", session.id), None).await;
    let text = String::from_utf8_lossy(&events.body).into_owned();
    for kind in ["tool_call", "tool_result", "\"policy\""] {
        assert!(text.contains(kind), "{kind}가 세션 기록에 없다");
    }
    assert!(text.matches("\"tool_result\"").count() >= 3, "{text}");
    stop(&engine, &session.id).await;
    // 멈춘 세션: Node처럼 그 글로 거절
    let stopped = handlers.run_tool("service_stats", "{}").await.unwrap();
    assert!(!stopped.ok && !stopped.content.is_empty());
}

// ═════════════════════════ 벡터 차등(진짜 TS) ═════════════════════════

const VECTORS: &str = include_str!("vectors/terminal-tool-vectors.json");

/// 진짜 TS `executeTool`(가짜 샌드박스)이 낸 정책 거절·입력 검사·서비스 이름 허용 칸을 Rust의 `judge_call`과 견준다.
/// 본체에 닿은 칸은 Rust도 통과여야 하고, 닿지 않은 칸은 글과 `policy` 이벤트가 같아야 한다.
/// 다른 칸: Rust는 `http_request`·`restart_service` 등을 통과시킨 뒤 본체(`NotRunningYet`)가 거절한다(TS는 실제로 실행한다). 판정 단계까지는 같다.
#[test]
fn 정책_거절과_입력_검사는_진짜_ts_execute_tool과_같다() {
    let vectors: Value = serde_json::from_str(VECTORS).unwrap();
    let calls = vectors["calls"].as_array().unwrap();
    assert!(calls.len() >= 30);
    let (mut reached, mut stopped) = (0, 0);
    for call in calls {
        let name = call["name"].as_str().unwrap();
        let project = js(&call["project"]);
        let input = js(&call["input"]);
        let judged = judge_call(&project, call["tool"].as_str().unwrap(), &input);
        let events: Vec<Value> = judged.events.iter().map(|event| serde_json::from_str(&js_json::stringify(event)).unwrap()).collect();
        let expected: Vec<Value> = call["policy"].as_array().unwrap().iter().map(|decision| {
            let mut event = json!({"type": "policy"});
            for (key, value) in decision.as_object().unwrap() {
                event[key] = value.clone();
            }
            event
        }).collect();
        assert_eq!(events, expected, "{name}: policy 이벤트");
        if call["reached"] == true {
            reached += 1;
            assert!(matches!(judged.verdict, Verdict::Run(_)), "{name}: TS는 본체에 닿았는데 Rust는 {:?}", judged.verdict);
        } else {
            stopped += 1;
            let content = call["content"].as_str().unwrap();
            match &judged.verdict {
                Verdict::Reject(text) | Verdict::Fail(text) => assert_eq!(text, content, "{name}"),
                Verdict::Run(_) => panic!("{name}: TS는 본체 앞에서 거절했는데({content}) Rust는 통과시켰다"),
            }
            assert_eq!(call["ok"], false, "{name}");
        }
    }
    assert!(reached >= 8 && stopped >= 20, "{reached} {stopped}");
}

#[test]
fn 반복_대체는_진짜_ts_dedupe_result와_같다() {
    let vectors: Value = serde_json::from_str(VECTORS).unwrap();
    let rows = vectors["dedupe"].as_array().unwrap();
    assert!(rows.len() >= 10);
    for row in rows {
        let mut cache = bstudio_guard::tool_output::ToolResultCache::default();
        let got: Vec<String> = row["steps"].as_array().unwrap().iter().map(|step| cache.dedupe(step["tool"].as_str().unwrap(), &js(&step["input"]), step["content"].as_str().unwrap())).collect();
        let expected: Vec<String> = row["out"].as_array().unwrap().iter().map(|text| text.as_str().unwrap().to_owned()).collect();
        assert_eq!(got, expected, "{}", row["name"]);
        assert_eq!(cache.calls(), row["calls"].as_u64().unwrap(), "{}", row["name"]);
    }
}

#[tokio::test]
async fn 최종_판정_뒤_본체가_일하기_전에는_기다림이_없어_tool_call이_닫힘보다_먼저_기록된다() {
    // 최종 판정을 읽는 순간(`now_ms`의 세 번째 호출: 활동 갱신·앞 판정·최종 판정) 닫는 일을 띄운다. 띄운 일은 이 작업이 처음 기다릴 때 돈다.
    // 최종 판정과 본체 사이에 기다림이 있으면 닫는 일이 tool_call 기록보다 먼저 돈다
    let body = Body::new("ok");
    let r = Arc::new(rig());
    let run = r.open("고쳐 주세요").await;
    body.hold.store(true, Ordering::SeqCst);
    let seen = Arc::new(Mutex::new(None::<Vec<String>>));
    {
        let (host, run, seen) = (r.host.clone(), run.clone(), seen.clone());
        *guard(&r.host.now_hook) = Some((3, Box::new(move || {
            let (host, run, seen) = (host.clone(), run.clone(), seen.clone());
            tokio::spawn(async move {
                let kinds: Vec<String> = host.events().iter().filter_map(|event| event["event"]["type"].as_str().map(str::to_owned)).collect();
                *guard(&seen) = Some(kinds);
                let _ = host.state.begin_terminal_close(run.ticket, CloseKind::Settle(FinishedStatus::Done));
            });
        })));
    }
    let call = { let (r, body) = (r.clone(), body.clone()); tokio::spawn(async move { r.call(&body, "service_stats", json!({})).await }) };
    tokio::time::timeout(TIMEOUT, body.entered.notified()).await.unwrap();
    body.release.notify_one();
    call.await.unwrap().unwrap();
    let kinds = guard(&seen).clone().expect("닫는 일이 돌았다");
    assert!(kinds.contains(&"tool_call".to_owned()), "최종 판정과 본체 사이에 기다림이 있다: {kinds:?}");
}

// ═════════════════════════ run_in_service 본체(H7b-3, ADR-293) ═════════════════════════

/// 진짜 세션 + 가짜 docker: `run_in_service`가 `docker compose … exec -T app <argv…>`를 부르고 Node와 같은 모양으로 돌려준다
#[tokio::test]
async fn 진짜_세션에서_run_in_service는_가짜_docker의_exec_출력을_node_모양으로_돌려준다() {
    let _serial = SERIAL.lock().await;
    let world = World::new().await;
    let engine = start(&world, false).await;
    let session = make_session(&world, &engine, with(success_answers(), &[("exec.app.out", "hello\n"), ("exec.app.err", "warn\n")])).await;
    let handlers: Arc<dyn GatewayHandlers> = engine.app.terminal_handlers(&session.id).await.unwrap();
    let outcome = tokio::time::timeout(Duration::from_secs(90), handlers.run_tool("run_in_service", r#"{"service":"app","command":["echo","hello"]}"#)).await.expect("90초 안에 끝나지 않았습니다").unwrap();
    assert_eq!(outcome, ToolOutcome { ok: true, content: "exit code 0\n--- stdout\nhello\n\n--- stderr\nwarn\n".to_owned() });
    stop(&engine, &session.id).await;
}

// ── 가짜 docker로 본체를 직접 보는 층(가짜 호스트) ──

/// `docker` 자리에 놓는 가짜: 부를 때마다 인자(NUL로 끊음)·pid·횟수를 적고 `behavior.sh`를 읽어 들인다. 진짜 docker는 부르지 않는다
struct FakeExec {
    dir: tempfile::TempDir,
}

impl FakeExec {
    fn new(behavior: &str) -> Self {
        let dir = common::short_dir();
        common::write_executable(&dir.path().join("docker"), "#!/bin/sh\nD=$(dirname \"$0\")\nn=$(cat \"$D/n\" 2>/dev/null || echo 0)\necho $((n + 1)) > \"$D/n\"\nprintf '%s\\0' \"$@\" > \"$D/argv.bin\"\necho $$ > \"$D/pid\"\n. \"$D/behavior.sh\"\n");
        std::fs::write(dir.path().join("behavior.sh"), behavior).unwrap();
        FakeExec { dir }
    }
    fn target(&self) -> ExecTarget {
        ExecTarget {
            compose: bstudio_io::up_loop::ComposeRef {
                docker_bin: self.dir.path().join("docker").to_string_lossy().into_owned(),
                env: Some(vec![("PATH".to_owned(), "/usr/bin:/bin".to_owned())]),
                project_root: "/proj root".to_owned(),
                compose_path: "/proj root/compose.yaml".to_owned(),
                project_name: Some("sb1".to_owned()),
            },
            override_path: "/work/compose.override.yaml".to_owned(),
            sandbox_id: "sb1".to_owned(),
        }
    }
    fn tools(&self, check: SelfCheck, limits: ExecLimits) -> Arc<ServiceTools> {
        Arc::new(ServiceTools::new(Ok(self.target()), Ok(check), limits, Arc::new(NotRunningYet)))
    }
    fn argv(&self) -> Vec<String> {
        let bytes = std::fs::read(self.dir.path().join("argv.bin")).unwrap_or_default();
        let mut items: Vec<String> = bytes.split(|byte| *byte == 0).map(|part| String::from_utf8_lossy(part).into_owned()).collect();
        items.pop();
        items
    }
    fn count(&self) -> usize {
        std::fs::read_to_string(self.dir.path().join("n")).ok().and_then(|text| text.trim().parse().ok()).unwrap_or(0)
    }
    fn pid(&self) -> Option<u32> {
        std::fs::read_to_string(self.dir.path().join("pid")).ok().and_then(|text| text.trim().parse().ok())
    }
}

fn alive(pid: u32) -> bool {
    std::process::Command::new("kill").args(["-0", &pid.to_string()]).stderr(std::process::Stdio::null()).status().map(|status| status.success()).unwrap_or(false)
}

fn limits(timeout_ms: u64, stream_limit: usize) -> ExecLimits {
    ExecLimits { timeout: Duration::from_millis(timeout_ms), stream_limit }
}

impl Rig {
    async fn call_body(&self, body: Arc<dyn ToolBody>, name: &str, args: Value) -> Result<ToolOutcome, String> {
        let deps = self.deps(body, PROJECT);
        tokio::time::timeout(TIMEOUT, run_terminal_tool(deps, name.to_owned(), args.to_string())).await.expect("도구 호출이 제때 끝나지 않았습니다")
    }
    fn tool_result(&self) -> Value {
        self.host.events().iter().rev().find(|event| event["event"]["type"] == "tool_result").map(|event| event["event"].clone()).expect("tool_result가 없다")
    }
}

#[tokio::test]
async fn run_in_service는_인자_배열을_셸_없이_그대로_넘기고_compose_대상은_세션의_값이다() {
    let fake = FakeExec::new("printf out\n");
    let r = rig();
    r.open("고쳐 주세요").await;
    // 공백·따옴표·`;`·`$()`·`-`로 시작하는 인자·글로브. 셸이 끼면 인자 경계나 글자가 달라진다
    let command = ["echo", "a b", "it's \"q\"; $(touch pwned) `id`", "$HOME", "--privileged", "-u", "root", "*", "", "줄\n바꿈"];
    let outcome = r.call_body(fake.tools(SelfCheck::Full, ExecLimits::default()), "run_in_service", json!({"service": "app", "command": command})).await.unwrap();
    assert!(outcome.ok, "{}", outcome.content);
    let mut expected: Vec<String> = ["compose", "--project-name", "sb1", "--project-directory", "/proj root", "--file", "/proj root/compose.yaml", "--file", "/work/compose.override.yaml", "exec", "-T", "app"].iter().map(|text| (*text).to_owned()).collect();
    expected.extend(command.iter().map(|text| (*text).to_owned()));
    assert_eq!(fake.argv(), expected);
    assert!(!std::path::Path::new("pwned").exists());
}

#[tokio::test]
async fn 출력_형식과_자르기와_ok는_종료_코드로_정해지고_이벤트가_길이를_낸다() {
    let big = "한글 출력 줄\n".repeat(300);
    let r = rig();
    r.open("고쳐 주세요").await;
    // 성공 + lean: 800자로 자른다. full이면 6000자 예산이라 자르지 않는다
    let ok_fake = FakeExec::new("cat \"$(dirname \"$0\")/big.txt\"\n");
    std::fs::write(ok_fake.dir.path().join("big.txt"), &big).unwrap();
    let lean = r.call_body(ok_fake.tools(SelfCheck::Lean, ExecLimits::default()), "run_in_service", svc(&["x"])).await.unwrap();
    let raw = format!("exit code 0\n--- stdout\n{big}\n--- stderr\n");
    assert!(lean.ok);
    assert_eq!(lean.content, assemble(0, &big, "", SelfCheck::Lean).content);
    assert!(guard_js::utf16_len(&lean.content) < 900 && lean.content.contains("생략"), "{}", lean.content);
    let event = r.tool_result();
    assert_eq!(event["rawChars"], guard_js::utf16_len(&raw));
    assert_eq!(event["chars"], guard_js::utf16_len(&lean.content));
    let full = r.call_body(ok_fake.tools(SelfCheck::Full, ExecLimits::default()), "run_in_service", json!({"service": "app", "command": ["y"]})).await.unwrap();
    assert_eq!(full.content, raw, "full은 6000자 안이라 그대로다");
    // 실패는 lean이어도 6000자 예산이다. ok는 종료 코드가 0일 때만이다
    let fail_fake = FakeExec::new("cat \"$(dirname \"$0\")/big.txt\"\necho boom >&2\nexit 3\n");
    std::fs::write(fail_fake.dir.path().join("big.txt"), "가".repeat(7000)).unwrap();
    let failed = r.call_body(fail_fake.tools(SelfCheck::Lean, ExecLimits::default()), "run_in_service", json!({"service": "app", "command": ["z"]})).await.unwrap();
    assert!(!failed.ok);
    assert!(failed.content.starts_with("exit code 3\n"), "{}", failed.content);
    assert!(guard_js::utf16_len(&failed.content) > 5000 && guard_js::utf16_len(&failed.content) < 6200, "{}", guard_js::utf16_len(&failed.content));
    assert_eq!(r.tool_result()["ok"], false);
}

#[tokio::test]
async fn 스트림_상한에서_읽는_중에_끊고_자식을_죽이며_잘렸다고_알린다() {
    // 끝나지 않는 출력. 상한을 읽은 뒤에 재는 구현이면 이 시험은 끝나지 않는다
    let fake = FakeExec::new("while true; do printf xxxxxxxxxxxxxxxx; done\n");
    let r = rig();
    r.open("고쳐 주세요").await;
    let started = std::time::Instant::now();
    let outcome = r.call_body(fake.tools(SelfCheck::Full, limits(60_000, 200)), "run_in_service", svc(&["x"])).await.unwrap();
    assert!(started.elapsed() < Duration::from_secs(20), "{:?}", started.elapsed());
    assert!(!outcome.ok && outcome.content.starts_with("exit code 1\n"), "{}", outcome.content);
    assert!(outcome.content.contains("200바이트 상한"), "{}", outcome.content);
    assert!(outcome.content.contains(&"x".repeat(200)) && !outcome.content.contains(&"x".repeat(201)), "{}", outcome.content);
    wait_until("자식 종료", || !alive(fake.pid().unwrap())).await;
    // stderr가 넘쳐도 같다(stdout만 보지 않는다)
    let err_fake = FakeExec::new("while true; do printf yyyyyyyyyyyyyyyy >&2; done\n");
    let outcome = r.call_body(err_fake.tools(SelfCheck::Full, limits(60_000, 200)), "run_in_service", json!({"service": "app", "command": ["y"]})).await.unwrap();
    assert!(!outcome.ok && outcome.content.contains("200바이트 상한"), "{}", outcome.content);
    wait_until("자식 종료", || !alive(err_fake.pid().unwrap())).await;
}

#[tokio::test]
async fn 시간_상한이_지나면_자식을_죽이고_실패로_돌려준다() {
    let fake = FakeExec::new("printf early\nexec sleep 60\n");
    let r = rig();
    r.open("고쳐 주세요").await;
    let started = std::time::Instant::now();
    let outcome = r.call_body(fake.tools(SelfCheck::Full, limits(400, STREAM_LIMIT_FOR_TEST)), "run_in_service", svc(&["x"])).await.unwrap();
    assert!(started.elapsed() < Duration::from_secs(20), "{:?}", started.elapsed());
    assert_eq!(outcome, ToolOutcome { ok: false, content: "exit code 1\n--- stdout\nearly\n--- stderr\nThe operation was aborted".to_owned() });
    wait_until("자식 종료", || !alive(fake.pid().unwrap())).await;
}

const STREAM_LIMIT_FOR_TEST: usize = 16 * 1024 * 1024;

#[tokio::test]
async fn 취소_신호가_서면_자식을_죽인다_세션_중지_실행_취소_턴_끝_시간_상한_모두() {
    for which in ["stop", "cancel", "deadline"] {
        let fake = FakeExec::new("exec sleep 60\n");
        let r = Arc::new(rig());
        let run = r.open("고쳐 주세요").await;
        let call = { let (r, body) = (r.clone(), fake.tools(SelfCheck::Full, ExecLimits::default())); tokio::spawn(async move { r.call_body(body, "run_in_service", svc(&["x"])).await }) };
        wait_until("자식이 뜸", || fake.pid().is_some_and(alive)).await;
        let pid = fake.pid().unwrap();
        match which {
            "stop" => r.host.stop.cancel(),
            "cancel" => run.cancel.cancel(),
            _ => run.deadline.cancel(),
        }
        let outcome = tokio::time::timeout(Duration::from_secs(20), call).await.unwrap_or_else(|_| panic!("{which}: 신호가 서도 끝나지 않았다")).unwrap().unwrap();
        assert!(!outcome.ok, "{which}: {}", outcome.content);
        wait_until("자식 종료", || !alive(pid)).await;
    }
}

#[tokio::test]
async fn 이미_닫힌_실행에서는_자식을_띄우지_않는다() {
    let fake = FakeExec::new("printf out\n");
    let r = rig();
    let run = r.open("고쳐 주세요").await;
    // 최종 판정 뒤 본체가 부를 때 이미 서 있는 신호: 본체를 직접 부른다
    run.cancel.cancel();
    let host: &dyn PreToolHost = &*r.host;
    let ctx = ToolCtx { host, run: &run };
    let outcome = fake.tools(SelfCheck::Full, ExecLimits::default()).run("run_in_service", &js(&svc(&["x"])), &ctx).await.unwrap();
    assert_eq!(outcome, BodyOutcome { ok: false, content: TERMINAL_RUN_CLOSED_DENY.to_owned(), raw_chars: None });
    assert_eq!(fake.count(), 0);
}

#[tokio::test]
async fn 컨테이너가_없으면_복구하지_않고_안내를_붙여_돌려주고_docker가_없으면_그대로_실패다() {
    let fake = FakeExec::new("echo 'service \"app\" is not running' >&2\nexit 1\n");
    let r = rig();
    r.open("고쳐 주세요").await;
    let outcome = r.call_body(fake.tools(SelfCheck::Full, ExecLimits::default()), "run_in_service", svc(&["x"])).await.unwrap();
    assert!(!outcome.ok);
    assert_eq!(outcome.content, format!("exit code 1\n--- stdout\n\n--- stderr\nservice \"app\" is not running\n\n{INFRA_NOTE}"));
    assert_eq!(fake.count(), 1, "자동 복구를 하지 않는다: docker는 exec 한 번뿐이다");
    assert!(!INFRA_NOTE.contains("다시 올렸습니다") && !INFRA_NOTE.contains("올리지 못했습니다"));
    // 명령 자신이 같은 말을 내도 이 서비스의 꺼짐 글이 아니면 안내를 붙이지 않는다
    let other = FakeExec::new("echo 'nginx is not running' >&2\nexit 1\n");
    let outcome = r.call_body(other.tools(SelfCheck::Full, ExecLimits::default()), "run_in_service", json!({"service": "app", "command": ["service", "nginx", "status"]})).await.unwrap();
    assert!(!outcome.content.contains(INFRA_NOTE), "{}", outcome.content);
    // docker 실행 파일이 없다
    let mut target = fake.target();
    target.compose.docker_bin = "/nonexistent/docker".to_owned();
    let tools: Arc<dyn ToolBody> = Arc::new(ServiceTools::new(Ok(target), Ok(SelfCheck::Full), ExecLimits::default(), Arc::new(NotRunningYet)));
    let outcome = r.call_body(tools, "run_in_service", json!({"service": "app", "command": ["q"]})).await.unwrap();
    assert!(!outcome.ok && outcome.content.contains("ENOENT") && !outcome.content.contains(INFRA_NOTE), "{}", outcome.content);
}

#[tokio::test]
async fn 읽지_못한_대상_자가_확인_값과_a로_시작하는_서비스_이름은_docker를_부르지_않고_거절한다() {
    let fake = FakeExec::new("printf out\n");
    let r = rig();
    r.open("고쳐 주세요").await;
    let broken: Arc<dyn ToolBody> = Arc::new(ServiceTools::new(Err("샌드박스 설정을 읽지 못했습니다: x".to_owned()), Ok(SelfCheck::Full), ExecLimits::default(), Arc::new(NotRunningYet)));
    assert_eq!(r.call_body(broken, "run_in_service", svc(&["x"])).await.unwrap(), ToolOutcome { ok: false, content: "샌드박스 설정을 읽지 못했습니다: x".to_owned() });
    let bad_check: Arc<dyn ToolBody> = Arc::new(ServiceTools::new(Ok(fake.target()), Err("B_STUDIO_SELF_CHECK는 full 또는 lean이어야 합니다 (지금 값: bogus)".to_owned()), ExecLimits::default(), Arc::new(NotRunningYet)));
    assert!(!r.call_body(bad_check, "run_in_service", svc(&["x"])).await.unwrap().ok);
    // 서비스 이름이 `-`로 시작하면 compose 옵션으로 읽힐 수 있다: 입력 검사를 통과한 이름이어도 본체가 거절한다
    let project = PROJECT.replace(r#"["web",{"port":3001}]"#, r#"["-web",{"port":3001}]"#);
    let deps = r.deps(fake.tools(SelfCheck::Full, ExecLimits::default()), &project);
    let outcome = run_terminal_tool(deps, "run_in_service".to_owned(), json!({"service": "-web", "command": ["x"]}).to_string()).await.unwrap();
    assert!(!outcome.ok && outcome.content.contains("옵션으로 읽힐"), "{}", outcome.content);
    assert_eq!(fake.count(), 0);
    // 자가 확인 값 읽기
    let env = |value: Option<&str>| bstudio_server::auth::Env::from_pairs(value.map(|text| ("B_STUDIO_SELF_CHECK", text)));
    assert_eq!(self_check_of(&env(None)), Ok(SelfCheck::Lean));
    assert_eq!(self_check_of(&env(Some(" lean "))), Ok(SelfCheck::Lean));
    assert_eq!(self_check_of(&env(Some(""))), Ok(SelfCheck::Lean));
    assert_eq!(self_check_of(&env(Some("full"))), Ok(SelfCheck::Full));
    assert_eq!(self_check_of(&env(Some("Full"))), Err("B_STUDIO_SELF_CHECK는 full 또는 lean이어야 합니다 (지금 값: Full)".to_owned()));
}

#[tokio::test]
async fn 같은_명령_두_번은_두_번째가_참조로_바뀌고_다른_도구는_계속_거절이다() {
    let fake = FakeExec::new("printf same\n");
    let r = rig();
    r.open("고쳐 주세요").await;
    let tools = fake.tools(SelfCheck::Full, ExecLimits::default());
    let first = r.call_body(tools.clone(), "run_in_service", svc(&["echo"])).await.unwrap();
    assert_eq!(first.content, "exit code 0\n--- stdout\nsame\n--- stderr\n");
    let second = r.call_body(tools.clone(), "run_in_service", svc(&["echo"])).await.unwrap();
    assert_eq!(second.content, "(앞의 1번째 호출 결과와 같습니다)");
    assert!(second.ok);
    let event = r.tool_result();
    assert_eq!(event["rawChars"], guard_js::utf16_len(&first.content), "참조로 바뀌어도 rawChars는 자르기 전 길이다");
    assert_eq!(fake.count(), 2, "본체는 두 번 다 돈다");
    assert_eq!(r.call_body(tools, "service_stats", json!({})).await, fail_text(&format!("[b-studio] service_stats: {NOT_RUNNING_YET}")));
    assert_eq!(fake.count(), 2);
}

#[tokio::test]
async fn 가림은_자르기_앞이다_자른_뒤에_가리면_잘린_값이_남는다() {
    // 값이 자르기 경계에 걸리게 둔다. 가림 → 조립 → 자르기면 값 전체가 이름 표시로 바뀐 뒤 잘리고, 자르기 → 가림이면 잘린 값 조각이 그대로 남는다
    let secret = "SECRET-VALUE-0123456789";
    // 원문(`exit code 0\n--- stdout\n` 23자 뒤)에서 값이 앞 25%(1500자)의 끝에 걸치게 둔다. 6000자 예산 밖이라 가운데는 잘려 나간다
    let filler = "f".repeat(1500 - 23 - 10);
    let fake = FakeExec::new(&format!("printf '%s' '{filler}{secret}{}'\n", "g".repeat(9000)));
    let r = rig();
    r.open("고쳐 주세요").await;
    let target = fake.target();
    let tools: Arc<dyn ToolBody> = Arc::new(ServiceTools::new(Ok(target), Ok(SelfCheck::Full), ExecLimits::default(), Arc::new(NotRunningYet)).with_redactor(bstudio_guard::secrets::Redactor::new(vec![("K".to_owned(), secret.to_owned())])));
    let outcome = r.call_body(tools, "run_in_service", svc(&["x"])).await.unwrap();
    assert!(outcome.content.contains("[K 가림]"), "가림 표시가 없다");
    assert!(!outcome.content.contains("SECRET"), "잘린 값 조각이 남았다");
    assert!(outcome.content.contains("생략"), "자르지 않았다: 시험이 경계를 보지 못한다");
    // 진짜 세션 길은 가림이 비어 있다: 같은 글이 바뀌지 않는다
    let plain = r.call_body(fake.tools(SelfCheck::Full, ExecLimits::default()), "run_in_service", json!({"service": "app", "command": ["y"]})).await.unwrap();
    assert!(plain.content.contains("f") && !plain.content.contains("가림]"));
}

#[tokio::test]
async fn 시크릿_세션은_run_in_service도_거절하고_docker를_부르지_않는다() {
    let fake = FakeExec::new("printf out\n");
    let r = rig();
    let secret = PROJECT.replace(r#""secrets":[]"#, r#""secrets":[{"name":"K"}]"#);
    let deps = r.deps(fake.tools(SelfCheck::Full, ExecLimits::default()), &secret);
    let outcome = run_terminal_tool(deps, "run_in_service".to_owned(), svc(&["x"]).to_string()).await.unwrap();
    assert_eq!(outcome, ToolOutcome { ok: false, content: format!("[b-studio] run_in_service: {SECRET_SESSION}") });
    assert_eq!(fake.count(), 0);
}

#[tokio::test]
async fn 본체가_패닉해도_tool_result를_내고_자식은_남지_않는다() {
    // 본체의 Future가 버려질 때(패닉 포함) `kill_on_drop`으로 자식이 죽는다
    struct Panicky(Arc<dyn ToolBody>);
    impl ToolBody for Panicky {
        fn run<'a>(&'a self, name: &'a str, args: &'a JsValue, ctx: &'a ToolCtx<'a>) -> BoxFut<'a, Result<BodyOutcome, String>> {
            Box::pin(async move {
                let inner = self.0.run(name, args, ctx);
                tokio::pin!(inner);
                tokio::select! {
                    _ = &mut inner => unreachable!("자식은 60초 잔다"),
                    () = tokio::time::sleep(Duration::from_millis(500)) => panic!("본체 패닉(시험)"),
                }
            })
        }
    }
    let fake = FakeExec::new("exec sleep 60\n");
    let r = rig();
    r.open("고쳐 주세요").await;
    let outcome = r.call_body(Arc::new(Panicky(fake.tools(SelfCheck::Full, ExecLimits::default()))), "run_in_service", svc(&["x"])).await.unwrap();
    assert!(!outcome.ok && outcome.content.contains("비정상"), "{}", outcome.content);
    assert_eq!(r.tool_result()["ok"], false);
    wait_until("자식 종료", || !alive(fake.pid().unwrap())).await;
}

// ── 벡터 차등(진짜 TS) ──

const RUN_VECTORS: &str = include_str!("vectors/run-in-service-vectors.json");

/// 진짜 TS `executeTool`의 `run_in_service` 갈래(가짜 샌드박스 `exec`)가 낸 `ok`·`content`·`rawChars`를 Rust의 `assemble`과 견준다
#[test]
fn 출력_조립은_진짜_ts_run_in_service와_같다() {
    let vectors: Value = serde_json::from_str(RUN_VECTORS).unwrap();
    let cases = vectors["cases"].as_array().unwrap();
    assert!(cases.len() >= 30);
    let mut clipped = 0;
    for case in cases {
        let mode = if case["selfCheck"] == "lean" { SelfCheck::Lean } else { SelfCheck::Full };
        let got = assemble(case["exitCode"].as_i64().unwrap(), case["stdout"].as_str().unwrap(), case["stderr"].as_str().unwrap(), mode);
        let name = format!("{} / {}", case["name"], case["selfCheck"]);
        assert_eq!(got.ok, case["ok"].as_bool().unwrap(), "{name}: ok");
        assert_eq!(got.content, case["content"].as_str().unwrap(), "{name}: content");
        assert_eq!(got.raw_chars, Some(case["rawChars"].as_u64().unwrap() as usize), "{name}: rawChars");
        if got.content.contains("생략") {
            clipped += 1;
        }
    }
    assert!(clipped >= 10, "자른 칸이 너무 적다: {clipped}");
}

// ── 진짜 세션: 세션 중지가 서면 돌던 exec의 자식이 죽는다(첫 exec는 켜기의 프로세스 기준선, 둘째가 이 도구의 exec) ──

#[tokio::test]
async fn 진짜_세션에서_세션을_멈추면_멈춘_exec의_자식이_죽고_호출이_돌아온다() {
    let _serial = SERIAL.lock().await;
    let world = World::new().await;
    let engine = start(&world, false).await;
    let session = make_session(&world, &engine, with(success_answers(), &[("exec.app.2.hang", "")])).await;
    let handlers: Arc<dyn GatewayHandlers> = engine.app.terminal_handlers(&session.id).await.unwrap();
    let call = { let handlers = handlers.clone(); tokio::spawn(async move { handlers.run_tool("run_in_service", r#"{"service":"app","command":["sleep","999"]}"#).await }) };
    wait_until("exec가 멈춰 있음", || world.bin.join("hang.pid").exists()).await;
    let pid: u32 = std::fs::read_to_string(world.bin.join("hang.pid")).unwrap().trim().parse().unwrap();
    assert!(alive(pid));
    stop(&engine, &session.id).await;
    let outcome = tokio::time::timeout(Duration::from_secs(30), call).await.expect("세션을 멈춰도 호출이 끝나지 않았다").unwrap().unwrap();
    assert!(!outcome.ok, "{}", outcome.content);
    wait_until("자식 종료", || !alive(pid)).await;
}
