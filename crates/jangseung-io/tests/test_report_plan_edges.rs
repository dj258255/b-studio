//! 시험 보고 수거 계획(`jangseung_io::test_report_plan`, H6d-4, ADR-326)의 가장자리: 근거를 더하는 쪽이 틀리는 자리를 하나씩 닫았는지 본다. 수거 명령과 서비스 폴더는 가짜다. 진짜 docker를 쓰지 않는다.
#![allow(clippy::too_many_lines)]

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use jangseung_guard::js_json::{self, JsObject, JsValue};
use jangseung_io::container_verify::Cancel;
use jangseung_io::gate_host::{ExecOutput, SandboxFailure};
use jangseung_io::test_report_plan::{apply_outcomes, bump_tests_revision, collect_service_reports, failure_lines, failure_notice, gate_report_not_found_entry, parse_sidecar, services_with_passed_gate_tests, sidecar_text, BoxFut, ReportEffects, ServiceFiles, ServiceOutcome, ServiceTarget, MAX_CASES, MAX_COLLECT_BYTES, MAX_STORED_SERVICES};

fn js(text: &str) -> JsValue {
    js_json::parse(text).unwrap()
}

fn list(text: &str) -> Vec<JsValue> {
    match js(text) {
        JsValue::Arr(items) => items,
        other => panic!("{other:?}"),
    }
}

const SHA: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const NOW: &str = "2026-01-01T00:00:00.000Z";

// ── 서비스 고르기: 일부만 통과한 서비스·보지 않은 서비스·모르는 모양 ──

#[test]
fn 선언한_시험_항목_일부만_통과한_서비스는_고르지_않는다() {
    let tests = list(r#"[{"name":"a1","service":"api"},{"name":"a2","service":"api"},{"name":"w1","service":"web"}]"#);
    let checks = list(r#"[{"stage":"test","name":"a1","ok":true},{"stage":"test","name":"a2","ok":false},{"stage":"test","name":"w1","ok":true}]"#);
    assert_eq!(services_with_passed_gate_tests(&tests, &checks), vec!["web".to_owned()]);
}

#[test]
fn 게이트가_보지_않은_서비스는_체크가_없으면_고르지_않는다() {
    let tests = list(r#"[{"name":"a1","service":"api"}]"#);
    // 체크는 다른 이름뿐이다. 선언에 없는 서비스 "ghost"는 선언이 없으니 애초에 후보가 아니다
    let checks = list(r#"[{"stage":"test","name":"ghost-test","ok":true}]"#);
    assert!(services_with_passed_gate_tests(&tests, &checks).is_empty());
    assert!(services_with_passed_gate_tests(&[], &checks).is_empty());
}

#[test]
fn 통과는_ok가_참_그_자체일_때만이고_모르는_모양은_통과가_아니다() {
    let tests = list(r#"[{"name":"a1","service":"api"}]"#);
    for ok in ["1", "\"true\"", "null", "\"yes\"", "[true]", "{}"] {
        let checks = list(&format!(r#"[{{"stage":"test","name":"a1","ok":{ok}}}]"#));
        assert!(services_with_passed_gate_tests(&tests, &checks).is_empty(), "ok={ok}");
    }
    // ok가 없는 체크, 이름이 글이 아닌 체크
    assert!(services_with_passed_gate_tests(&tests, &list(r#"[{"stage":"test","name":"a1"}]"#)).is_empty());
    assert!(services_with_passed_gate_tests(&tests, &list(r#"[{"stage":"test","name":7,"ok":true}]"#)).is_empty());
    // 단계 이름은 정확히 같은 글자만 맞춘다
    for stage in ["Test", "test ", "tests", ""] {
        let checks = list(&format!(r#"[{{"stage":"{stage}","name":"a1","ok":true}}]"#));
        assert!(services_with_passed_gate_tests(&tests, &checks).is_empty(), "stage={stage:?}");
    }
    // 같은 이름 체크 하나가 실패하면 다른 하나가 통과여도 고르지 않는다
    let mixed = list(r#"[{"stage":"test","name":"a1","ok":true},{"stage":"test","name":"a1","ok":1}]"#);
    assert!(services_with_passed_gate_tests(&tests, &mixed).is_empty());
}

#[test]
fn 선언의_모양을_읽지_못하면_그_서비스는_고르지_않는다() {
    let pass = list(r#"[{"stage":"test","name":"a1","ok":true},{"stage":"test","name":"w1","ok":true}]"#);
    // 서비스는 글인데 이름이 글이 아닌 항목이 섞인 서비스: 맞출 수 없으니 고르지 않는다. 서비스가 글이 아닌 항목은 어느 서비스의 것도 아니다
    let tests = list(r#"[{"name":"a1","service":"api"},{"name":5,"service":"api"},{"name":"w1","service":"web"},{"name":"x","service":3},"무엇"]"#);
    assert_eq!(services_with_passed_gate_tests(&tests, &pass), vec!["web".to_owned()]);
    // 이름을 못 읽는 항목이 먼저 와도 같다
    let first = list(r#"[{"name":null,"service":"api"},{"name":"a1","service":"api"}]"#);
    assert!(services_with_passed_gate_tests(&first, &pass).is_empty());
}

// ── 수거: 실행 오류·시간 초과·취소·상한·잘림은 근거가 아니라 실패 ──

struct Files;
impl ServiceFiles for Files {
    fn package_json(&self, _path: &str) -> Option<JsValue> {
        Some(js(r#"{"devDependencies":{"vitest":"^2"}}"#))
    }
    fn has_pom_xml(&self, _path: &str) -> bool {
        false
    }
    fn has_file(&self, _path: &str, _name: &str) -> bool {
        true
    }
}

enum Answer {
    Ok(String),
    Err(String),
    Hang,
}

struct Effects {
    answers: Mutex<Vec<(String, Answer)>>,
    dropped: Arc<AtomicBool>,
    calls: Mutex<Vec<String>>,
}

struct DropFlag(Arc<AtomicBool>);
impl Drop for DropFlag {
    fn drop(&mut self) {
        self.0.store(true, Ordering::SeqCst);
    }
}

impl Effects {
    fn new(answers: Vec<(&str, Answer)>) -> Self {
        Effects { answers: Mutex::new(answers.into_iter().map(|(name, answer)| (name.to_owned(), answer)).collect()), dropped: Arc::new(AtomicBool::new(false)), calls: Mutex::new(Vec::new()) }
    }
}

impl ReportEffects for Effects {
    fn files(&self) -> &dyn ServiceFiles {
        &Files
    }
    fn exec(&self, service: String, _command: Vec<String>) -> BoxFut<'_, Result<ExecOutput, SandboxFailure>> {
        self.calls.lock().unwrap().push(service.clone());
        let mut answers = self.answers.lock().unwrap();
        let at = answers.iter().position(|(name, _)| *name == service).expect("답이 정해지지 않은 서비스");
        let (_, answer) = answers.remove(at);
        let flag = DropFlag(self.dropped.clone());
        Box::pin(async move {
            let _flag = flag;
            match answer {
                Answer::Ok(stdout) => Ok(ExecOutput { exit_code: Some(1), stdout, stderr: String::new() }),
                Answer::Err(message) => Err(SandboxFailure::new(message)),
                Answer::Hang => {
                    tokio::time::sleep(Duration::from_secs(3600)).await;
                    unreachable!()
                }
            }
        })
    }
}

fn target(name: &str) -> ServiceTarget {
    ServiceTarget { name: name.to_owned(), path: name.to_owned(), template: "nextjs".to_owned(), includes: Vec::new(), state: Some("ready".to_owned()) }
}

const JEST: &str = r#"{"testResults":[{"name":"a.test.ts","assertionResults":[{"title":"works","ancestorTitles":[],"status":"passed","duration":1}]}]}"#;

async fn run(effects: &Effects, names: &[&str], timeout_ms: u64, cancel: &Cancel) -> jangseung_io::test_report_plan::Collection {
    let targets: Vec<ServiceTarget> = names.iter().map(|name| target(name)).collect();
    let passed: Vec<String> = names.iter().map(|name| (*name).to_owned()).collect();
    collect_service_reports(&targets, &passed, effects, cancel, timeout_ms).await
}

#[tokio::test]
async fn 실행_오류는_찾지_못함_항목도_근거도_아니고_실패이며_다른_서비스는_계속_모은다() {
    let effects = Effects::new(vec![("a", Answer::Err("컨테이너가 없습니다".to_owned())), ("b", Answer::Ok(JEST.to_owned()))]);
    let collection = run(&effects, &["a", "b"], 5_000, &Cancel::default()).await;
    assert!(!collection.cancelled);
    assert!(matches!(&collection.outcomes[0], (name, ServiceOutcome::Failed(reason)) if name == "a" && reason.contains("컨테이너가 없습니다")));
    assert!(matches!(&collection.outcomes[1], (name, ServiceOutcome::Report { runner, .. }) if name == "b" && runner == "vitest"));
    // 실패는 기록을 바꾸지 않는다
    let mut results = JsObject::new();
    assert!(apply_outcomes(&mut results, &collection.outcomes, SHA, NOW));
    assert!(results.get("a").is_none(), "실패한 서비스의 기록이 생겼다");
    assert!(results.get("b").is_some());
    let notice = failure_notice(&failure_lines(&collection.outcomes));
    assert!(notice.starts_with("[jangseung] 게이트가 남긴 시험 보고를 모으지 못해") && notice.contains("a: 수거 명령을 실행하지 못했습니다"), "{notice}");
}

#[tokio::test]
async fn 시간_초과는_실패이고_수거_명령은_버려져_취소된다() {
    let effects = Effects::new(vec![("a", Answer::Hang)]);
    let collection = run(&effects, &["a"], 40, &Cancel::default()).await;
    assert!(matches!(&collection.outcomes[0].1, ServiceOutcome::Failed(reason) if reason.contains("끝나지 않았습니다")), "{:?}", collection.outcomes);
    assert!(effects.dropped.load(Ordering::SeqCst), "시간 초과 뒤 수거 명령 Future가 버려져야 한다");
    let mut results = JsObject::new();
    assert!(!apply_outcomes(&mut results, &collection.outcomes, SHA, NOW));
    assert!(results.entries().is_empty());
}

#[tokio::test]
async fn 취소_신호는_기다리는_수거를_버리고_남은_서비스를_모으지_않는다() {
    let effects = Effects::new(vec![("a", Answer::Hang), ("b", Answer::Ok(JEST.to_owned()))]);
    let cancel = Arc::new(Cancel::default());
    let signal = cancel.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(30)).await;
        signal.cancel();
    });
    let collection = run(&effects, &["a", "b"], 60_000, &cancel).await;
    assert!(collection.cancelled);
    assert!(collection.outcomes.is_empty());
    assert_eq!(*effects.calls.lock().unwrap(), vec!["a".to_owned()], "취소된 뒤 다음 서비스를 시작하지 않는다");
    assert!(effects.dropped.load(Ordering::SeqCst));
    // 이미 선 신호는 시작도 하지 않는다
    let early = Cancel::default();
    early.cancel();
    let again = Effects::new(vec![("a", Answer::Ok(JEST.to_owned()))]);
    let collection = run(&again, &["a"], 5_000, &early).await;
    assert!(collection.cancelled && again.calls.lock().unwrap().is_empty());
}

#[tokio::test]
async fn 출력이_상한을_넘으면_일부를_읽지_않고_실패다() {
    let big = "x".repeat(MAX_COLLECT_BYTES + 1);
    let effects = Effects::new(vec![("a", Answer::Ok(big))]);
    let collection = run(&effects, &["a"], 5_000, &Cancel::default()).await;
    assert!(matches!(&collection.outcomes[0].1, ServiceOutcome::Failed(reason) if reason.contains("상한")), "{:?}", collection.outcomes);
}

#[tokio::test]
async fn 케이스가_상한을_넘으면_일부만_남기지_않고_실패다() {
    let cases: String = (0..=MAX_CASES).map(|i| format!("<testcase classname=\"c\" name=\"t{i}\"/>")).collect();
    let xml = format!("<testsuite>{cases}</testsuite>");
    let mut target = target("a");
    target.template = "fastapi".to_owned();
    let effects = Effects::new(vec![("a", Answer::Ok(xml))]);
    let collection = collect_service_reports(&[target], &["a".to_owned()], &effects, &Cancel::default(), 60_000).await;
    assert!(matches!(&collection.outcomes[0].1, ServiceOutcome::Failed(reason) if reason.contains("넘어")), "{:?}", collection.outcomes.iter().map(|(_, outcome)| format!("{outcome:?}").chars().take(120).collect::<String>()).collect::<Vec<_>>());
}

#[tokio::test]
async fn 비어_있거나_읽을_케이스가_없는_출력은_찾지_못함이고_읽지_못한_글은_알림도_낸다() {
    let effects = Effects::new(vec![("a", Answer::Ok(String::new())), ("b", Answer::Ok("{not json".to_owned()))]);
    let collection = run(&effects, &["a", "b"], 5_000, &Cancel::default()).await;
    assert_eq!(collection.outcomes[0].1, ServiceOutcome::NotFound { runner: "vitest".to_owned(), unreadable: false });
    assert_eq!(collection.outcomes[1].1, ServiceOutcome::NotFound { runner: "vitest".to_owned(), unreadable: true });
    let lines = failure_lines(&collection.outcomes);
    assert_eq!(lines.len(), 1, "{lines:?}");
    assert!(lines[0].starts_with("b: "));
}

#[tokio::test]
async fn ready가_아닌_서비스와_통과하지_않은_서비스는_수거_명령도_보내지_않는다() {
    let effects = Effects::new(vec![("a", Answer::Ok(JEST.to_owned())), ("b", Answer::Ok(JEST.to_owned()))]);
    let mut not_ready = target("a");
    not_ready.state = Some("starting".to_owned());
    let mut unknown = target("c");
    unknown.state = None;
    let collection = collect_service_reports(&[not_ready, target("b"), unknown, target("d")], &["a".to_owned(), "c".to_owned()], &effects, &Cancel::default(), 5_000).await;
    assert!(collection.outcomes.is_empty());
    assert!(effects.calls.lock().unwrap().is_empty(), "{:?}", effects.calls.lock().unwrap());
}

// ── 기록: 받은 sha에만 묶는다, 모으지 않은 서비스는 그대로 ──

#[test]
fn 기록은_받은_sha에_묶고_모으지_않은_서비스의_기록은_옮기지_않는다() {
    let mut results = JsObject::new();
    let old = "b".repeat(40);
    results.set("other", js(&format!(r#"{{"at":"x","source":"gate","runner":"vitest","run":{{"cases":[{{"name":"o"}}]}},"sha":"{old}"}}"#)));
    let run = js(r#"{"cases":[{"name":"t"}]}"#);
    let outcomes = vec![("web".to_owned(), ServiceOutcome::Report { runner: "vitest".to_owned(), run })];
    assert!(apply_outcomes(&mut results, &outcomes, SHA, NOW));
    assert_eq!(results.get("web").unwrap().prop("sha").and_then(JsValue::as_str), Some(SHA));
    assert_eq!(results.get("other").unwrap().prop("sha").and_then(JsValue::as_str), Some(old.as_str()), "모으지 않은 서비스가 새 sha로 옮겨졌다");
    // 같은 서비스를 더 새 sha로 다시 모으면 그 sha만 바뀐다
    let newer = "c".repeat(40);
    assert!(apply_outcomes(&mut results, &outcomes, &newer, NOW));
    assert_eq!(results.get("web").unwrap().prop("sha").and_then(JsValue::as_str), Some(newer.as_str()));
}

#[test]
fn 찾지_못함은_성공한_기록을_덮지_않고_안내가_있는_기록만_바꾼다() {
    let ok = js(r#"{"at":"x","source":"gate","runner":"vitest","run":{"cases":[{"name":"t"}]},"sha":"s"}"#);
    let err = js(r#"{"at":"x","source":"gate","runner":"vitest","run":{"cases":[]},"sha":"s","error":"옛 안내"}"#);
    assert!(gate_report_not_found_entry(Some(&ok), "vitest", SHA, NOW).is_none());
    let replaced = gate_report_not_found_entry(Some(&err), "vitest", SHA, NOW).unwrap();
    assert_eq!(replaced.prop("sha").and_then(JsValue::as_str), Some(SHA));
    assert!(replaced.prop("error").and_then(JsValue::as_str).unwrap().contains("Vitest"));
    let fresh = gate_report_not_found_entry(None, "gradle", SHA, NOW).unwrap();
    assert!(fresh.prop("error").and_then(JsValue::as_str).unwrap().contains("Gradle (JUnit)"));
    assert!(gate_report_not_found_entry(None, "알 수 없음", SHA, NOW).is_none(), "모르는 실행기는 항목을 만들지 않는다");
    // 찾지 못함 기록은 근거가 아니다: 케이스가 없고 error가 있다
    assert!(matches!(fresh.prop("run").and_then(|run| run.prop("cases")), Some(JsValue::Arr(cases)) if cases.is_empty()));
}

// ── 사이드카 글 ──

#[test]
fn 사이드카는_알_수_없는_형식과_너무_많은_서비스를_받지_않고_읽을_수_없는_항목은_버린다() {
    assert!(parse_sidecar("{broken").is_err());
    assert!(parse_sidecar(r#"{"version":2,"results":{}}"#).is_err());
    assert!(parse_sidecar(r#"{"version":1,"results":[]}"#).is_err());
    assert!(parse_sidecar(r#"{"version":1}"#).is_err());
    let good = r#"{"at":"x","source":"gate","runner":"vitest","run":{"cases":[]},"sha":"s"}"#;
    let kept = parse_sidecar(&format!(r#"{{"version":1,"savedAt":"t","results":{{"ok":{good},"no-run":{{"at":"x","source":"gate"}},"cases-not-array":{{"at":"x","source":"gate","run":{{"cases":{{}}}}}},"string":"x","sha-number":{{"at":"x","source":"gate","run":{{"cases":[]}},"sha":5}}}}}}"#)).unwrap();
    assert_eq!(kept.entries().iter().map(|(name, _)| name.as_str()).collect::<Vec<_>>(), vec!["ok"]);
    let many: String = (0..=MAX_STORED_SERVICES).map(|i| format!(r#""s{i}":{good}"#)).collect::<Vec<_>>().join(",");
    assert!(parse_sidecar(&format!(r#"{{"version":1,"results":{{{many}}}}}"#)).is_err());
}

#[test]
fn 사이드카_글은_다시_읽으면_같은_기록이다() {
    let mut results = JsObject::new();
    results.set("web", js(r#"{"at":"x","source":"gate","runner":"vitest","run":{"cases":[{"name":"한글 \"따옴표\"\n","classOrFile":"a","result":{"status":"pass"}}]},"sha":"s"}"#));
    let text = sidecar_text(&results, NOW);
    assert!(text.starts_with("{\n  \"version\": 1,\n  \"savedAt\": \"2026-01-01T00:00:00.000Z\",\n  \"results\": {\n    \"web\": {"), "{text}");
    assert!(!text.ends_with('\n'));
    let back = parse_sidecar(&text).unwrap();
    assert_eq!(js_json::stringify(&JsValue::Obj(back)), js_json::stringify(&JsValue::Obj(results)));
}

#[test]
fn 시험_탭_번호는_숫자가_아니면_0에서_시작한다() {
    let mut snapshot = JsObject::new();
    assert_eq!(bump_tests_revision(&mut snapshot), 1.0);
    assert_eq!(bump_tests_revision(&mut snapshot), 2.0);
    snapshot.set("testsRevision", JsValue::str("7"));
    assert_eq!(bump_tests_revision(&mut snapshot), 1.0);
    snapshot.set("testsRevision", JsValue::Num(f64::NAN));
    assert_eq!(bump_tests_revision(&mut snapshot), 1.0);
    assert_eq!(snapshot.get("testsRunning"), Some(&JsValue::Arr(Vec::new())));
}
