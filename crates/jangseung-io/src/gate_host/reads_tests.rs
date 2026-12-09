//! 게이트 호스트의 판정 읽기 콜백 다섯(H6c-1b, ADR-311)의 단위·경계 시험. TS와 견주는 차등 시험은 `tests/gate_host_vectors.rs`다.
//! 훅에 요청을 직접 넣어(`hook_run`) 응답과 게이트 상태를 본다. 임시 폴더만 쓴다. docker·git·모델·네트워크를 쓰지 않는다.

use std::fs;
use std::os::unix::fs::symlink;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use jangseung_guard::js_json::{self, JsValue};
use jangseung_guard::test_weakening::Change;
use crate::gate_host::{EffectFuture, GateEffects, GateHost, GateHostOptions, GateOutcome, GateRunError};
use crate::gate_state::{Gate, GateOptions};
use crate::spec_load::load_project;
use crate::workspace_state::Workspace;

const YAML: &str = "version: 1\nname: demo\nworkflow:\n  required: [implement, checkpoint]\n  protectedPaths: [config]\nservices:\n  app:\n    source: managed\n    template: nextjs\n    path: app\n    port: 3000\n    preview: browser\n    ready: { path: /, timeoutSeconds: 20 }\n";

struct Fx {
    changes: Mutex<Result<Vec<Change>, String>>,
    panic_changes: AtomicBool,
}

impl GateEffects for Fx {
    fn emit(&self, _event: &JsValue) -> Result<(), String> {
        Ok(())
    }
    fn redact(&self, text: &str) -> String {
        text.replace("SECRET", "***")
    }
    fn test_changes(&self) -> EffectFuture<Vec<Change>> {
        if self.panic_changes.load(Ordering::SeqCst) {
            panic!("읽는 중 패닉");
        }
        let result = self.changes.lock().unwrap().clone();
        Box::pin(async move { result })
    }
}

struct World {
    _tmp: tempfile::TempDir,
    root: PathBuf,
    gate: Arc<Gate>,
    fx: Arc<Fx>,
    host: GateHost,
}

fn parse(text: &str) -> JsValue {
    js_json::parse_native(text).unwrap()
}

fn write(root: &Path, file: &str, text: &str) {
    let path = root.join(file);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, text).unwrap();
}

struct Setup<'a> {
    yaml: Option<&'a str>,
    /// 있으면 이 값을 프로젝트로 쓴다(`{spec, managed, composePath?}`에 `root`를 더한다)
    project: Option<&'a str>,
    /// 게이트를 만들기 **전에** 쓰는 파일(요구사항 문서의 실행 전 모습이 된다)
    before: Vec<(&'a str, &'a str)>,
    allow: bool,
    recheck: bool,
    cwd: Option<String>,
}

impl Default for Setup<'_> {
    fn default() -> Self {
        Self { yaml: None, project: None, before: Vec::new(), allow: false, recheck: false, cwd: None }
    }
}

async fn world(setup: Setup<'_>) -> World {
    let tmp = tempfile::tempdir().unwrap();
    let root = fs::canonicalize(tmp.path()).unwrap();
    for (file, text) in &setup.before {
        write(&root, file, text);
    }
    let project = match (setup.yaml, setup.project) {
        (Some(yaml), _) => {
            write(&root, "studio.yaml", yaml);
            write(&root, "compose.yaml", "services:\n  app:\n    image: busybox:1.37\n    command: [\"sleep\", \"3600\"]\n");
            load_project(&root.to_string_lossy()).await.expect("yaml을 읽는다")
        }
        (None, Some(project)) => {
            let mut value = parse(project);
            if let JsValue::Obj(object) = &mut value {
                object.set("root", JsValue::Str(root.to_string_lossy().into_owned()));
            }
            value
        }
        (None, None) => parse(&format!(r#"{{"root":{:?},"spec":{{}},"managed":[]}}"#, root.to_string_lossy())),
    };
    let workspace = Arc::new(Workspace::new(&root));
    let gate = Arc::new(Gate::create(GateOptions { project, workspace, allow_breaking: false, max_verify_attempts: 3, allow_check_changes: setup.allow, light: false, recheck: setup.recheck }).await.unwrap());
    let fx = Arc::new(Fx { changes: Mutex::new(Ok(Vec::new())), panic_changes: AtomicBool::new(false) });
    let mut options = GateHostOptions { retry_delay_ms: 1.0, ..GateHostOptions::default() };
    if let Some(cwd) = setup.cwd {
        options.cwd = cwd;
    }
    let host = GateHost::new(gate.clone(), fx.clone(), options);
    World { _tmp: tmp, root, gate, fx, host }
}

fn track(w: &World, files: &[&str]) {
    let files: Vec<String> = files.iter().map(|file| (*file).to_owned()).collect();
    w.gate.workspace().track_external_changes(&files).unwrap();
}

async fn ask(w: &World, request: &str) -> JsValue {
    let run = w.host.hook_run();
    parse(&run.hook()(request.to_owned()).await.expect("훅은 항상 응답한다"))
}

fn is_fatal(value: &JsValue) -> bool {
    matches!(value.prop("fatal"), Some(JsValue::Bool(true)))
}

fn names(answer: &JsValue) -> Vec<String> {
    match answer.prop("checks") {
        Some(JsValue::Arr(checks)) => checks.iter().map(|check| check.prop("name").and_then(JsValue::as_str).unwrap().to_owned()).collect(),
        other => panic!("checks가 목록이 아니다: {other:?}"),
    }
}

fn check_named<'a>(answer: &'a JsValue, name: &str) -> &'a JsValue {
    match answer.prop("checks") {
        Some(JsValue::Arr(checks)) => checks.iter().find(|check| check.prop("name").and_then(JsValue::as_str) == Some(name)).unwrap_or_else(|| panic!("{name} 없음: {answer:?}")),
        _ => panic!("checks가 목록이 아니다"),
    }
}

fn is_ok(check: &JsValue) -> bool {
    matches!(check.prop("ok"), Some(JsValue::Bool(true)))
}

fn files_of(answer: &JsValue) -> Vec<String> {
    match answer.prop("files") {
        Some(JsValue::Arr(files)) => files.iter().map(|file| file.as_str().unwrap().to_owned()).collect(),
        other => panic!("files가 목록이 아니다: {other:?}"),
    }
}

const REQ_VERIFIED: &str = "## R1. 제목\n- 종류: api · 우선순위: must\n- 인수 조건:\n  - 하면 한다\n- 확인: 범수 · 2026-10-01 · 체크포인트 abc1234 · 메모 눈으로 봄\n";
const REQ_PLAIN: &str = "## R1. 제목\n- 종류: api · 우선순위: must\n- 인수 조건:\n  - 하면 한다\n";

// ── filesToVerify ────────────────────────────────────────────────────────

#[tokio::test]
async fn filesToVerify는_지난_검증_이후_바뀐_파일만_UTF16_순서로_낸다() {
    let w = world(Setup::default()).await;
    track(&w, &["b.txt", "\u{FF5E}.txt", "a.txt", "\u{10000}.txt"]);
    // JS 기본 정렬은 UTF-16 코드 단위 순서다: 보충 평면 글자(D800…)가 U+FF5E보다 앞이다
    assert_eq!(files_of(&ask(&w, r#"{"op":"filesToVerify"}"#).await), vec!["a.txt", "b.txt", "\u{10000}.txt", "\u{FF5E}.txt"]);
    ask(&w, r#"{"op":"markVersion"}"#).await;
    assert!(files_of(&ask(&w, r#"{"op":"filesToVerify"}"#).await).is_empty());
    track(&w, &["c.txt", "a.txt"]);
    assert_eq!(files_of(&ask(&w, r#"{"op":"filesToVerify"}"#).await), vec!["a.txt", "c.txt"]);
}

const TWO_SERVICES: &str = r#"{"spec":{},"managed":[["api",{"path":"api","template":"fastapi"}],["web",{"path":"web","template":"nextjs"}]]}"#;

#[tokio::test]
async fn filesToVerify는_지난번_준비에_실패한_서비스의_옛_파일도_다시_넣는다() {
    let w = world(Setup { project: Some(TWO_SERVICES), ..Setup::default() }).await;
    track(&w, &["api/a.py", "web/w.ts", "README.md"]);
    ask(&w, r#"{"op":"markVersion"}"#).await;
    track(&w, &["web/new.ts"]);
    ask(&w, r#"{"op":"setState","failedServices":["api"]}"#).await;
    // api 서비스의 옛 파일이 다시 들어오고, 다른 서비스·소속 없는 파일의 옛 파일은 들어오지 않는다
    assert_eq!(files_of(&ask(&w, r#"{"op":"filesToVerify"}"#).await), vec!["api/a.py", "web/new.ts"]);
    ask(&w, r#"{"op":"setState","failedServices":["web"]}"#).await;
    assert_eq!(files_of(&ask(&w, r#"{"op":"filesToVerify"}"#).await), vec!["web/new.ts", "web/w.ts"]);
}

#[tokio::test]
async fn filesToVerify의_compose_상대화는_호스트_옵션의_cwd를_쓴다() {
    let project = r#"{"spec":{},"composePath":"compose.yml","managed":[["api",{"path":"api","template":"fastapi"}],["web",{"path":"web","template":"nextjs"}]]}"#;
    // 상대 경로 composePath는 cwd 기준으로 풀린다. root 안의 compose.yml이면 모든 서비스에 속하고, 다른 cwd에서는 root 밖이라 속하지 않는다
    for (cwd_inside, expected) in [(true, vec!["compose.yml"]), (false, vec![])] {
        let tmp_cwd = tempfile::tempdir().unwrap();
        let w = world(Setup { project: Some(project), ..Setup::default() }).await;
        let cwd = if cwd_inside { w.root.to_string_lossy().into_owned() } else { fs::canonicalize(tmp_cwd.path()).unwrap().to_string_lossy().into_owned() };
        let host = GateHost::new(w.gate.clone(), w.fx.clone(), GateHostOptions { cwd, ..GateHostOptions::default() });
        track(&w, &["compose.yml"]);
        ask(&w, r#"{"op":"markVersion"}"#).await;
        ask(&w, r#"{"op":"setState","failedServices":["web"]}"#).await;
        let run = host.hook_run();
        let answer = parse(&run.hook()(r#"{"op":"filesToVerify"}"#.to_owned()).await.unwrap());
        assert_eq!(files_of(&answer), expected, "cwd_inside={cwd_inside}");
    }
}

#[tokio::test]
async fn filesToVerify는_모르는_프로젝트_모양이면_넓히지_않고_fatal이다() {
    let w = world(Setup::default()).await;
    track(&w, &["a.txt"]);
    ask(&w, r#"{"op":"markVersion"}"#).await;
    track(&w, &["b.txt"]);
    ask(&w, r#"{"op":"setState","failedServices":["api"]}"#).await;
    for project in [r#"{"root":"/x","spec":{},"managed":{}}"#, r#"{"root":"/x","spec":{},"managed":[["api"]]}"#, r#"{"root":"/x","spec":{},"managed":[["api",{"template":"x"}]]}"#, r#"{"root":"/x","spec":{},"managed":[["api",{"path":"a","includes":"x"}]]}"#, r#"{"root":5,"spec":{},"managed":[]}"#] {
        w.gate.with_state(|state| state.project = parse(project));
        let run = w.host.hook_run();
        let answer = parse(&run.hook()(r#"{"op":"filesToVerify"}"#.to_owned()).await.unwrap());
        assert!(is_fatal(&answer), "{project}");
        assert!(matches!(run.first_error(), Some(GateRunError::Hook(_))), "{project}");
    }
}

// ── missingStages ────────────────────────────────────────────────────────

#[tokio::test]
async fn missingStages는_필수_단계_가운데_통과하지_않은_것을_낸다() {
    let w = world(Setup::default()).await;
    let missing = |answer: &JsValue| match answer.prop("missing") {
        Some(JsValue::Arr(items)) => items.iter().map(|item| item.as_str().unwrap().to_owned()).collect::<Vec<_>>(),
        other => panic!("{other:?}"),
    };
    // 기본 흐름의 검증 단계: run, contract_check, review
    assert_eq!(missing(&ask(&w, r#"{"op":"missingStages","passed":[]}"#).await), vec!["run", "contract_check", "review"]);
    assert_eq!(missing(&ask(&w, r#"{"op":"missingStages","passed":["run","review","run"]}"#).await), vec!["contract_check"]);
    assert!(missing(&ask(&w, r#"{"op":"missingStages","passed":["run","contract_check","review"]}"#).await).is_empty());
    // required를 적었으면 그대로(검증 단계가 없는 흐름은 빠진 것이 없다)
    w.gate.with_state(|state| state.project = parse(r#"{"root":"/x","spec":{"workflow":{"required":["implement","checkpoint"]}},"managed":[]}"#));
    assert!(missing(&ask(&w, r#"{"op":"missingStages","passed":[]}"#).await).is_empty());
    // 선언한 검사를 끼운 기본 흐름
    w.gate.with_state(|state| state.project = parse(r#"{"root":"/x","spec":{"workflow":{"tests":[{"name":"t"}],"pageChecks":[{"service":"web","path":"/"}]}},"managed":[]}"#));
    assert_eq!(missing(&ask(&w, r#"{"op":"missingStages","passed":["run"]}"#).await), vec!["browser_check", "contract_check", "test", "review"]);
}

#[tokio::test]
async fn missingStages는_부를_때의_프로젝트를_읽고_모르는_모양은_fatal이다() {
    let w = world(Setup::default()).await;
    let request = r#"{"op":"missingStages","passed":["run"]}"#;
    assert!(!is_fatal(&ask(&w, request).await));
    for project in [r#"{"root":"/x","spec":{"workflow":"x"},"managed":[]}"#, r#"{"root":"/x","spec":{"workflow":{"required":"run"}},"managed":[]}"#, r#"{"root":"/x","spec":{"workflow":{"required":[1]}},"managed":[]}"#, r#"{"root":"/x","spec":{"workflow":{"tests":5}},"managed":[]}"#] {
        w.gate.with_state(|state| state.project = parse(project));
        assert!(is_fatal(&ask(&w, request).await), "{project}");
    }
    for bad in [r#"{"op":"missingStages"}"#, r#"{"op":"missingStages","passed":"run"}"#, r#"{"op":"missingStages","passed":[1]}"#] {
        assert!(is_fatal(&ask(&w, bad).await), "{bad}");
    }
}

// ── reviewChecks ─────────────────────────────────────────────────────────

const PROTECTED: &str = r#"{"spec":{"workflow":{"protectedPaths":["config"],"maxChangedFiles":2}},"managed":[]}"#;

#[tokio::test]
async fn reviewChecks는_보호_경로와_변경_크기를_본다() {
    let w = world(Setup { project: Some(PROTECTED), ..Setup::default() }).await;
    let answer = ask(&w, r#"{"op":"reviewChecks"}"#).await;
    assert!(answer.prop("checks").is_some() && names(&answer).iter().all(|name| !name.starts_with("protected") && name != "change-size" || is_ok(check_named(&answer, name))), "{answer:?}");
    track(&w, &["config/a.yml", "x.txt", "y.txt"]);
    let answer = ask(&w, r#"{"op":"reviewChecks"}"#).await;
    assert!(!is_ok(check_named(&answer, "protected-paths")), "{answer:?}");
    assert!(!is_ok(check_named(&answer, "change-size")), "{answer:?}");
}

#[tokio::test]
async fn reviewChecks는_다시_확인에서는_바뀐_파일도_시험_변경도_보지_않는다() {
    let w = world(Setup { project: Some(PROTECTED), recheck: true, ..Setup::default() }).await;
    track(&w, &["config/a.yml", "x.txt", "y.txt"]);
    *w.fx.changes.lock().unwrap() = Err("읽으면 안 된다".to_owned());
    let answer = ask(&w, r#"{"op":"reviewChecks"}"#).await;
    assert!(names(&answer).iter().all(|name| name != "test-weakening"), "{answer:?}");
    assert!(is_ok(check_named(&answer, "protected-paths")), "{answer:?}");
}

#[tokio::test]
async fn reviewChecks는_시험_변경을_읽지_못하면_끝까지_읽지_못했다고_닫고_사유를_가린다() {
    let w = world(Setup::default()).await;
    *w.fx.changes.lock().unwrap() = Err("git이 SECRET 때문에 실패".to_owned());
    let answer = ask(&w, r#"{"op":"reviewChecks"}"#).await;
    let check = check_named(&answer, "test-weakening");
    assert!(!is_ok(check), "{answer:?}");
    let detail = check.prop("detail").and_then(JsValue::as_str).unwrap();
    assert!(detail.contains("***") && !detail.contains("SECRET"), "{detail}");
    // 읽는 곳이 없는 효과도 건너뛰지 않고 같은 닫는 검사를 낸다
    struct NoReader;
    impl GateEffects for NoReader {
        fn emit(&self, _event: &JsValue) -> Result<(), String> {
            Ok(())
        }
        fn redact(&self, text: &str) -> String {
            text.to_owned()
        }
    }
    let host = GateHost::new(w.gate.clone(), Arc::new(NoReader), GateHostOptions::default());
    let answer = parse(&host.hook_run().hook()(r#"{"op":"reviewChecks"}"#.to_owned()).await.unwrap());
    assert!(!is_ok(check_named(&answer, "test-weakening")), "{answer:?}");
}

#[tokio::test]
async fn reviewChecks는_지운_시험_파일을_실패로_보고_사람이_허용하면_통과로_바꾼다() {
    let deleted = vec![Change::bare('D', "tests/a.test.ts")];
    let w = world(Setup::default()).await;
    *w.fx.changes.lock().unwrap() = Ok(deleted.clone());
    let answer = ask(&w, r#"{"op":"reviewChecks"}"#).await;
    assert!(!is_ok(check_named(&answer, "test-weakening")), "{answer:?}");
    let w = world(Setup { allow: true, ..Setup::default() }).await;
    *w.fx.changes.lock().unwrap() = Ok(deleted);
    let answer = ask(&w, r#"{"op":"reviewChecks"}"#).await;
    assert!(is_ok(check_named(&answer, "test-weakening")), "{answer:?}");
}

#[tokio::test]
async fn reviewChecks는_모르는_프로젝트_모양과_효과_패닉을_통과로_열지_않는다() {
    let w = world(Setup::default()).await;
    for project in [r#"{"root":"/x","spec":{"workflow":"x"},"managed":[]}"#, r#"{"root":"/x","spec":{"workflow":{"tests":[{"name":"t"}]}},"managed":[]}"#, r#"{"root":"/x","spec":{},"managed":[["a",{"path":"a"}]]}"#, r#"{"root":"/x","spec":{"workflow":{"maxChangedFiles":"3"}},"managed":[]}"#, r#"{"root":"/x","spec":{"workflow":{"protectedPaths":"config"}},"managed":[]}"#] {
        w.gate.with_state(|state| state.project = parse(project));
        assert!(is_fatal(&ask(&w, r#"{"op":"reviewChecks"}"#).await), "{project}");
    }
    let w = world(Setup::default()).await;
    w.fx.panic_changes.store(true, Ordering::SeqCst);
    let run = w.host.hook_run();
    assert!(is_fatal(&parse(&run.hook()(r#"{"op":"reviewChecks"}"#.to_owned()).await.unwrap())));
    assert!(matches!(run.first_error(), Some(GateRunError::Hook(m)) if m.contains("패닉")));
}

// ── requirementRecords ───────────────────────────────────────────────────

#[tokio::test]
async fn requirementRecords는_문서가_그대로면_빈_목록이고_새_사람_확인_기록은_위조로_본다() {
    let w = world(Setup { before: vec![("docs/requirements.md", REQ_PLAIN)], ..Setup::default() }).await;
    assert_eq!(ask(&w, r#"{"op":"requirementRecords"}"#).await, parse(r#"{"ok":true,"checks":[]}"#));
    write(&w.root, "docs/requirements.md", REQ_VERIFIED);
    let answer = ask(&w, r#"{"op":"requirementRecords"}"#).await;
    let check = check_named(&answer, "manual-verification");
    assert!(!is_ok(check), "{answer:?}");
}

#[tokio::test]
async fn requirementRecords는_지운_사람_확인_기록을_알린다() {
    let w = world(Setup { before: vec![("docs/requirements.md", REQ_VERIFIED)], ..Setup::default() }).await;
    write(&w.root, "docs/requirements.md", REQ_PLAIN);
    let answer = ask(&w, r#"{"op":"requirementRecords"}"#).await;
    // 요구사항은 남고 사람 확인만 지웠다: 위조는 아니지만(ok) 조용히 사라지지 않게 검사로 남는다
    let check = check_named(&answer, "manual-verification-removed");
    assert!(is_ok(check) && check.prop("detail").and_then(JsValue::as_str).unwrap().contains("R1"), "{answer:?}");
}

#[tokio::test]
async fn requirementRecords는_읽을_수_없는_문서를_없는_문서로_넘기지_않는다() {
    let w = world(Setup::default()).await;
    fs::create_dir_all(w.root.join("docs")).unwrap();
    write(&w.root, "decoy.md", "미끼\n");
    symlink(w.root.join("decoy.md"), w.root.join("docs/requirements.md")).unwrap();
    let answer = ask(&w, r#"{"op":"requirementRecords"}"#).await;
    assert!(!is_ok(check_named(&answer, "manual-verification")), "{answer:?}");
}

#[tokio::test]
async fn requirementRecords는_요구사항_id를_확인하지_못하면_빈_id로_접지_않고_fatal이다() {
    let long_title = "가".repeat(201);
    let cases = [
        // 초안이 스키마를 통과하지 못한다(TS는 JSON 블록으로 되돌아간다. 여기서는 확인하지 못해 닫는다)
        format!("## R1. {long_title}\n- 종류: api · 우선순위: must\n- 인수 조건:\n  - 하면 한다\n- 확인: 범수 · 2026-10-01 · 체크포인트 abc1234 · 메모 봄\n"),
        // 종류가 enum 밖이다
        "## R1. 제목\n- 종류: weird · 우선순위: must\n- 인수 조건:\n  - 하면 한다\n- 확인: 범수 · 2026-10-01 · 체크포인트 abc1234 · 메모 봄\n".to_owned(),
        // 깨진 JSON 블록
        format!("{REQ_PLAIN}\n<!-- b-studio-requirements\n{{깨짐\n-->\n"),
        // 스키마에 맞지 않는 JSON 블록
        format!("{REQ_PLAIN}\n<!-- b-studio-requirements\n{{\"requirements\":[{{\"id\":\"R1\"}}]}}\n-->\n"),
        // 블록의 사람 확인 기록이 스키마에 맞지 않는다(sha가 4자 미만)
        format!("{REQ_PLAIN}\n<!-- b-studio-requirements\n{{\"requirements\":[{{\"id\":\"R1\",\"title\":\"제목\",\"kind\":\"api\",\"priority\":\"must\",\"acceptance\":[\"a\"],\"manualVerification\":{{\"by\":\"b\",\"at\":\"2026-10-01\",\"sha\":\"abc\",\"note\":\"n\"}}}}]}}\n-->\n"),
    ];
    for (index, text) in cases.iter().enumerate() {
        let w = world(Setup::default()).await;
        write(&w.root, "docs/requirements.md", text);
        let run = w.host.hook_run();
        let answer = parse(&run.hook()(r#"{"op":"requirementRecords"}"#.to_owned()).await.unwrap());
        assert!(is_fatal(&answer), "{index}: 확인하지 못했는데 응답했다 {answer:?}");
        assert!(matches!(run.first_error(), Some(GateRunError::Hook(m)) if m.contains("요구사항")), "{index}");
        assert_eq!(w.gate.last_outcome(), None);
    }
}

#[tokio::test]
async fn requirementRecords는_스키마를_통과한_JSON_블록의_사람_확인도_id로_센다() {
    // 블록에만 있는 사람 확인 기록(몸통에는 없음)이 합쳐져 확인 있는 id에 든다. 지우면 알린다
    let block = r#"{"requirements":[{"id":"R1","title":"제목","kind":"api","priority":"must","acceptance":["하면 한다"],"manualVerification":{"by":"범수","at":"2026-10-01","sha":"abc1234","note":"봄"}}]}"#;
    let before = format!("{REQ_PLAIN}\n<!-- b-studio-requirements\n{block}\n-->\n");
    let w = world(Setup { before: vec![("docs/requirements.md", &before)], ..Setup::default() }).await;
    write(&w.root, "docs/requirements.md", REQ_PLAIN);
    let answer = ask(&w, r#"{"op":"requirementRecords"}"#).await;
    assert!(!is_fatal(&answer), "{answer:?}");
    assert!(names(&answer).contains(&"manual-verification-removed".to_owned()), "블록에만 있던 확인을 지운 것을 놓쳤다: {answer:?}");
}

// ── reviewDeclared ───────────────────────────────────────────────────────

fn yaml_with(workflow_lines: &str) -> String {
    YAML.replace("  required: [implement, checkpoint]\n  protectedPaths: [config]\n", workflow_lines)
}

#[tokio::test]
async fn reviewDeclared는_바뀌지_않았고_허용도_없으면_읽지_않고_빈_목록이다() {
    let w = world(Setup { yaml: Some(YAML), ..Setup::default() }).await;
    // 디스크의 선언을 망가뜨려도 바뀐 파일로 알리지 않았으면 읽지 않는다(TS와 같다)
    write(&w.root, "studio.yaml", "version: 1\nname: demo\nservices: 5\n");
    assert_eq!(ask(&w, r#"{"op":"reviewDeclared"}"#).await, parse(r#"{"ok":true,"checks":[],"unadoptedChange":null}"#));
}

#[tokio::test]
async fn reviewDeclared는_보호_경로를_지운_선언을_약하게_바꾼_것으로_알린다() {
    let w = world(Setup { yaml: Some(YAML), ..Setup::default() }).await;
    write(&w.root, "studio.yaml", &yaml_with("  required: [implement, checkpoint]\n"));
    track(&w, &["studio.yaml"]);
    let answer = ask(&w, r#"{"op":"reviewDeclared"}"#).await;
    let check = check_named(&answer, "weakened-declarations");
    assert!(!is_ok(check), "{answer:?}");
    assert!(check.prop("detail").and_then(JsValue::as_str).unwrap().contains("삭제: 보호 경로 config"), "{answer:?}");
    // 프로젝트는 시작 값 그대로다(허용이 없으므로 갈아 끼우지 않는다)
    assert_eq!(w.gate.with_state(|state| state.project.clone()), w.gate.options().project);
}

#[tokio::test]
async fn reviewDeclared는_허용하면_확인_선언만_지금_파일의_것으로_갈아_끼우고_뒤의_콜백이_그_값을_읽는다() {
    let w = world(Setup { yaml: Some(YAML), allow: true, ..Setup::default() }).await;
    // 실행 정책(protectedPaths)은 시작 값 그대로 두고 required만 지금 파일의 것으로
    write(&w.root, "studio.yaml", &yaml_with("  required: [implement, review, checkpoint]\n"));
    track(&w, &["studio.yaml"]);
    let answer = ask(&w, r#"{"op":"reviewDeclared"}"#).await;
    let check = check_named(&answer, "declared-checks");
    assert!(is_ok(check), "{answer:?}");
    let project = w.gate.with_state(|state| state.project.clone());
    let workflow = project.prop("spec").and_then(|spec| spec.prop("workflow")).unwrap();
    assert_eq!(js_json::stringify(workflow.prop("required").unwrap()), r#"["implement","review","checkpoint"]"#);
    assert_eq!(js_json::stringify(workflow.prop("protectedPaths").unwrap()), r#"["config"]"#);
    // 갈아 끼운 값을 부를 때 읽는 콜백이 따른다(생성 때의 값을 쥐지 않는다)
    let missing = ask(&w, r#"{"op":"missingStages","passed":[]}"#).await;
    assert_eq!(js_json::stringify(missing.prop("missing").unwrap()), r#"["review"]"#);
    // 다시 부르면 시작 값에서 다시 정한다
    write(&w.root, "studio.yaml", YAML);
    ask(&w, r#"{"op":"reviewDeclared"}"#).await;
    let project = w.gate.with_state(|state| state.project.clone());
    assert_eq!(project.prop("spec").and_then(|spec| spec.prop("workflow")).and_then(|workflow| workflow.prop("required")).map(js_json::stringify).as_deref(), Some(r#"["implement","checkpoint"]"#));
}

#[tokio::test]
async fn reviewDeclared는_허용하지_않은_선언_변경을_기억해_응답에_싣고_다음_호출에서_비운다() {
    let w = world(Setup { yaml: Some(YAML), ..Setup::default() }).await;
    // 확인 선언을 더하기만 했다: 약해진 것은 아니므로 실패는 아니고, 바뀐 사실만 기억한다
    write(&w.root, "studio.yaml", &yaml_with("  required: [implement, checkpoint]\n  protectedPaths: [config]\n  pageChecks:\n    - { service: app, path: / }\n"));
    track(&w, &["studio.yaml"]);
    let answer = ask(&w, r#"{"op":"reviewDeclared"}"#).await;
    assert!(answer.prop("checks").is_some_and(|checks| matches!(checks, JsValue::Arr(items) if items.is_empty())), "{answer:?}");
    let summary = answer.prop("unadoptedChange").and_then(JsValue::as_str).expect("변경 요약");
    assert!(summary.starts_with("추가:"), "{summary}");
    write(&w.root, "studio.yaml", YAML);
    assert_eq!(ask(&w, r#"{"op":"reviewDeclared"}"#).await.prop("unadoptedChange"), Some(&JsValue::Null));
}

#[tokio::test]
async fn reviewDeclared는_변경_요약을_가려서_싣는다() {
    let w = world(Setup { yaml: Some(YAML), ..Setup::default() }).await;
    write(&w.root, "studio.yaml", &yaml_with("  required: [implement, checkpoint]\n  protectedPaths: [config]\n  pageChecks:\n    - { service: app, path: /SECRET }\n"));
    track(&w, &["studio.yaml"]);
    let summary = ask(&w, r#"{"op":"reviewDeclared"}"#).await.prop("unadoptedChange").and_then(JsValue::as_str).unwrap().to_owned();
    assert!(summary.contains("***") && !summary.contains("SECRET"), "{summary}");
    // 허용해서 받아들인 변경의 안내도 가린다
    let w = world(Setup { yaml: Some(YAML), allow: true, ..Setup::default() }).await;
    write(&w.root, "studio.yaml", &yaml_with("  required: [implement, checkpoint]\n  protectedPaths: [config]\n  pageChecks:\n    - { service: app, path: /SECRET }\n"));
    track(&w, &["studio.yaml"]);
    let answer = ask(&w, r#"{"op":"reviewDeclared"}"#).await;
    let detail = check_named(&answer, "declared-checks").prop("detail").and_then(JsValue::as_str).unwrap();
    assert!(detail.contains("***") && !detail.contains("SECRET"), "{detail}");
}

#[tokio::test]
async fn reviewDeclared는_선언을_읽지_못하면_옛_선언으로_통과시키지_않고_실패로_알린다() {
    for allow in [false, true] {
        let w = world(Setup { yaml: Some(YAML), allow, ..Setup::default() }).await;
        write(&w.root, "studio.yaml", "version: 1\nname: SECRET\nservices: 5\n");
        track(&w, &["studio.yaml"]);
        let answer = ask(&w, r#"{"op":"reviewDeclared"}"#).await;
        let check = check_named(&answer, if allow { "declared-checks" } else { "weakened-declarations" });
        assert!(!is_ok(check), "allow={allow}: {answer:?}");
        // 읽은 오류 글은 가려서 모델에게 간다
        assert!(!check.prop("detail").and_then(JsValue::as_str).unwrap().contains("SECRET"), "{answer:?}");
    }
    // 파일이 없어도, 일반 파일이 아니어도 같다
    let w = world(Setup { yaml: Some(YAML), ..Setup::default() }).await;
    fs::remove_file(w.root.join("studio.yaml")).unwrap();
    track(&w, &["studio.yaml"]);
    let answer = ask(&w, r#"{"op":"reviewDeclared"}"#).await;
    assert!(check_named(&answer, "weakened-declarations").prop("detail").and_then(JsValue::as_str).unwrap().contains("(파일 없음)"), "{answer:?}");
    write(&w.root, "decoy.yaml", "미끼\n");
    symlink(w.root.join("decoy.yaml"), w.root.join("studio.yaml")).unwrap();
    let answer = ask(&w, r#"{"op":"reviewDeclared"}"#).await;
    assert!(!is_ok(check_named(&answer, "weakened-declarations")), "{answer:?}");
}

#[tokio::test]
async fn reviewDeclared는_견줄_수_없는_선언도_실패로_알리고_가린다() {
    let w = world(Setup { yaml: Some(YAML), ..Setup::default() }).await;
    // 시작 값의 선언을 견줄 수 없는 모양으로 바꿔 판정이 던지게 한다
    let started = parse(&format!(r#"{{"root":{:?},"spec":{{"workflow":{{"tests":"SECRET"}}}},"managed":[]}}"#, w.root.to_string_lossy()));
    let gate = Arc::new(Gate::create(GateOptions { project: started, workspace: Arc::new(Workspace::new(&w.root)), allow_breaking: false, max_verify_attempts: 3, allow_check_changes: false, light: false, recheck: false }).await.unwrap());
    let host = GateHost::new(gate.clone(), w.fx.clone(), GateHostOptions::default());
    gate.workspace().track_external_changes(&["studio.yaml".to_owned()]).unwrap();
    let answer = parse(&host.hook_run().hook()(r#"{"op":"reviewDeclared"}"#.to_owned()).await.unwrap());
    let check = check_named(&answer, "weakened-declarations");
    assert!(!is_ok(check), "{answer:?}");
    let detail = check.prop("detail").and_then(JsValue::as_str).unwrap();
    assert!(detail.contains("견주지 못했습니다") && !detail.contains("SECRET"), "{detail}");
}

// ── 닫는 규칙 ────────────────────────────────────────────────────────────

#[tokio::test]
async fn 바뀐_파일이_있는_턴은_filesToVerify까지_답하고_효과를_꽂지_않으면_모름으로_닫힌다() {
    let w = world(Setup::default()).await;
    track(&w, &["a.txt"]);
    match w.host.check().await {
        Err(GateRunError::Hook(message)) => assert!(message.contains("프로세스 찾기") && message.contains("이어져 있지 않습니다"), "{message}"),
        other => panic!("{other:?}"),
    }
    assert_eq!(w.gate.last_outcome(), None);
    assert!(!w.gate.verified());
    // markVersion까지 지났다: 같은 파일은 이미 확인을 시작한 것으로 센다(TS와 같은 순서)
    assert_eq!(w.gate.with_state(|state| state.verified_version), w.gate.workspace().version());
    // c-1c의 콜백은 모두 모름이고 `unsupported`로 열리지 않는다
    for op in ["strayProcesses", "verifyBegin", "findSecrets", "sync", "restart", "loadProject", "servicesForFiles"] {
        let answer = ask(&w, &format!(r#"{{"op":"{op}"}}"#)).await;
        assert!(is_fatal(&answer) && answer.prop("unsupported").is_none(), "{op}");
    }
}

#[tokio::test]
async fn 통과_판정은_성공한_check만_last_outcome을_채운다() {
    let w = world(Setup::default()).await;
    assert_eq!(w.host.check().await, Ok(GateOutcome::Pass));
}
