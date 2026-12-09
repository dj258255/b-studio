//! 게이트 상태와 만들기(`jangseung_io::gate_state`, H4d, #1618, ADR-286)의 진짜 TS가 없는 시험: 모르는 모양을 닫는 자리, 닫을 때 작업 공간에 남기지 않기, 상태 접근자, 순환 없음.
//! 임시 폴더만 쓴다. docker·git·모델·네트워크를 쓰지 않는다.
#![cfg(unix)]

use std::fs;
use std::sync::Arc;

use jangseung_guard::js_json;
use jangseung_guard::requirements::REQUIREMENTS_FILE;
use jangseung_io::gate_state::{Gate, GateCreateKind, GateOptions, Outcome};
use jangseung_io::workspace_state::{SnapshotRead, Workspace};
use serde_json::{json, Value};

fn opts(project: Value, ws: &Arc<Workspace>, max: u32) -> GateOptions {
    GateOptions { project: js_json::parse_native(&project.to_string()).unwrap(), workspace: ws.clone(), allow_breaking: false, max_verify_attempts: max, allow_check_changes: false, light: false, recheck: false }
}

fn project(root: &std::path::Path, workflow: Value, managed: Value) -> Value {
    let mut spec = json!({});
    if !workflow.is_null() {
        spec["workflow"] = workflow;
    }
    json!({ "root": root.to_string_lossy(), "spec": spec, "managed": managed })
}

fn setup() -> (tempfile::TempDir, std::path::PathBuf, Arc<Workspace>) {
    let tmp = tempfile::tempdir().unwrap();
    let root = fs::canonicalize(tmp.path()).unwrap();
    let ws = Arc::new(Workspace::new(&root));
    (tmp, root, ws)
}

/// 닫은 사례는 작업 공간에 아무것도 적지 않는다: 요구사항 문서를 고정하지 않고 보호 경로를 감시하지 않는다
async fn assert_untouched(root: &std::path::Path, ws: &Arc<Workspace>) {
    fs::create_dir_all(root.join("docs")).unwrap();
    fs::write(root.join("docs/a.md"), "A").unwrap();
    ws.pin_before_write("docs/a.md").await;
    fs::write(root.join("docs/a.md"), "B").unwrap();
    fs::write(root.join("docs/a.md"), "A").unwrap();
    assert!(ws.restored_protected_files(&["docs/a.md".to_owned()]).is_empty(), "감시하지 않았으므로 고정값이 없다");
    fs::create_dir_all(root.join(REQUIREMENTS_FILE).parent().unwrap()).unwrap();
    fs::write(root.join(REQUIREMENTS_FILE), "late").unwrap();
    assert_eq!(ws.snapshot_read(REQUIREMENTS_FILE).unwrap(), SnapshotRead::Text("late".to_owned()), "닫은 사례는 요구사항 문서를 고정하지 않았다");
    assert_eq!(ws.version(), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn 모르는_모양의_프로젝트는_닫고_작업_공간을_건드리지_않는다() {
    let wf = json!({ "protectedPaths": ["docs"] });
    let bad: Vec<(&str, Box<dyn Fn(&std::path::Path) -> Value>)> = vec![
        ("프로젝트가 객체가 아님", Box::new(|_| json!([1]))),
        ("root 없음", Box::new(|_| json!({ "spec": {}, "managed": [] }))),
        ("root가 글자가 아님", Box::new(|_| json!({ "root": 3, "spec": {}, "managed": [] }))),
        ("spec 없음", Box::new(|root| json!({ "root": root.to_string_lossy(), "managed": [] }))),
        ("spec이 배열", Box::new(|root| json!({ "root": root.to_string_lossy(), "spec": [], "managed": [] }))),
        ("managed 없음", Box::new(|root| json!({ "root": root.to_string_lossy(), "spec": {} }))),
        ("managed가 객체", Box::new(|root| json!({ "root": root.to_string_lossy(), "spec": {}, "managed": {} }))),
        ("managed 항목이 객체", Box::new(|root| json!({ "root": root.to_string_lossy(), "spec": {}, "managed": [{ "name": "a" }] }))),
        ("managed 항목의 길이가 다름", Box::new(|root| json!({ "root": root.to_string_lossy(), "spec": {}, "managed": [["a"]] }))),
        ("managed 이름이 글자가 아님", Box::new(|root| json!({ "root": root.to_string_lossy(), "spec": {}, "managed": [[1, {}]] }))),
        ("managed 선언이 객체가 아님", Box::new(|root| json!({ "root": root.to_string_lossy(), "spec": {}, "managed": [["a", 1]] }))),
        ("workflow가 글자", Box::new(|root| json!({ "root": root.to_string_lossy(), "spec": { "workflow": "x" }, "managed": [] }))),
        ("workflow가 배열", Box::new(|root| json!({ "root": root.to_string_lossy(), "spec": { "workflow": [] }, "managed": [] }))),
        ("protectedPaths가 글자", Box::new(|root| json!({ "root": root.to_string_lossy(), "spec": { "workflow": { "protectedPaths": "docs" } }, "managed": [] }))),
        ("protectedPaths가 객체", Box::new(|root| json!({ "root": root.to_string_lossy(), "spec": { "workflow": { "protectedPaths": {} } }, "managed": [] }))),
        ("protectedPaths 항목이 글자가 아님", Box::new(|root| json!({ "root": root.to_string_lossy(), "spec": { "workflow": { "protectedPaths": ["docs", 1] } }, "managed": [] }))),
        ("evaluationAssets가 글자", Box::new(|root| json!({ "root": root.to_string_lossy(), "spec": { "workflow": { "evaluationAssets": "t" } }, "managed": [] }))),
        ("offServices가 객체(Set을 JSON으로 만든 모양)", Box::new(|root| json!({ "root": root.to_string_lossy(), "spec": {}, "managed": [], "offServices": {} }))),
        ("offServices 항목이 글자가 아님", Box::new(|root| json!({ "root": root.to_string_lossy(), "spec": {}, "managed": [], "offServices": [1] }))),
    ];
    for (what, make) in bad {
        let (_tmp, root, ws) = setup();
        let value = make(&root);
        let error = Gate::create(opts(value, &ws, 3)).await.err().unwrap_or_else(|| panic!("{what}: Err여야 한다"));
        assert_eq!(error.kind, GateCreateKind::Project, "{what}: {}", error.message);
        assert_untouched(&root, &ws).await;
    }
    // 같은 보호 경로 선언이 올바른 모양일 때는 감시가 걸린다(위 검사가 "감시가 걸리지 않는 프로젝트"를 우연히 만들지 않았음을 확인)
    let (_tmp, root, ws) = setup();
    fs::create_dir_all(root.join("docs")).unwrap();
    fs::write(root.join("docs/a.md"), "A").unwrap();
    let gate = Gate::create(opts(project(&root, wf, json!([])), &ws, 3)).await.unwrap();
    gate.workspace().pin_before_write("docs/a.md").await;
    fs::write(root.join("docs/a.md"), "B").unwrap();
    fs::write(root.join("docs/a.md"), "A").unwrap();
    assert_eq!(ws.restored_protected_files(&["docs/a.md".to_owned()]), vec!["docs/a.md".to_owned()]);
}

#[tokio::test(flavor = "multi_thread")]
async fn 계약과_평가_자산_선언은_닫고_작업_공간을_건드리지_않는다() {
    for (what, workflow, managed, kind) in [
        ("계약", json!({ "protectedPaths": ["docs"] }), json!([["api", { "port": 1, "contract": { "extract": "/d" } }]]), GateCreateKind::Contract),
        ("계약 빈 객체도 참", json!({ "protectedPaths": ["docs"] }), json!([["api", { "contract": {} }]]), GateCreateKind::Contract),
        ("평가 자산", json!({ "protectedPaths": ["docs"], "evaluationAssets": ["tests/g.sh"] }), json!([]), GateCreateKind::EvaluationAssets),
        ("계약이 먼저", json!({ "protectedPaths": ["docs"], "evaluationAssets": ["tests/g.sh"] }), json!([["api", { "contract": { "extract": "/d" } }]]), GateCreateKind::Contract),
    ] {
        let (_tmp, root, ws) = setup();
        let error = Gate::create(opts(project(&root, workflow, managed), &ws, 3)).await.err().unwrap_or_else(|| panic!("{what}: Err여야 한다"));
        assert_eq!(error.kind, kind, "{what}: {}", error.message);
        assert_untouched(&root, &ws).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn 만든_뒤_상태는_처음_값이다() {
    let (_tmp, root, ws) = setup();
    let gate = Gate::create(opts(project(&root, Value::Null, json!([["web", { "port": 3000 }]])), &ws, 2)).await.unwrap();
    assert_eq!((gate.attempts(), gate.max_attempts(), gate.verified(), gate.can_retry()), (0, 2, false, true));
    assert_eq!(gate.platform_failure(), None);
    assert_eq!(gate.last_outcome(), None);
    assert!(gate.baselines().is_empty() && gate.evaluation_assets().is_empty());
    let snapshot = gate.snapshot();
    assert!(snapshot.report.is_none() && snapshot.checks.is_empty() && snapshot.passed_stages.is_empty() && snapshot.skipped_stages.is_empty() && !snapshot.passed_at_turn_limit);
    let none: Option<Outcome> = None;
    assert_eq!(snapshot.last_outcome, none);
}

#[tokio::test(flavor = "multi_thread")]
async fn 게이트를_버리면_작업_공간_참조가_돌아온다() {
    let (_tmp, root, ws) = setup();
    let gate = Gate::create(opts(project(&root, json!({ "protectedPaths": ["docs"] }), json!([])), &ws, 3)).await.unwrap();
    assert_eq!(Arc::strong_count(&ws), 2);
    drop(gate);
    assert_eq!(Arc::strong_count(&ws), 1, "작업 공간이 게이트를 쥐지 않는다(순환 없음)");
}

#[tokio::test(flavor = "multi_thread")]
async fn 요구사항_문서가_링크여도_만들기는_성공하고_링크_상태로_고정한다() {
    let (_tmp, root, ws) = setup();
    fs::create_dir_all(root.join(REQUIREMENTS_FILE).parent().unwrap()).unwrap();
    fs::write(root.join("real.md"), "real").unwrap();
    std::os::unix::fs::symlink("../real.md", root.join(REQUIREMENTS_FILE)).unwrap();
    let gate = Gate::create(opts(project(&root, Value::Null, json!([])), &ws, 3)).await.unwrap();
    assert!(matches!(gate.workspace().snapshot_read(REQUIREMENTS_FILE).unwrap(), SnapshotRead::Irregular(_)));
}
