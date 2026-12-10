//! 체크포인트 저장 상태 부품(H6d-1, ADR-320, #1764)을 본다. 어디에도 잇지 않았다: 시험이 새 함수를 직접 부른다.
//!
//! - 진짜 TS가 만든 벡터(`vectors/checkpoint-state-vectors.json`, 생성기 `gen-checkpoint-state-vectors.ts`): 증거 기준 체크포인트 고르기, 게이트 기록(`Workflow-Passed`) 조건, 저장 파일을 읽을 때의 `gatedCheckpoints` 거름.
//!   저장 파일 본문(`gatedCheckpoints` 키)은 `vectors/create-reads-vectors.json`의 스냅샷 사례가 진짜 TS의 `persistedBody`·`splitPersisted`와 견준다(`engine_create_reads.rs`).
//! - 진짜 세션 + 가짜 docker(`vectors/boot-fake-docker.sh`): `checkpoint` 이벤트 기록 도우미가 목록·이벤트·저장 파일을 함께 바꾸는지.
//! - 가짜 호스트 + 진짜 수명 코어: 저장 중 실행(`RunSlot::saving_run`)이 닫기와 겹칠 때.
//! 모든 폴더는 임시 폴더다. 진짜 docker·실제 GitHub·모델·3000번 포트를 쓰지 않는다.
#![allow(dead_code, unused_imports)]
mod common;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::Arc;
use std::time::Duration;

use jangseung_server::auth::Env;
use jangseung_server::engine::sandbox_boot::{screen_project, BootOptions, BootRequest, ReadinessOverride};
use jangseung_server::engine::session_effects::{emit_notice, schedule_persist};
use jangseung_server::engine::serve::EngineApp;
use jangseung_server::engine::terminal_gateway::{GatewayHandlers, ToolOutcome};
use jangseung_server::proxy::{engine_router, serve, AuthGate};
use common::{raw_request, RawResponse};
use serde_json::Value;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::oneshot;

static SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

const FAKE_DOCKER: &str = include_str!("vectors/boot-fake-docker.sh");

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
            ("JANGSEUNG_AGENT_GATEWAY_DIR".to_owned(), self.root.join("gateway").to_string_lossy().into_owned()),
            ("TMPDIR".to_owned(), self.root.join("tmp").to_string_lossy().into_owned()),
            ("JANGSEUNG_LOCAL_TOKEN_FILE".to_owned(), self.root.join("local-token/token").to_string_lossy().into_owned()),
            ("JANGSEUNG_PROJECTS_DIR".to_owned(), self.projects.to_string_lossy().into_owned()),
            ("JANGSEUNG_PROJECT_REGISTRY".to_owned(), self.root.join("registry.json").to_string_lossy().into_owned()),
            ("JANGSEUNG_MODEL_DEFAULTS_FILE".to_owned(), self.root.join("model-defaults.json").to_string_lossy().into_owned()),
            ("JANGSEUNG_MODE".to_owned(), "claude-code".to_owned()),
            ("JANGSEUNG_USAGE_DIR".to_owned(), self.root.join("usage").to_string_lossy().into_owned()),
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
            ("JANGSEUNG_GIT_AUTHOR_NAME".to_owned(), "b-studio".to_owned()),
            ("JANGSEUNG_GIT_AUTHOR_EMAIL".to_owned(), "b-studio@example.invalid".to_owned()),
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
    let token_file = jangseung_server::engine::local_token::create(&env).unwrap();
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
    make_session_with_config(world, engine, "{\"name\":\"x\",\"services\":{\"app\":{},\"b-studio-edge\":{}}}", answers).await
}

async fn make_session_with_config(world: &World, engine: &Engine, config: &str, answers: Vec<(String, String)>) -> Session {
    world.answers(&[("config.out".to_owned(), config.to_owned())]);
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



/// 이벤트 통로를 열어 두고 받은 글을 모은다
struct EventTap {
    got: Arc<std::sync::Mutex<Vec<u8>>>,
    task: tokio::task::JoinHandle<()>,
}

impl EventTap {
    async fn open(engine: &Engine, id: &str) -> EventTap {
        let mut stream = TcpStream::connect(("127.0.0.1", engine.port)).await.unwrap();
        stream.write_all(format!("GET /api/sessions/{id}/events HTTP/1.1\r\nHost: localhost:3000\r\nCookie: b_studio_local={}\r\n\r\n", engine.token).as_bytes()).await.unwrap();
        let got = Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = got.clone();
        let task = tokio::spawn(async move {
            let mut chunk = [0u8; 8192];
            loop {
                match stream.read(&mut chunk).await {
                    Ok(0) | Err(_) => return,
                    Ok(n) => sink.lock().unwrap().extend_from_slice(&chunk[..n]),
                }
            }
        });
        let tap = EventTap { got, task };
        wait_until("되감기 열의 끝", || tap.frames().iter().any(|frame| frame["type"] == "snapshot_sync")).await;
        tap
    }

    fn text(&self) -> String {
        String::from_utf8_lossy(&self.got.lock().unwrap()).into_owned()
    }

    fn frames(&self) -> Vec<Value> {
        self.text().lines().filter_map(|line| line.strip_prefix("data: ")).filter_map(|data| serde_json::from_str(data).ok()).collect()
    }

    /// `snapshot_sync` 뒤에 온 `notice`의 글
    fn notices(&self) -> Vec<String> {
        let frames = self.frames();
        let at = frames.iter().position(|frame| frame["type"] == "snapshot_sync").expect("snapshot_sync");
        frames[at + 1..].iter().filter(|frame| frame["type"] == "notice").map(|frame| frame["text"].as_str().unwrap_or("").to_owned()).collect()
    }
}

impl Drop for EventTap {
    fn drop(&mut self) {
        self.task.abort();
    }
}

const RELOADED_YAML: &str = "version: 1\nname: renamed\nworkflow:\n  required: [implement, checkpoint]\nservices:\n  app:\n    source: managed\n    template: nextjs\n    path: app\n    port: 3000\n    preview: browser\n    ready: { path: /, timeoutSeconds: 20 }\n";

async fn fresh() -> (World, Engine, Session) {
    let world = World::new().await;
    let engine = start(&world, false).await;
    let session = make_session(&world, &engine, success_answers()).await;
    (world, engine, session)
}

// ═════════════════════════ 시험 ═════════════════════════

use jangseung_guard::js_json::{self, JsValue};
use jangseung_server::engine::checkpoint_state::{evidence_base_checkpoint, gates_checkpoint, is_evidence_neutral_checkpoint, read_gated_checkpoints, record_checkpoint};
use serde_json::json;

const VECTORS: &str = include_str!("vectors/checkpoint-state-vectors.json");

fn vectors() -> Value {
    serde_json::from_str(VECTORS).expect("벡터")
}

fn js(value: &Value) -> JsValue {
    js_json::parse(&value.to_string()).expect("JS 값")
}

fn strings(value: &Value) -> Vec<String> {
    value.as_array().unwrap().iter().map(|item| item.as_str().unwrap().to_owned()).collect()
}

fn is_sha(text: &str) -> bool {
    text.len() == 40 && text.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

// ── 벡터: 순수 함수 ──

#[test]
fn 증거_기준_체크포인트_고르기가_진짜_ts와_같다() {
    let vectors = vectors();
    let cases = vectors["evidenceBase"].as_array().unwrap();
    assert!(cases.len() >= 20, "사례 수 하한: {}", cases.len());
    for case in cases {
        let list: Vec<JsValue> = case["checkpoints"].as_array().unwrap().iter().map(js).collect();
        let picked = evidence_base_checkpoint(&list).and_then(|checkpoint| checkpoint.prop("sha")).and_then(JsValue::as_str).map(str::to_owned);
        assert_eq!(picked, case["expected"].as_str().map(str::to_owned), "{}", case["name"]);
    }
}

#[test]
fn 증거에_영향을_주지_않는_체크포인트_판정이_진짜_ts와_같다() {
    let vectors = vectors();
    let cases = vectors["evidenceNeutral"].as_array().unwrap();
    assert!(cases.len() >= 40, "사례 수 하한: {}", cases.len());
    let neutral = cases.iter().filter(|case| case["expected"] == true).count();
    assert!(neutral >= 5 && neutral < cases.len() - 5, "중립인 사례와 아닌 사례가 모두 있어야 한다: {neutral}/{}", cases.len());
    for case in cases {
        assert_eq!(is_evidence_neutral_checkpoint(&js(&case["checkpoint"])), case["expected"].as_bool().unwrap(), "{}", case["name"]);
    }
}

#[test]
fn 게이트_기록_조건이_진짜_ts와_같다() {
    let vectors = vectors();
    let cases = vectors["gatedTrailer"].as_array().unwrap();
    assert!(cases.len() >= 10, "사례 수 하한: {}", cases.len());
    assert!(cases.iter().any(|case| case["expected"] == true) && cases.iter().any(|case| case["expected"] == false));
    for case in cases {
        assert_eq!(gates_checkpoint(&strings(&case["trailers"])), case["expected"].as_bool().unwrap(), "{}", case["name"]);
    }
}

#[test]
fn 저장_파일의_게이트_목록은_배열이_아니거나_글자가_아니면_믿지_않는다() {
    let vectors = vectors();
    let cases = vectors["gatedRead"].as_array().unwrap();
    assert!(cases.len() >= 8, "사례 수 하한: {}", cases.len());
    for case in cases {
        let value = if case["hasKey"] == true { Some(js(&case["value"])) } else { None };
        let read = read_gated_checkpoints(value.as_ref());
        // Node는 글자면 무엇이든 남긴다. 이 엔진은 거기에 더해 40자리 16진수가 아닌 글자도 버린다(막는 쪽으로만 다르다)
        let expected: Vec<String> = case["expected"].as_array().map(|list| list.iter().map(|sha| sha.as_str().unwrap().to_owned()).filter(|sha| is_sha(sha)).collect()).unwrap_or_default();
        assert_eq!(read, expected, "{}", case["name"]);
    }
}

#[test]
fn 저장_파일의_게이트_목록은_모르는_값을_게이트를_거친_것으로_읽지_않는다() {
    let good = "a".repeat(40);
    let read = |value: Value| read_gated_checkpoints(Some(&js(&value)));
    // Node는 남기지만 sha가 아닌 글자는 어떤 체크포인트와도 맞지 않으니 이 엔진은 버린다
    assert_eq!(read(json!([good, "HEAD", "", "A".repeat(40), "a".repeat(39), "a".repeat(41), "g".repeat(40), format!("{good} ")])), [good.clone()]);
    for value in [json!(null), json!(1), json!(true), json!("a".repeat(40)), json!({"0": "a".repeat(40)}), json!([[good.clone()], {"sha": good.clone()}, 7, null])] {
        assert!(read(value.clone()).is_empty(), "{value}");
    }
    assert!(read_gated_checkpoints(None).is_empty());
}

#[test]
fn 증거_판정은_모르는_모양이면_건너뛰지_않는다() {
    let neutral = |value: Value| is_evidence_neutral_checkpoint(&js(&value));
    let req = "docs/requirements.md";
    assert!(neutral(json!({"verify": "docs", "files": [req]})));
    // 파일 목록이 배열이 아니거나 글자가 아닌 것이 섞였다(Node는 던지거나 거절한다): 중립이 아니다
    for value in [
        json!({"verify": "docs", "files": req}),
        json!({"verify": "docs", "files": null}),
        json!({"verify": "docs", "files": {"0": req, "length": 1}}),
        json!({"verify": "docs", "files": [req, 1]}),
        json!({"verify": "docs", "files": [[req]]}),
        json!({"verify": true, "files": [req]}),
        json!({"verify": ["docs"], "files": [req]}),
        json!({"verify": "docs", "files": [req], "outsideFiles": false}),
        json!({"verify": "docs", "files": [req], "outsideFiles": [0]}),
        json!({"verify": "docs", "files": [req], "outsideFiles": 0.5}),
        json!({"verify": "docs", "files": [req], "outsideFiles": -1}),
        json!(null),
        json!("docs"),
        json!([]),
    ] {
        assert!(!neutral(value.clone()), "{value}");
    }
    // 중립이 아닌 것이 하나도 없으면 가장 오래된 것, 모르는 모양의 항목은 중립이 아니라서 기준이 된다
    let list = [js(&json!({"sha": "n0", "verify": "docs", "files": [req]})), js(&json!("이상한 항목"))];
    assert_eq!(evidence_base_checkpoint(&list).map(|item| item.as_str().map(str::to_owned)), Some(Some("이상한 항목".to_owned())));
    assert!(evidence_base_checkpoint(&[]).is_none());
}

// ── 진짜 세션: 이벤트 기록 도우미 ──

fn first_checkpoint_sha(engine: &Engine, id: &str) -> String {
    snapshot_checkpoints(engine, id).first().and_then(|checkpoint| checkpoint.prop("sha")).and_then(JsValue::as_str).unwrap().to_owned()
}

fn snapshot_checkpoints(engine: &Engine, id: &str) -> Vec<JsValue> {
    let (_, shared) = engine.app.live_session(id).expect("세션");
    let table = shared.lock().unwrap();
    match table.get(id).unwrap().snapshot().prop("checkpoints") {
        Some(JsValue::Arr(list)) => list.clone(),
        other => panic!("checkpoints가 없습니다: {other:?}"),
    }
}

fn new_checkpoint(sha: &str, files: &[&str]) -> Value {
    json!({"sha": sha, "shortSha": &sha[..8], "message": "요청: 시험", "at": "2026-12-10T00:00:00.000Z", "files": files})
}

#[tokio::test]
async fn 체크포인트를_기록하면_목록_앞에_더하고_이벤트를_내고_게이트_기록은_저장_파일에_실린다() {
    let _serial = SERIAL.lock().await;
    let (world, engine, session) = fresh().await;
    let (boot, shared) = engine.app.live_session(&session.id).unwrap();
    let first = first_checkpoint_sha(&engine, &session.id);
    assert!(world.stored(&session.id).get("gatedCheckpoints").is_none(), "시험의 전제: 처음에는 키가 없다");
    let tap = EventTap::open(&engine, &session.id).await;

    let gated = "1".repeat(40);
    let plain = "2".repeat(40);
    let trailers = vec!["Workflow-Passed: implement, run".to_owned(), "Workflow-Verify: light".to_owned()];
    record_checkpoint(&boot, &shared, &session.id, "run-1", &new_checkpoint(&gated, &["app/a.ts"]), &trailers).unwrap().unwrap().await.unwrap();
    record_checkpoint(&boot, &shared, &session.id, "run-2", &new_checkpoint(&plain, &["app/b.ts"]), &["Workflow-Verify: docs".to_owned()]).unwrap().unwrap().await.unwrap();
    let gated_again = "3".repeat(40);
    record_checkpoint(&boot, &shared, &session.id, "run-3", &new_checkpoint(&gated_again, &["app/c.ts"]), &trailers).unwrap().unwrap().await.unwrap();

    // 목록: 최신이 앞이다
    let list = snapshot_checkpoints(&engine, &session.id);
    let shas: Vec<&str> = list.iter().map(|item| item.prop("sha").and_then(JsValue::as_str).unwrap()).collect();
    assert_eq!(shas, [gated_again.as_str(), plain.as_str(), gated.as_str(), first.as_str()]);
    // 게이트 기록: 트레일러가 있는 것만
    assert_eq!(boot.gated_checkpoints(), [gated.clone(), gated_again.clone()], "기록한 차례대로 쌓인다");
    // 저장 파일: 키는 게이트를 거친 것만 싣고 Node가 읽는 같은 모양(글자 배열)이다
    let stored = world.stored(&session.id);
    assert_eq!(stored["gatedCheckpoints"], json!([gated, gated_again]));
    assert_eq!(stored["snapshot"]["checkpoints"][0]["sha"], gated_again, "저장 파일의 스냅샷도 같은 목록이다");
    let keys: Vec<&str> = stored.as_object().unwrap().keys().map(String::as_str).collect();
    assert_eq!(keys.last().copied(), Some("gatedCheckpoints"), "Node의 persistedBody처럼 git 뒤에 온다: {keys:?}");
    assert!(keys.iter().position(|key| *key == "git") < keys.iter().position(|key| *key == "gatedCheckpoints"));
    // 이벤트: `{type, runId, checkpoint}`
    wait_until("checkpoint 이벤트 셋", || tap.frames().iter().filter(|frame| frame["type"] == "checkpoint").count() == 3).await;
    let frames: Vec<Value> = tap.frames().into_iter().filter(|frame| frame["type"] == "checkpoint").collect();
    assert_eq!(frames[0]["runId"], "run-1");
    assert_eq!(frames[0]["checkpoint"]["sha"], gated);
    assert_eq!(frames[1]["runId"], "run-2");
    let text = tap.text();
    let raw = text.lines().find(|line| line.contains("\"runId\":\"run-1\"")).unwrap();
    assert!(raw.contains(r#""type":"checkpoint","runId":"run-1","checkpoint":{"#), "키 순서는 Node의 emit과 같다: {raw}");
    stop(&engine, &session.id).await;
}

#[tokio::test]
async fn 게이트_트레일러가_없거나_모양이_다르면_게이트를_거친_것으로_적지_않는다() {
    let _serial = SERIAL.lock().await;
    let (world, engine, session) = fresh().await;
    let (boot, shared) = engine.app.live_session(&session.id).unwrap();
    // 앞 사례의 sha는 모두 다르게
    let cases: [(&str, Vec<String>); 7] = [
        ("3", vec![]),
        ("4", vec!["Workflow-Verify: docs".to_owned()]),
        ("5", vec!["workflow-passed: run".to_owned()]),
        ("6", vec![" Workflow-Passed: run".to_owned()]),
        ("7", vec!["Workflow-Passed run".to_owned()]),
        ("8", vec!["Note: Workflow-Passed: run".to_owned()]),
        ("9", vec!["Workflow-Passed-Extra: run".to_owned()]),
    ];
    for (digit, trailers) in cases {
        let sha = digit.repeat(40);
        record_checkpoint(&boot, &shared, &session.id, "run-x", &new_checkpoint(&sha, &["app/a.ts"]), &trailers).unwrap().unwrap().await.unwrap();
        assert!(boot.gated_checkpoints().is_empty(), "{trailers:?}");
    }
    assert!(world.stored(&session.id).get("gatedCheckpoints").is_none(), "목록이 비면 키가 없다(옛 파일과 바이트가 같다)");
    assert_eq!(snapshot_checkpoints(&engine, &session.id).len(), 8, "체크포인트는 모두 기록됐다");
    stop(&engine, &session.id).await;
}

#[tokio::test]
async fn sha가_아닌_체크포인트는_기록하되_게이트를_거친_것으로_적지_않고_모양이_틀리면_아무것도_바꾸지_않는다() {
    let _serial = SERIAL.lock().await;
    let (world, engine, session) = fresh().await;
    let (boot, shared) = engine.app.live_session(&session.id).unwrap();
    let before = snapshot_checkpoints(&engine, &session.id).len();
    let gated = vec!["Workflow-Passed: run".to_owned()];
    let tap = EventTap::open(&engine, &session.id).await;
    // sha가 없거나 글자가 아니거나 비었다: 오류, 아무것도 바뀌지 않는다
    for bad in [json!({"shortSha": "x"}), json!({"sha": 1}), json!({"sha": ""}), json!({"sha": null}), json!("sha"), json!(null), json!([])] {
        assert!(record_checkpoint(&boot, &shared, &session.id, "run-x", &bad, &gated).is_err(), "{bad}");
    }
    assert!(record_checkpoint(&boot, &shared, "없는-세션", "run-x", &new_checkpoint(&"a".repeat(40), &[]), &gated).is_err());
    assert_eq!(snapshot_checkpoints(&engine, &session.id).len(), before);
    assert!(boot.gated_checkpoints().is_empty());
    assert!(!tap.frames().iter().any(|frame| frame["type"] == "checkpoint"), "오류일 때 이벤트를 내지 않는다");
    // 40자리 16진수가 아닌 sha는 목록에 두되 게이트 기록에는 적지 않는다(저장 파일을 읽는 쪽이 어차피 버린다)
    record_checkpoint(&boot, &shared, &session.id, "run-x", &new_checkpoint("HEAD0000", &[]), &gated).unwrap().unwrap().await.unwrap();
    assert_eq!(snapshot_checkpoints(&engine, &session.id).len(), before + 1);
    assert!(boot.gated_checkpoints().is_empty());
    assert!(world.stored(&session.id).get("gatedCheckpoints").is_none());
    stop(&engine, &session.id).await;
}

#[tokio::test]
async fn 마지막_게이트_검사는_받은_것만_기억하고_이어_받으면_바꾼다() {
    let _serial = SERIAL.lock().await;
    let (_world, engine, session) = fresh().await;
    let (boot, _) = engine.app.live_session(&session.id).unwrap();
    assert!(boot.last_gate_checks().is_none());
    let first = vec![js(&json!({"name": "run", "ok": true}))];
    boot.note_last_gate_checks(first.clone());
    assert_eq!(boot.last_gate_checks(), Some(first));
    let second = vec![js(&json!({"name": "test", "ok": true})), js(&json!({"name": "review", "ok": true}))];
    boot.note_last_gate_checks(second.clone());
    assert_eq!(boot.last_gate_checks(), Some(second));
    stop(&engine, &session.id).await;
}

// ── 가짜 호스트: 저장 중 실행 ──

mod saving {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Arc;

    use jangseung_guard::js_json::JsValue;
    use jangseung_server::engine::terminal_core::BoxFut;
    use jangseung_server::engine::terminal_run::{begin_terminal_run, ActiveRun, BeginOptions, Begun, EligibilityFacts, RunEffects, RunHost, RunSlot};
    use jangseung_session::claim::Phase;
    use jangseung_session::outcome::FinishedStatus;
    use jangseung_session::status::{SessionState, SessionStatus};
    use jangseung_session::terminal::CloseKind;

    pub struct Host {
        pub state: SessionState,
        pub runs: RunSlot,
        next: AtomicU64,
    }

    impl Host {
        pub fn new() -> Arc<Self> {
            Arc::new(Host { state: SessionState::new(SessionStatus::Idle).unwrap(), runs: RunSlot::default(), next: AtomicU64::new(1) })
        }
    }

    impl RunHost for Host {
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
            true
        }
        fn new_run_id(&self) -> Result<String, String> {
            Ok(format!("run{}", self.next.fetch_add(1, Ordering::SeqCst)))
        }
        fn env_var(&self, _name: &str) -> Option<String> {
            None
        }
        fn now_ms(&self) -> u64 {
            1_000
        }
        fn iso_now(&self) -> String {
            "2026-12-10T00:00:00.000Z".to_owned()
        }
        fn owner(&self) -> Option<String> {
            Some("local".to_owned())
        }
        fn tokens(&self) -> Option<JsValue> {
            None
        }
        fn run_backend(&self) -> String {
            "claude-code".to_owned()
        }
        fn allow_check_changes_next(&self) -> bool {
            false
        }
        fn clear_allow_check_changes_next(&self) {}
        fn emit(&self, _event: &JsValue) {}
        fn mirror_busy(&self) {}
        fn start_stall_watch(&self, _stall_ms: u64) {}
        fn watch_cancel(&self, _run: &Arc<ActiveRun>) {}
    }

    pub struct Effects;

    impl RunEffects for Effects {
        fn relaying(&self) -> BoxFut<'_, Result<(), String>> {
            Box::pin(async { Ok(()) })
        }
        fn realign_git(&self) -> BoxFut<'_, Result<(), String>> {
            Box::pin(async { Ok(()) })
        }
        fn pending_fingerprint(&self) -> BoxFut<'_, Result<String, String>> {
            Box::pin(async { Ok("fp".to_owned()) })
        }
        fn live_watch_violation(&self) -> BoxFut<'_, Option<String>> {
            Box::pin(async { None })
        }
    }

    pub async fn open(host: &Arc<Host>) -> Arc<ActiveRun> {
        // 수명 코어가 `ready`가 아니면 열지 않는다: 열린 세션으로 만든다
        match begin_terminal_run(host.as_ref(), &Effects, "요청", BeginOptions { from_prompt: true, read_only: Some(false) }).await.expect("열기") {
            Begun::Opened(run) => run,
            Begun::Busy(why) => panic!("열리지 않았습니다: {why}"),
        }
    }

    pub fn save_phase(host: &Host, run: &ActiveRun, phase: Phase) -> bool {
        host.state.set_phase(run.ticket, phase)
    }

    pub fn close(host: &Host, run: &ActiveRun) -> bool {
        host.state.begin_terminal_close(run.ticket, CloseKind::Settle(FinishedStatus::Done)).is_some()
    }
}

fn ready_host() -> Arc<saving::Host> {
    let host = saving::Host::new();
    let jangseung_session::status::BootRequest::Start { generation, .. } = host.state.request_boot() else { panic!("켜기를 시작해야 합니다") };
    host.state.boot_finished(generation, jangseung_session::status::BootOutcome::Ready);
    host
}

#[tokio::test]
async fn 저장_중_실행은_단계가_저장_중이고_닫기를_시작하지_않았을_때만_돌려준다() {
    use jangseung_session::claim::Phase;
    let host = ready_host();
    assert!(host.runs.saving_run(&host.state).is_none(), "실행이 없다");
    let run = saving::open(&host).await;
    // 진행 중: 열린 실행이지 저장 중 실행이 아니다
    assert!(host.runs.open_run(&host.state).is_some());
    assert!(host.runs.saving_run(&host.state).is_none());
    // 저장 중: 슬롯에는 그대로 있으나(`current`) 열린 실행이 아니고 저장 중 실행이다
    assert!(saving::save_phase(&host, &run, Phase::Saving));
    assert!(host.runs.current().is_some(), "D2: 실행을 슬롯에서 떼지 않는다");
    assert!(host.runs.open_run(&host.state).is_none());
    let saving = host.runs.saving_run(&host.state).expect("저장 중 실행");
    assert!(Arc::ptr_eq(&saving, &run));
    // 저장이 실패해 다시 열면 저장 중 실행이 아니다
    assert!(saving::save_phase(&host, &run, Phase::Running));
    assert!(host.runs.saving_run(&host.state).is_none());
    assert!(host.runs.open_run(&host.state).is_some());
}

#[tokio::test]
async fn 저장_중에_닫기가_시작되면_저장_중_실행이_아니고_닫기_뒤에_저장_중으로_바꿔도_아니다() {
    use jangseung_session::claim::Phase;
    // 저장 중에 닫기가 시작됐다
    let host = ready_host();
    let run = saving::open(&host).await;
    assert!(saving::save_phase(&host, &run, Phase::Saving));
    assert!(host.runs.saving_run(&host.state).is_some());
    assert!(saving::close(&host, &run));
    assert!(host.runs.saving_run(&host.state).is_none(), "닫기를 시작한 실행의 위반은 받지 않는다");
    assert!(host.runs.current().is_some(), "닫기가 아직 점유를 풀지 않았다: 슬롯에는 남아 있다");
    // 닫기를 시작한 뒤 저장 중으로 넘어가도(단계 전이는 막지 않는다) 저장 중 실행이 아니다
    let host = ready_host();
    let run = saving::open(&host).await;
    assert!(saving::close(&host, &run));
    assert!(saving::save_phase(&host, &run, Phase::Saving));
    assert!(host.runs.saving_run(&host.state).is_none());
    // 취소 중에서 저장 중으로 넘어간 실행은 저장 중 실행이다(취소 판정은 부르는 쪽 몫이다: 닫기를 시작하지 않았다)
    let host = ready_host();
    let run = saving::open(&host).await;
    assert!(saving::save_phase(&host, &run, Phase::Cancelling));
    assert!(host.runs.saving_run(&host.state).is_none());
    assert!(saving::save_phase(&host, &run, Phase::Saving));
    assert!(host.runs.saving_run(&host.state).is_some());
}

#[tokio::test]
async fn 점유가_풀리거나_다른_실행으로_바뀌면_앞_실행은_저장_중_실행이_아니다() {
    use jangseung_session::claim::Phase;
    let host = ready_host();
    let first = saving::open(&host).await;
    assert!(saving::save_phase(&host, &first, Phase::Saving));
    assert!(saving::close(&host, &first));
    assert!(host.state.release(first.ticket));
    assert!(host.runs.clear_if(first.ticket));
    assert!(host.runs.saving_run(&host.state).is_none());
    // 새 실행이 저장 중이 되면 새 실행만 돌려준다
    let second = saving::open(&host).await;
    assert!(host.runs.saving_run(&host.state).is_none());
    assert!(saving::save_phase(&host, &second, Phase::Saving));
    let found = host.runs.saving_run(&host.state).expect("둘째");
    assert!(Arc::ptr_eq(&found, &second));
    assert!(!Arc::ptr_eq(&found, &first));
}

#[tokio::test]
async fn 닫기와_저장_중_확인이_진짜_동시에_겹쳐도_닫기가_시작된_뒤에는_저장_중_실행을_돌려주지_않는다() {
    use jangseung_session::claim::Phase;
    for _ in 0..200 {
        let host = ready_host();
        let run = saving::open(&host).await;
        assert!(saving::save_phase(&host, &run, Phase::Saving));
        let closed = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let reader = {
            let (host, closed) = (host.clone(), closed.clone());
            std::thread::spawn(move || {
                let mut seen_after_close = 0;
                for _ in 0..2_000 {
                    // 닫기가 끝났다고 알린 뒤에 읽기를 시작했는데 돌려주면 틀린 것이다
                    let started_after = closed.load(std::sync::atomic::Ordering::SeqCst);
                    if host.runs.saving_run(&host.state).is_some() && started_after {
                        seen_after_close += 1;
                    }
                }
                seen_after_close
            })
        };
        assert!(saving::close(&host, &run));
        closed.store(true, std::sync::atomic::Ordering::SeqCst);
        assert_eq!(reader.join().unwrap(), 0);
        assert!(host.runs.saving_run(&host.state).is_none());
    }
}

// ── 진짜 세션: 커밋 입력 조립(H6d-2a, ADR-322). 세션이 쥔 값(Git 기억·스냅샷·작업 복사본)을 읽어 커밋을 부른다 ──

fn commit_facts() -> jangseung_server::engine::checkpoint_commit::CommitFacts {
    jangseung_server::engine::checkpoint_commit::CommitFacts { checks_json: "[]".to_owned(), summary: "고쳤습니다".to_owned(), passed_stages: vec!["implement".to_owned()], ..Default::default() }
}

async fn session_tracked(world: &World, id: &str, files: &[&str]) -> std::collections::BTreeMap<String, String> {
    let boot_repo = jangseung_server::engine::terminal_verification::session_repo(world.work_dir(id).to_str().unwrap());
    let mut repo = boot_repo;
    let list: Vec<String> = files.iter().map(|file| (*file).to_owned()).collect();
    jangseung_io::checkpoint_pending::staged_fingerprints(&mut repo, &list).await.unwrap()
}

#[tokio::test]
async fn 세션이_쥔_git_기억과_스냅샷으로_커밋하고_세션_상태는_바꾸지_않는다() {
    use jangseung_server::engine::checkpoint_commit::{commit_session_checkpoint, CommitOutcome};
    let _serial = SERIAL.lock().await;
    let (world, engine, session) = fresh().await;
    let (boot, shared) = engine.app.live_session(&session.id).unwrap();
    let first = first_checkpoint_sha(&engine, &session.id);
    let memory = boot.git_memory().expect("시험의 전제: 세션을 만들 때 Git을 기억한다");
    assert_eq!(memory.last_checkpoint, first, "시험의 전제: 두 기억이 같다");
    std::fs::write(world.work_dir(&session.id).join("note.txt"), "메모\n").unwrap();
    let tracked = session_tracked(&world, &session.id, &["note.txt"]).await;
    let outcome = commit_session_checkpoint(&boot, &shared, &session.id, "메모를 남겨 줘", false, &commit_facts(), &|| tracked.clone(), None).await.unwrap();
    let CommitOutcome::Committed { sha, subject, .. } = outcome else { panic!("체크포인트가 남아야 합니다") };
    assert_ne!(sha, first);
    assert!(!subject.starts_with("요청:"), "세션의 프로젝트 값(conventionalCommits 기본 켬)을 읽어 제목을 만든다: {subject}");
    // 이 조각은 세션 상태(스냅샷·Git 기억·게이트 기록)를 바꾸지 않는다: 그것은 d-2b가 한 효과 호출로 한다
    assert_eq!(first_checkpoint_sha(&engine, &session.id), first);
    assert_eq!(boot.git_memory().unwrap().last_checkpoint, first);
    assert!(boot.gated_checkpoints().is_empty());
    stop(&engine, &session.id).await;
}

#[tokio::test]
async fn 세션의_git_기억이_스냅샷과_다르면_커밋하지_않는다() {
    use jangseung_server::engine::checkpoint_commit::{commit_session_checkpoint, CommitFailure, OtherFailure};
    let _serial = SERIAL.lock().await;
    let (world, engine, session) = fresh().await;
    let (boot, shared) = engine.app.live_session(&session.id).unwrap();
    let first = first_checkpoint_sha(&engine, &session.id);
    let before = std::process::Command::new("git").arg("-C").arg(world.work_dir(&session.id)).args(["rev-parse", "HEAD"]).output().unwrap();
    // 기억만 다른 곳을 가리키게 한다(스냅샷은 그대로)
    let other = "2".repeat(40);
    boot.remember_git(&shared, &session.id, Some(&other), Some("main"), Some(&other));
    std::fs::write(world.work_dir(&session.id).join("note.txt"), "메모\n").unwrap();
    let tracked = session_tracked(&world, &session.id, &["note.txt"]).await;
    let error = commit_session_checkpoint(&boot, &shared, &session.id, "메모를 남겨 줘", false, &commit_facts(), &|| tracked.clone(), None).await.unwrap_err();
    assert_eq!(error.failure, CommitFailure::Other(OtherFailure::MemoryDisagrees { memory: other, snapshot: first }));
    let after = std::process::Command::new("git").arg("-C").arg(world.work_dir(&session.id)).args(["rev-parse", "HEAD"]).output().unwrap();
    assert_eq!(before.stdout, after.stdout, "커밋하지 않았다");
    stop(&engine, &session.id).await;
}
