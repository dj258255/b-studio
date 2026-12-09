//! 게이트 호스트의 자동 화면 확인 콜백(H6c-3b, ADR-318)의 단위·경계 시험. TS와 견주는 차등 시험은 `tests/gate_host_vectors.rs`다.
//! 훅에 요청을 직접 넣어(`ask`) 응답·효과 호출을 본다. 임시 폴더만 쓴다. docker·git·모델·네트워크·진짜 브라우저를 쓰지 않는다.
//! 파일 효과는 임시 폴더를 읽는 가짜(`Fx`)다. 링크·큰 파일·많은 파일은 임시 폴더에 실제로 만든다.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use jangseung_guard::js_json::{self, JsValue};

use super::auto_types::{AutoDirEntry, AutoFileRead, AutoNode};
use super::service_http::ServiceResponse;
use crate::gate_host::{GateEffects, GateHost, GateHostOptions, GateRunError, GateSignals, SandboxFailure, SandboxFuture};
use crate::gate_state::{Gate, GateOptions};
use crate::workspace_state::Workspace;

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// 임시 폴더를 읽는 파일 효과. 경로의 중간 조각이 링크면 `Err`다(효과의 약속)
struct Fx {
    root: PathBuf,
    /// 부른 효과의 기록(`lstat 경로`·`dir 경로`·`file 경로`)
    calls: Mutex<Vec<String>>,
    /// 읽기 전에 항목 수를 보고 `Err`로 돌려줄 폴더(경로 → 실제 항목 수와 무관하게 항상 실패)
    dir_fails: Mutex<Vec<String>>,
    /// 크기를 무시하고 이 길이의 바이트를 돌려주는 파일(상한 위반을 흉내 낸다)
    oversize: Mutex<Vec<String>>,
    hang_dir: AtomicBool,
    missing_dir: AtomicBool,
    pages: Mutex<Vec<(String, ServiceResponse)>>,
}

impl Fx {
    fn new(root: &Path) -> Self {
        Self { root: root.to_path_buf(), calls: Mutex::new(Vec::new()), dir_fails: Mutex::new(Vec::new()), oversize: Mutex::new(Vec::new()), hang_dir: AtomicBool::new(false), missing_dir: AtomicBool::new(false), pages: Mutex::new(Vec::new()) }
    }

    fn log(&self, entry: String) {
        lock(&self.calls).push(entry);
    }

    fn calls_of(&self, kind: &str) -> Vec<String> {
        lock(&self.calls).iter().filter_map(|call| call.strip_prefix(&format!("{kind} ")).map(str::to_owned)).collect()
    }

    /// 마지막 조각을 뺀 앞 조각이 모두 폴더가 아닌 링크가 아니어야 한다
    fn resolve(&self, path: &str) -> Result<PathBuf, SandboxFailure> {
        let mut current = self.root.clone();
        let parts: Vec<&str> = if path == "." { Vec::new() } else { path.split('/').collect() };
        for (index, part) in parts.iter().enumerate() {
            current.push(part);
            if index + 1 < parts.len() {
                match fs::symlink_metadata(&current) {
                    Ok(meta) if meta.file_type().is_symlink() => return Err(SandboxFailure::new(format!("{path}: 중간 조각이 링크입니다"))),
                    Ok(_) => {}
                    Err(_) => return Err(SandboxFailure::new(format!("{path}: 앞 조각을 읽지 못했습니다"))),
                }
            }
        }
        Ok(current)
    }
}

fn node_of(meta: &fs::Metadata) -> AutoNode {
    let kind = meta.file_type();
    if kind.is_symlink() {
        AutoNode::Link
    } else if kind.is_dir() {
        AutoNode::Dir
    } else if kind.is_file() {
        AutoNode::File
    } else {
        AutoNode::Other
    }
}

impl GateEffects for Fx {
    fn emit(&self, _event: &JsValue) -> Result<(), String> {
        Ok(())
    }
    fn redact(&self, text: &str) -> String {
        text.replace("SECRET", "***")
    }
    fn auto_lstat(&self, path: String) -> SandboxFuture<AutoNode> {
        self.log(format!("lstat {path}"));
        let result = self.resolve(&path).and_then(|full| match fs::symlink_metadata(&full) {
            Ok(meta) => Ok(node_of(&meta)),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(AutoNode::Missing),
            Err(error) => Err(SandboxFailure::new(error.to_string())),
        });
        Box::pin(async move { result })
    }
    fn auto_read_dir(&self, path: String, limit: usize) -> SandboxFuture<Vec<AutoDirEntry>> {
        self.log(format!("dir {path}"));
        if self.missing_dir.load(Ordering::SeqCst) {
            return Box::pin(async { Err(SandboxFailure::missing("프로젝트 안 폴더 읽기")) });
        }
        let hang = self.hang_dir.load(Ordering::SeqCst);
        let failing = lock(&self.dir_fails).contains(&path);
        let result = if failing {
            Err(SandboxFailure::new(format!("{path}: 읽지 못했습니다")))
        } else {
            self.resolve(&path).and_then(|full| {
                let entries = fs::read_dir(&full).map_err(|error| SandboxFailure::new(error.to_string()))?;
                let mut out = Vec::new();
                for entry in entries {
                    let entry = entry.map_err(|error| SandboxFailure::new(error.to_string()))?;
                    let meta = entry.metadata().map_err(|error| SandboxFailure::new(error.to_string()))?;
                    // 링크를 따라가지 않은 종류(`entry.metadata()`는 링크를 따라가지 않는다)
                    out.push(AutoDirEntry { name: entry.file_name().to_string_lossy().into_owned(), kind: node_of(&meta) });
                    if out.len() > limit {
                        return Err(SandboxFailure::new(format!("{path}: 항목이 {limit}개를 넘습니다")));
                    }
                }
                Ok(out)
            })
        };
        Box::pin(async move {
            if hang {
                std::future::pending::<()>().await;
            }
            result
        })
    }
    fn auto_read_file(&self, path: String, max_bytes: usize) -> SandboxFuture<AutoFileRead> {
        self.log(format!("file {path}"));
        if lock(&self.oversize).contains(&path) {
            return Box::pin(async move { Ok(AutoFileRead::Bytes(vec![b'x'; max_bytes + 1])) });
        }
        let result = self.resolve(&path).and_then(|full| match fs::symlink_metadata(&full) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(AutoFileRead::Missing),
            Err(error) => Err(SandboxFailure::new(error.to_string())),
            Ok(meta) if !meta.is_file() => Ok(AutoFileRead::Irregular("일반 파일이 아닙니다".to_owned())),
            Ok(meta) if meta.len() as usize > max_bytes => Ok(AutoFileRead::Irregular(format!("너무 큽니다({}바이트, 상한 {max_bytes}바이트)", meta.len()))),
            Ok(_) => fs::read(&full).map(AutoFileRead::Bytes).map_err(|error| SandboxFailure::new(error.to_string())),
        });
        Box::pin(async move { result })
    }
    fn endpoint(&self, service: String) -> SandboxFuture<String> {
        let url = if service == "api" { "http://127.0.0.1:2" } else { "http://127.0.0.1:1" };
        Box::pin(async move { Ok(url.to_owned()) })
    }
    fn fetch_page(&self, href: String) -> SandboxFuture<ServiceResponse> {
        let found = lock(&self.pages).iter().find(|(url, _)| *url == href).map(|(_, response)| response.clone());
        Box::pin(async move { Ok(found.unwrap_or(ServiceResponse { status: 200, text: "{}".to_owned() })) })
    }
}

struct W {
    root: PathBuf,
    _tmp: tempfile::TempDir,
    gate: Arc<Gate>,
    fx: Arc<Fx>,
    host: GateHost,
    signals: GateSignals,
}

const MANAGED: &str = r#"[["api",{"path":"api","template":"fastapi"}],["web",{"path":"web","template":"nextjs"}]]"#;
const AUTO: &str = r#"{"service":"web","mode":"http","expectStatus":200}"#;
const SPEC_YAML: &str = "version: 1\nname: demo\nworkflow:\n  autoPageChecks: { service: web, mode: http }\nservices:\n  web:\n    source: managed\n    template: nextjs\n    path: web\n    port: 3000\n    preview: browser\n    ready: { path: /, timeoutSeconds: 20 }\n";
const COMPOSE_YAML: &str = "services:\n  web:\n    image: busybox:1.37\n    command: [\"sleep\", \"3600\"]\n";

fn parse(text: &str) -> JsValue {
    js_json::parse_native(text).unwrap()
}

fn put(root: &Path, file: &str, text: &str) {
    let path = root.join(file);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, text).unwrap();
}

async fn world_with(auto: &str, managed: &str, files: &[(&str, &str)], tracked: &[&str]) -> W {
    let tmp = tempfile::tempdir().unwrap();
    let root = fs::canonicalize(tmp.path()).unwrap();
    for (file, text) in files {
        put(&root, file, text);
    }
    let project = parse(&format!(r#"{{"root":{:?},"composePath":"compose.yaml","spec":{{"workflow":{{"autoPageChecks":{auto}}}}},"managed":{managed}}}"#, root.to_string_lossy()));
    let workspace = Arc::new(Workspace::new(&root));
    let gate = Arc::new(Gate::create(GateOptions { project, workspace, allow_breaking: false, max_verify_attempts: 3, allow_check_changes: false, light: false, recheck: false }).await.unwrap());
    let tracked: Vec<String> = tracked.iter().map(|file| (*file).to_owned()).collect();
    gate.workspace().track_external_changes(&tracked).unwrap();
    let fx = Arc::new(Fx::new(&root));
    let signals = GateSignals::default();
    let host = GateHost::new(gate.clone(), fx.clone(), GateHostOptions { retry_delay_ms: 1.0, signals: signals.clone(), cwd: root.to_string_lossy().into_owned(), ..GateHostOptions::default() });
    W { root, _tmp: tmp, gate, fx, host, signals }
}

async fn world(files: &[(&str, &str)], tracked: &[&str]) -> W {
    world_with(AUTO, MANAGED, files, tracked).await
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

fn strings(value: Option<&JsValue>) -> Vec<String> {
    match value {
        Some(JsValue::Arr(items)) => items.iter().map(|item| item.as_str().unwrap().to_owned()).collect(),
        other => panic!("글 목록이 아니다: {other:?}"),
    }
}

async fn begin(run: &Arc<crate::gate_host::HookRun>) -> JsValue {
    let answer = ask(run, r#"{"op":"declaredBegin"}"#).await;
    assert!(is_ok(&answer), "{answer:?}");
    answer
}

const PAGE_TSX: &str = "export default function Page() { return null; }\n";

// ── declaredBegin ──────────────────────────────────────────────────────

#[tokio::test]
async fn declaredBegin은_자동_화면_입력을_담는다() {
    let w = world_with(r#"{"service":"web","mode":"http","expectStatus":200,"maxPages":7,"sampleParams":{"id":"555","7":"x"},"sampleIdFrom":{"service":"api","path":"/o","jsonPath":"0.id"},"dynamicRouteProbe":false,"followImports":false}"#, MANAGED, &[], &[]).await;
    let run = w.host.hook_run();
    let answer = begin(&run).await;
    let auto = answer.prop("auto").unwrap();
    let config = auto.prop("config").unwrap();
    assert_eq!(config.prop("service"), Some(&JsValue::str("web")));
    assert_eq!(config.prop("maxPages"), Some(&JsValue::Num(7.0)));
    // 객체의 키는 경계에서 인코딩되지 않으므로 `[키, 값]` 쌍(`Object.entries` 순서: 정수 키가 먼저)으로 보낸다
    assert_eq!(js_json::stringify(config.prop("sampleParams").unwrap()), r#"[["7","x"],["id","555"]]"#);
    assert_eq!(config.prop("dynamicRouteProbe"), Some(&JsValue::Bool(false)));
    assert_eq!(js_json::stringify(auto.prop("managed").unwrap()), r#"[{"name":"api","path":"api"},{"name":"web","path":"web"}]"#);
    assert_eq!(auto.prop("specFile"), Some(&JsValue::str("studio.yaml")));
    assert_eq!(auto.prop("maxPagesDefault"), Some(&JsValue::Num(5.0)));
    assert_eq!(auto.prop("maxPagesCap"), Some(&JsValue::Num(10.0)));
    assert_eq!(auto.prop("defaultFallback"), Some(&JsValue::str("1")));
    assert_eq!(auto.prop("traceDepth"), Some(&JsValue::Num(5.0)));
}

#[tokio::test]
async fn declaredBegin은_자동_화면_선언의_모르는_모양을_닫는다() {
    for auto in [r#"{"mode":"http"}"#, r#"{"service":5}"#, r#"{"service":"web","sampleParams":[1]}"#, r#"{"service":"web","sampleIdFrom":"x"}"#, "5", "true", "[]", r#""x""#] {
        let w = world_with(auto, MANAGED, &[], &[]).await;
        let run = w.host.hook_run();
        let answer = ask(&run, r#"{"op":"declaredBegin"}"#).await;
        assert!(is_fatal(&answer), "{auto}: {answer:?}");
        assert!(matches!(run.first_error(), Some(GateRunError::Hook(_))), "{auto}");
    }
    // managed 항목의 path가 글이 아니면 입력을 만들 수 없다
    let w = world_with(AUTO, r#"[["web",{"template":"nextjs"}]]"#, &[], &[]).await;
    assert!(is_fatal(&ask(&w.host.hook_run(), r#"{"op":"declaredBegin"}"#).await));
}

#[tokio::test]
async fn 부하_확인은_여전히_닫는다() {
    let tmp = tempfile::tempdir().unwrap();
    let root = fs::canonicalize(tmp.path()).unwrap();
    let project = parse(&format!(r#"{{"root":{:?},"spec":{{"workflow":{{"autoPageChecks":{AUTO},"loadChecks":[{{"name":"l"}}]}}}},"managed":{MANAGED}}}"#, root.to_string_lossy()));
    let gate = Arc::new(Gate::create(GateOptions { project, workspace: Arc::new(Workspace::new(&root)), allow_breaking: false, max_verify_attempts: 3, allow_check_changes: false, light: false, recheck: false }).await.unwrap());
    let host = GateHost::new(gate, Arc::new(Fx::new(&root)), GateHostOptions::default());
    let run = host.hook_run();
    assert!(is_fatal(&ask(&run, r#"{"op":"declaredBegin"}"#).await));
}

#[tokio::test]
async fn 자동_화면을_선언하지_않았으면_자동_콜백은_닫는다() {
    let tmp = tempfile::tempdir().unwrap();
    let root = fs::canonicalize(tmp.path()).unwrap();
    let project = parse(&format!(r#"{{"root":{:?},"spec":{{"workflow":{{"pageChecks":[]}}}},"managed":{MANAGED}}}"#, root.to_string_lossy()));
    let gate = Arc::new(Gate::create(GateOptions { project, workspace: Arc::new(Workspace::new(&root)), allow_breaking: false, max_verify_attempts: 3, allow_check_changes: false, light: false, recheck: false }).await.unwrap());
    let fx = Arc::new(Fx::new(&root));
    let host = GateHost::new(gate, fx.clone(), GateHostOptions::default());
    let run = host.hook_run();
    assert_eq!(ask(&run, r#"{"op":"declaredBegin"}"#).await.prop("auto"), Some(&JsValue::Null));
    for op in [r#"{"op":"autoChangedFiles"}"#, r#"{"op":"autoLatest"}"#, r#"{"op":"autoImportGraph","servicePath":"web"}"#, r#"{"op":"autoShadows","servicePath":"web","pageFile":"web/app/a/[id]/page.tsx","values":[],"check":[]}"#, r#"{"op":"declaredAutoReady","pages":[]}"#] {
        assert!(is_fatal(&ask(&run, op).await), "{op}");
    }
    assert!(lock(&fx.calls).is_empty(), "효과를 부르지 않았다");
}

#[tokio::test]
async fn declaredBegin_앞의_자동_콜백은_닫는다() {
    let w = world(&[], &[]).await;
    let run = w.host.hook_run();
    for op in [r#"{"op":"autoChangedFiles"}"#, r#"{"op":"autoLatest"}"#, r#"{"op":"autoImportGraph","servicePath":"web"}"#] {
        assert!(is_fatal(&ask(&run, op).await), "{op}");
    }
    assert!(lock(&w.fx.calls).is_empty());
}

// ── autoChangedFiles: 읽는 대상과 판정하는 대상이 같은 스냅샷이다 ──

#[tokio::test]
async fn autoChangedFiles는_바뀐_파일_표를_그대로_답한다() {
    let w = world(&[("web/app/page.tsx", PAGE_TSX), ("web/lib/a.ts", "export const a = 1;\n")], &["web/lib/a.ts", "web/app/page.tsx"]).await;
    let run = w.host.hook_run();
    begin(&run).await;
    let answer = ask(&run, r#"{"op":"autoChangedFiles"}"#).await;
    assert_eq!(strings(answer.prop("files")), ["web/app/page.tsx", "web/lib/a.ts"]);
}

#[tokio::test]
async fn 고르는_동안_작업_복사본이_바뀌면_바뀐_파일_목록도_markVersion도_닫는다() {
    let w = world(&[("web/app/page.tsx", PAGE_TSX)], &["web/app/page.tsx"]).await;
    let run = w.host.hook_run();
    begin(&run).await;
    assert!(is_ok(&ask(&run, r#"{"op":"autoChangedFiles"}"#).await));
    // 선언을 읽은 뒤에 표가 바뀌었다: 판정하는 목록과 읽는 목록이 달라진다
    put(&w.root, "web/app/other/page.tsx", PAGE_TSX);
    w.gate.workspace().track_external_changes(&["web/app/other/page.tsx".to_owned()]).unwrap();
    assert!(is_fatal(&ask(&run, r#"{"op":"autoChangedFiles"}"#).await));
    assert!(is_fatal(&ask(&run, r#"{"op":"autoLatest"}"#).await));
    assert!(is_fatal(&ask(&run, r#"{"op":"markVersion"}"#).await), "표가 달라진 채 검증 완료 표시를 하지 않는다");
    assert_eq!(w.gate.snapshot().verified, false);
    assert!(matches!(run.first_error(), Some(GateRunError::Hook(_))));
}

// ── autoImportGraph ────────────────────────────────────────────────────

fn graph_files(answer: &JsValue) -> Vec<String> {
    let mut files = strings(answer.prop("files"));
    files.sort();
    files
}

fn reverse_of(answer: &JsValue) -> Vec<(String, Vec<String>)> {
    match answer.prop("reverse") {
        Some(JsValue::Arr(rows)) => rows
            .iter()
            .map(|row| match row {
                JsValue::Arr(pair) => (pair[0].as_str().unwrap().to_owned(), strings(Some(&pair[1]))),
                other => panic!("{other:?}"),
            })
            .collect(),
        other => panic!("{other:?}"),
    }
}

fn incomplete_of(answer: &JsValue) -> Option<String> {
    answer.prop("incomplete").and_then(JsValue::as_str).map(str::to_owned)
}

#[tokio::test]
async fn 서비스_폴더의_소스를_읽어_역방향_그래프를_답한다() {
    let w = world(
        &[
            ("web/app/page.tsx", "import { List } from '../components/List';\nexport default function P() { return List; }\n"),
            ("web/components/List.tsx", "export const List = 1;\n"),
            ("web/styles.css", "a { color: red }\n"),
            ("web/README.md", "x\n"),
        ],
        &[],
    )
    .await;
    let run = w.host.hook_run();
    begin(&run).await;
    let answer = ask(&run, r#"{"op":"autoImportGraph","servicePath":"web"}"#).await;
    assert!(is_ok(&answer), "{answer:?}");
    assert_eq!(graph_files(&answer), ["app/page.tsx", "components/List.tsx"], "소스 확장자만 그래프에 든다");
    assert_eq!(reverse_of(&answer), [("components/List.tsx".to_owned(), vec!["app/page.tsx".to_owned()])]);
    assert_eq!(incomplete_of(&answer), None, "끝까지 훑었다");
    assert_eq!(answer.prop("readCount"), Some(&JsValue::Num(2.0)));
}

#[tokio::test]
async fn 숨긴_이름의_폴더와_파일은_훑지도_읽지도_않는다() {
    let w = world(
        &[
            ("web/app/page.tsx", PAGE_TSX),
            ("web/.env.ts", "export const KEY = 'SECRET-VALUE';\n"),
            ("web/node_modules/pkg/index.ts", "export const x = 'SECRET-VALUE';\n"),
            ("web/.next/server/page.ts", "export const y = 'SECRET-VALUE';\n"),
        ],
        &[],
    )
    .await;
    let run = w.host.hook_run();
    begin(&run).await;
    let answer = ask(&run, r#"{"op":"autoImportGraph","servicePath":"web"}"#).await;
    assert_eq!(graph_files(&answer), ["app/page.tsx"]);
    assert!(!js_json::stringify(&answer).contains("SECRET"), "응답에 내용이 샌다");
    let reads = w.fx.calls_of("file");
    assert!(reads.iter().all(|path| !path.contains(".env") && !path.contains("node_modules") && !path.contains(".next")), "{reads:?}");
    // 폴더 목록에도 숨긴 폴더를 열지 않는다(TS는 목록에서 걸러 그 아래로 내려가지 않는다)
    assert!(w.fx.calls_of("dir").iter().all(|path| !path.contains("node_modules") && !path.contains(".next")), "{:?}", w.fx.calls_of("dir"));
}

#[tokio::test]
async fn 서비스_경로_자체가_숨긴_이름이면_효과를_부르지_않고_훑지_못했다고_답한다() {
    let w = world_with(AUTO, r#"[["web",{"path":".next/web","template":"nextjs"}]]"#, &[(".next/web/page.ts", "export const a = 1;\n")], &[]).await;
    let run = w.host.hook_run();
    begin(&run).await;
    let answer = ask(&run, r#"{"op":"autoImportGraph","servicePath":".next/web"}"#).await;
    assert!(is_ok(&answer), "{answer:?}");
    assert!(graph_files(&answer).is_empty());
    assert!(incomplete_of(&answer).unwrap().contains("훑지 못했습니다"), "{answer:?}");
    assert!(w.fx.calls_of("dir").is_empty() && w.fx.calls_of("file").is_empty());
}

#[tokio::test]
async fn 링크는_따라가지_않고_건너뛴_사실을_남긴다() {
    let w = world(&[("web/app/page.tsx", PAGE_TSX), ("outside/secret.ts", "export const s = 'SECRET-VALUE';\n")], &[]).await;
    std::os::unix::fs::symlink(w.root.join("outside/secret.ts"), w.root.join("web/lib.ts")).unwrap();
    std::os::unix::fs::symlink(w.root.join("outside"), w.root.join("web/shared")).unwrap();
    // 빌드 산출물 이름의 링크(pnpm의 node_modules 등)는 어차피 읽지 않는 이름이라 알리지 않는다
    std::os::unix::fs::symlink(w.root.join("outside"), w.root.join("web/node_modules")).unwrap();
    let run = w.host.hook_run();
    begin(&run).await;
    let answer = ask(&run, r#"{"op":"autoImportGraph","servicePath":"web"}"#).await;
    assert!(is_ok(&answer), "{answer:?}");
    assert_eq!(graph_files(&answer), ["app/page.tsx"], "링크 너머는 그래프에 들지 않는다");
    let note = incomplete_of(&answer).expect("링크를 건너뛰었다는 사실이 조용히 사라지면 안 된다");
    assert!(note.contains("링크") && note.contains("lib.ts") && note.contains("shared"), "{note}");
    assert!(!note.contains("node_modules"), "{note}");
    assert!(!js_json::stringify(&answer).contains("SECRET"));
    assert!(w.fx.calls_of("file").iter().all(|path| !path.contains("lib.ts")), "링크 파일을 읽지 않았다");
    assert!(w.fx.calls_of("dir").iter().all(|path| !path.contains("shared")), "링크 폴더를 열지 않았다");
}

#[tokio::test]
async fn 읽지_못한_폴더와_파일은_훑지_못했다고_남긴다() {
    let w = world(&[("web/app/page.tsx", PAGE_TSX), ("web/lib/a.ts", "export const a = 1;\n"), ("web/big.ts", &format!("export const big = '{}';\n", "a".repeat(300 * 1024)))], &[]).await;
    lock(&w.fx.dir_fails).push("web/lib".to_owned());
    let run = w.host.hook_run();
    begin(&run).await;
    let answer = ask(&run, r#"{"op":"autoImportGraph","servicePath":"web"}"#).await;
    assert!(is_ok(&answer), "{answer:?}");
    let note = incomplete_of(&answer).unwrap();
    assert!(note.contains("폴더 1개를 훑지 못했습니다(web/lib)"), "{note}");
    assert!(note.contains("소스 파일 1개를 읽지 못했습니다(big.ts)"), "상한을 넘는 파일은 읽지 않고 알린다: {note}");
    assert_eq!(graph_files(&answer), ["app/page.tsx", "big.ts"], "읽지 못한 파일도 목록에는 든다");
    // 효과가 상한을 어기고 더 많이 돌려줘도 쓰지 않는다(읽기 전에 보는 상한을 호스트가 다시 본다)
    let w = world(&[("web/app/page.tsx", PAGE_TSX)], &[]).await;
    lock(&w.fx.oversize).push("web/app/page.tsx".to_owned());
    let run = w.host.hook_run();
    begin(&run).await;
    let answer = ask(&run, r#"{"op":"autoImportGraph","servicePath":"web"}"#).await;
    assert!(incomplete_of(&answer).unwrap().contains("소스 파일 1개를 읽지 못했습니다(app/page.tsx)"), "{answer:?}");
    assert_eq!(answer.prop("readCount"), Some(&JsValue::Num(0.0)));
}

#[tokio::test]
async fn 소스_파일이_읽기_상한보다_많으면_앞부분만_읽고_알린다() {
    let mut files: Vec<(String, String)> = Vec::new();
    for n in 0..805 {
        files.push((format!("web/lib{}/f{n:04}.ts", n / 200), "export const a = 1;\n".to_owned()));
    }
    files.push(("web/app/page.tsx".to_owned(), PAGE_TSX.to_owned()));
    let refs: Vec<(&str, &str)> = files.iter().map(|(file, text)| (file.as_str(), text.as_str())).collect();
    let w = world(&refs, &[]).await;
    let run = w.host.hook_run();
    begin(&run).await;
    let answer = ask(&run, r#"{"op":"autoImportGraph","servicePath":"web"}"#).await;
    let note = incomplete_of(&answer).unwrap();
    assert!(note.contains("소스 파일 806개 중 800개까지만 읽었습니다"), "{note}");
    assert_eq!(answer.prop("readCount"), Some(&JsValue::Num(800.0)));
    // app 아래 파일을 먼저 읽는다: 상한에 걸려도 page는 남는다
    assert!(w.fx.calls_of("file").contains(&"web/app/page.tsx".to_owned()));
}

#[tokio::test]
async fn 한_폴더의_항목이_목록_상한을_넘으면_앞부분만_훑고_알린다() {
    let mut files: Vec<(String, String)> = Vec::new();
    for n in 0..505 {
        files.push((format!("web/lib/f{n:04}.ts"), "export const a = 1;\n".to_owned()));
    }
    let refs: Vec<(&str, &str)> = files.iter().map(|(file, text)| (file.as_str(), text.as_str())).collect();
    let w = world(&refs, &[]).await;
    let run = w.host.hook_run();
    begin(&run).await;
    let answer = ask(&run, r#"{"op":"autoImportGraph","servicePath":"web"}"#).await;
    let note = incomplete_of(&answer).unwrap();
    assert!(note.contains("web/lib") && note.contains("500개를 넘어"), "{note}");
    assert_eq!(graph_files(&answer).len(), 500);
}

#[tokio::test]
async fn 서비스_경로가_프로젝트_밖으로_나가거나_효과가_없으면_닫는다() {
    let w = world(&[("web/app/page.tsx", PAGE_TSX)], &[]).await;
    let run = w.host.hook_run();
    begin(&run).await;
    // 선언한 서비스의 경로와 글자까지 같지 않으면(선언하지 않은 폴더·하위 폴더·다른 꼴) 훑지 않는다
    for path in ["../web", "web/../..", "/etc", "other", "web/app", "web/", "./web", "."] {
        assert!(is_fatal(&ask(&run, &format!(r#"{{"op":"autoImportGraph","servicePath":{path:?}}}"#)).await), "{path}");
        let shadows = format!(r#"{{"op":"autoShadows","servicePath":{path:?},"pageFile":"a/page.tsx","values":[],"check":[]}}"#);
        assert!(is_fatal(&ask(&run, &shadows).await), "shadows {path}");
    }
    assert!(w.fx.calls_of("dir").is_empty(), "{:?}", lock(&w.fx.calls));
    // 효과를 꽂지 않았다: 훑지 못한 것을 "그래프가 비었다"로 답하지 않는다
    let w = world(&[("web/app/page.tsx", PAGE_TSX)], &[]).await;
    w.fx.missing_dir.store(true, Ordering::SeqCst);
    let run = w.host.hook_run();
    begin(&run).await;
    assert!(is_fatal(&ask(&run, r#"{"op":"autoImportGraph","servicePath":"web"}"#).await));
}

#[tokio::test]
async fn 취소가_서면_훑다_말고_통과가_아니라_취소로_닫는다() {
    let w = world(&[("web/app/page.tsx", PAGE_TSX)], &[]).await;
    w.fx.hang_dir.store(true, Ordering::SeqCst);
    let run = w.host.hook_run();
    begin(&run).await;
    let signals = w.signals.clone();
    tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(30)).await;
        signals.run_cancel.cancel();
    });
    let answer = ask(&run, r#"{"op":"autoImportGraph","servicePath":"web"}"#).await;
    assert!(is_fatal(&answer), "{answer:?}");
    assert!(matches!(run.first_error(), Some(GateRunError::Aborted(crate::gate_host::AbortKind::RunCancel))));
}

#[tokio::test]
async fn tsconfig의_별칭을_읽어_그래프에_반영한다() {
    let w = world(
        &[
            ("web/tsconfig.json", r#"{"compilerOptions":{"baseUrl":".","paths":{"@/*":["src/*"]}}}"#),
            ("web/app/page.tsx", "import { x } from '@/lib/x';\nexport default x;\n"),
            ("web/src/lib/x.ts", "export const x = 1;\n"),
        ],
        &[],
    )
    .await;
    let run = w.host.hook_run();
    begin(&run).await;
    let answer = ask(&run, r#"{"op":"autoImportGraph","servicePath":"web"}"#).await;
    assert_eq!(reverse_of(&answer), [("src/lib/x.ts".to_owned(), vec!["app/page.tsx".to_owned()])]);
}

// ── autoShadows ────────────────────────────────────────────────────────

const SHADOWS: &str = r#"{"op":"autoShadows","servicePath":"web","pageFile":"web/app/orders/[id]/page.tsx","values":[["id","new"]],"check":["id"]}"#;

#[tokio::test]
async fn 같은_주소를_먼저_받는_고정_경로를_찾는다() {
    let w = world(&[("web/app/orders/[id]/page.tsx", PAGE_TSX), ("web/app/orders/new/page.tsx", PAGE_TSX)], &[]).await;
    let run = w.host.hook_run();
    begin(&run).await;
    let answer = ask(&run, SHADOWS).await;
    assert!(is_ok(&answer), "{answer:?}");
    assert_eq!(js_json::stringify(answer.prop("shadows").unwrap()), r#"[{"name":"id","where":"web/app/orders/new"}]"#);
    // 겹치지 않는 값은 빈 목록이다
    let none = ask(&run, &SHADOWS.replace("\"new\"", "\"555\"")).await;
    assert_eq!(js_json::stringify(none.prop("shadows").unwrap()), "[]");
}

#[tokio::test]
async fn 길에_링크가_있거나_폴더를_읽지_못하면_겹침_없음이_아니라_모름이다() {
    let w = world(&[("web/app/orders/[id]/page.tsx", PAGE_TSX), ("outside/new/page.tsx", PAGE_TSX)], &[]).await;
    let run = w.host.hook_run();
    begin(&run).await;
    // app 폴더가 링크다: 그 너머에 고정 경로가 있는지 알 수 없다
    fs::remove_dir_all(w.root.join("web/app")).unwrap();
    fs::create_dir_all(w.root.join("web")).unwrap();
    std::os::unix::fs::symlink(w.root.join("outside"), w.root.join("web/app")).unwrap();
    let answer = ask(&run, SHADOWS).await;
    assert!(is_ok(&answer), "{answer:?}");
    assert!(answer.prop("shadows").is_none(), "링크 너머를 보지 못했는데 겹침 없음으로 답했다: {answer:?}");
    assert!(answer.prop("unknown").and_then(JsValue::as_str).is_some() || answer.prop("unreadable").is_some(), "{answer:?}");

    // 폴더를 읽지 못해도 같다
    let w = world(&[("web/app/orders/[id]/page.tsx", PAGE_TSX)], &[]).await;
    lock(&w.fx.dir_fails).push("web/app/orders".to_owned());
    let run = w.host.hook_run();
    begin(&run).await;
    let answer = ask(&run, SHADOWS).await;
    assert!(answer.prop("shadows").is_none(), "{answer:?}");
    assert!(answer.prop("unknown").is_some() || answer.prop("unreadable").is_some(), "{answer:?}");
}

#[tokio::test]
async fn 고정_경로_확인은_효과가_없으면_닫고_모르는_요청_모양도_닫는다() {
    let w = world(&[("web/app/orders/[id]/page.tsx", PAGE_TSX)], &[]).await;
    let run = w.host.hook_run();
    begin(&run).await;
    for bad in [
        r#"{"op":"autoShadows","servicePath":5,"pageFile":"a","values":[],"check":[]}"#,
        r#"{"op":"autoShadows","servicePath":"web","pageFile":"a","values":{"id":"1"},"check":[]}"#,
        r#"{"op":"autoShadows","servicePath":"web","pageFile":"a","values":[["id"]],"check":[]}"#,
        r#"{"op":"autoShadows","servicePath":"web","pageFile":"a","values":[],"check":[1]}"#,
    ] {
        assert!(is_fatal(&ask(&run, bad).await), "{bad}");
    }
    let w = world(&[("web/app/orders/[id]/page.tsx", PAGE_TSX)], &[]).await;
    w.fx.missing_dir.store(true, Ordering::SeqCst);
    let run = w.host.hook_run();
    begin(&run).await;
    assert!(is_fatal(&ask(&run, SHADOWS).await));
}

// ── autoLatest ─────────────────────────────────────────────────────────

#[tokio::test]
async fn studio_yaml이_바뀌지_않았으면_읽지_않는다() {
    let w = world(&[("web/app/page.tsx", PAGE_TSX)], &["web/app/page.tsx"]).await;
    let run = w.host.hook_run();
    begin(&run).await;
    let answer = ask(&run, r#"{"op":"autoLatest"}"#).await;
    assert_eq!(answer.prop("state"), Some(&JsValue::str("unchanged")));
    assert!(w.fx.calls_of("file").is_empty());
}

#[tokio::test]
async fn 바뀐_studio_yaml에서_sample_값을_읽는다() {
    let yaml = SPEC_YAML.replace("autoPageChecks: { service: web, mode: http }", "autoPageChecks: { service: web, mode: http, sampleParams: { id: \"555\" } }");
    let w = world(&[("studio.yaml", &yaml), ("compose.yaml", COMPOSE_YAML)], &["studio.yaml"]).await;
    let run = w.host.hook_run();
    begin(&run).await;
    let answer = ask(&run, r#"{"op":"autoLatest"}"#).await;
    assert_eq!(answer.prop("state"), Some(&JsValue::str("loaded")), "{answer:?}");
    assert_eq!(js_json::stringify(answer.prop("latest").unwrap()), r#"{"sampleParams":[["id","555"]],"sampleIdFrom":null}"#);
}

#[tokio::test]
async fn studio_yaml이_링크이면_그_너머를_읽지_않고_이유만_답한다() {
    let w = world(&[("outside/studio.yaml", "version: 1\nname: SECRET-VALUE\n")], &["studio.yaml"]).await;
    std::os::unix::fs::symlink(w.root.join("outside/studio.yaml"), w.root.join("studio.yaml")).unwrap();
    let run = w.host.hook_run();
    begin(&run).await;
    let answer = ask(&run, r#"{"op":"autoLatest"}"#).await;
    assert_eq!(answer.prop("state"), Some(&JsValue::str("irregular")), "{answer:?}");
    assert!(!js_json::stringify(&answer).contains("SECRET"));
    // 없어진 파일은 "파일 없음"이다
    let w = world(&[], &["studio.yaml"]).await;
    let run = w.host.hook_run();
    begin(&run).await;
    let answer = ask(&run, r#"{"op":"autoLatest"}"#).await;
    assert_eq!(js_json::stringify(&answer), r#"{"ok":true,"state":"irregular","reason":"파일 없음"}"#);
}

#[tokio::test]
async fn 읽지_못한_studio_yaml의_오류_글은_가려서_답한다() {
    let w = world(&[("studio.yaml", "version: 1\nname: demo\nservices: SECRET-VALUE\n"), ("compose.yaml", COMPOSE_YAML)], &["studio.yaml"]).await;
    let run = w.host.hook_run();
    begin(&run).await;
    let answer = ask(&run, r#"{"op":"autoLatest"}"#).await;
    assert_eq!(answer.prop("state"), Some(&JsValue::str("failed")), "{answer:?}");
    let detail = answer.prop("detail").and_then(JsValue::as_str).unwrap();
    assert!(detail.starts_with(": studio.yaml"), "{detail}");
    assert!(!detail.contains("SECRET"), "가리지 않은 글이 샌다: {detail}");
}

// ── declaredAutoReady와 자동 화면의 요청 ──────────────────────────────

const AUTO_PAGE: &str = r#"{"service":"web","path":"/orders/1","mode":"http","expectStatus":200,"allowConsoleErrors":false,"noHorizontalScroll":false,"viewport":null}"#;

#[tokio::test]
async fn declaredAutoReady는_자동_화면의_모르는_모양을_닫는다() {
    let w = world(&[], &[]).await;
    let run = w.host.hook_run();
    begin(&run).await;
    for bad in [r#"{"op":"declaredAutoReady"}"#, r#"{"op":"declaredAutoReady","pages":{}}"#, r#"{"op":"declaredAutoReady","pages":[5]}"#, r#"{"op":"declaredAutoReady","pages":[{"service":"web"}]}"#, r#"{"op":"declaredAutoReady","pages":[{"service":5,"path":"/"}]}"#] {
        assert!(is_fatal(&ask(&run, bad).await), "{bad}");
    }
    let many = format!(r#"{{"op":"declaredAutoReady","pages":[{}]}}"#, vec![AUTO_PAGE; 1025].join(","));
    assert!(is_fatal(&ask(&run, &many).await), "화면 수 상한");
    assert!(is_ok(&ask(&run, &format!(r#"{{"op":"declaredAutoReady","pages":[{AUTO_PAGE}]}}"#)).await));
}

#[tokio::test]
async fn 자동_화면은_고른_화면의_번호로만_열고_다른_번호는_닫는다() {
    let w = world(&[], &[]).await;
    let run = w.host.hook_run();
    begin(&run).await;
    assert!(is_ok(&ask(&run, r#"{"op":"declaredEndpoint","service":"web"}"#).await));
    let resolved = ask(&run, r#"{"op":"declaredResolveUrl","base":"http://127.0.0.1:1","path":"/orders/1"}"#).await;
    let href = resolved.prop("href").and_then(JsValue::as_str).unwrap().to_owned();
    let open = |index: u32| format!(r#"{{"op":"declaredBrowserRun","auto":true,"index":{index},"name":"web /orders/1 (자동)","href":{href:?}}}"#);
    // 고르지 않았으면(declaredAutoReady 전) 자동 화면은 없다
    assert!(is_fatal(&ask(&run, &open(0)).await));
    assert!(is_ok(&ask(&run, &format!(r#"{{"op":"declaredAutoReady","pages":[{AUTO_PAGE}]}}"#)).await));
    assert!(is_fatal(&ask(&run, &open(1)).await), "고른 화면 밖의 번호");
    // 선언한 화면(auto:false)에는 번호가 없다
    assert!(is_fatal(&ask(&run, &open(0).replace("true", "false")).await));
}

#[tokio::test]
async fn 자동_화면이_주소를_묻는_서비스는_설정의_서비스와_고른_서비스뿐이다() {
    let w = world_with(r#"{"service":"web","mode":"http","sampleIdFrom":{"service":"api","path":"/o","jsonPath":"0.id"}}"#, MANAGED, &[], &[]).await;
    let run = w.host.hook_run();
    begin(&run).await;
    assert!(is_ok(&ask(&run, r#"{"op":"declaredEndpoint","service":"api"}"#).await), "sampleIdFrom의 서비스");
    assert!(is_ok(&ask(&run, r#"{"op":"declaredEndpoint","service":"web"}"#).await), "설정의 서비스");
    assert!(is_fatal(&ask(&run, r#"{"op":"declaredEndpoint","service":"db"}"#).await), "관계없는 서비스는 주소를 묻지 않는다");

    // 관리형 서비스가 아닌 sampleIdFrom의 서비스는 열지 않는다
    let w = world_with(r#"{"service":"web","mode":"http","sampleIdFrom":{"service":"ghost","path":"/o","jsonPath":"0.id"}}"#, MANAGED, &[], &[]).await;
    let run = w.host.hook_run();
    begin(&run).await;
    assert!(is_fatal(&ask(&run, r#"{"op":"declaredEndpoint","service":"ghost"}"#).await));
}

#[tokio::test]
async fn 실행_중에_바뀐_sampleIdFrom의_서비스는_관리형일_때만_주소를_묻는다() {
    let yaml = SPEC_YAML.replace("autoPageChecks: { service: web, mode: http }", "autoPageChecks: { service: web, mode: http, sampleIdFrom: { service: web, path: /o, jsonPath: id } }");
    let w = world(&[("studio.yaml", &yaml), ("compose.yaml", COMPOSE_YAML)], &["studio.yaml"]).await;
    let run = w.host.hook_run();
    begin(&run).await;
    let answer = ask(&run, r#"{"op":"autoLatest"}"#).await;
    assert_eq!(answer.prop("state"), Some(&JsValue::str("loaded")), "{answer:?}");
    assert!(is_ok(&ask(&run, r#"{"op":"declaredEndpoint","service":"web"}"#).await));
    assert!(is_fatal(&ask(&run, r#"{"op":"declaredEndpoint","service":"api"}"#).await), "받아들이지 않은 서비스");
}

#[tokio::test]
async fn 모르는_자동_콜백_모양은_닫는다() {
    let w = world(&[], &[]).await;
    let run = w.host.hook_run();
    begin(&run).await;
    for bad in [r#"{"op":"autoImportGraph"}"#, r#"{"op":"autoImportGraph","servicePath":5}"#, r#"{"op":"autoNope"}"#] {
        assert!(is_fatal(&ask(&run, bad).await), "{bad}");
    }
}
