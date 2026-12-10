//! 시험 보고 수거 계획(`jangseung_io::test_report_plan`, H6d-4, ADR-326)의 차등 시험. 진짜 TS(`servicesWithPassedGateTests`·`collectGateTestReports`)가 낸 값
//! (`vectors/test-reports-vectors.json`, 생성기 `vectors/gen-test-reports-vectors.ts`)과 Rust의 값을 견준다.
//! 서비스 폴더 읽기와 수거 명령은 가짜다(벡터가 정한 글을 돌려준다). 진짜 docker·git·3000번 포트를 쓰지 않는다. 기계에 달린 값은 없다(시각은 생성기가 고정했다).
//! 사이드카의 글은 `sidecar_text`가 만든 글을 TS가 쓴 파일과 글자까지 견준다(파일 쓰기는 서버 시험이 본다).

use std::collections::HashMap;
use std::sync::Mutex;

use jangseung_guard::js_json::{self, JsObject, JsValue};
use jangseung_io::container_verify::Cancel;
use jangseung_io::gate_host::{ExecOutput, SandboxFailure};
use jangseung_io::test_report_plan::{apply_outcomes, bump_tests_revision, collect_service_reports, parse_sidecar, services_with_passed_gate_tests, sidecar_text, tests_changed_event, BoxFut, ReportEffects, ServiceFiles, ServiceTarget, COLLECT_TIMEOUT_MS};
use serde_json::Value;

const VECTORS: &str = include_str!("vectors/test-reports-vectors.json");

fn vectors() -> Value {
    serde_json::from_str(VECTORS).unwrap()
}

fn js(value: &Value) -> JsValue {
    js_json::parse(&value.to_string()).unwrap()
}

fn js_list(value: &Value) -> Vec<JsValue> {
    value.as_array().unwrap().iter().map(js).collect()
}

#[test]
fn 통과한_서비스_고르기가_진짜_ts와_같다() {
    let vectors = vectors();
    let cases = vectors["passed"].as_array().unwrap();
    assert!(cases.len() >= 12);
    for case in cases {
        let got = services_with_passed_gate_tests(&js_list(&case["tests"]), &js_list(&case["checks"]));
        let expected: Vec<String> = case["expected"].as_array().unwrap().iter().map(|name| name.as_str().unwrap().to_owned()).collect();
        assert_eq!(got, expected, "{}", case["label"]);
    }
}

struct Files {
    package_json: HashMap<String, String>,
    pom: Vec<String>,
    wrapper: HashMap<String, bool>,
}

impl ServiceFiles for Files {
    fn package_json(&self, path: &str) -> Option<JsValue> {
        js_json::parse(self.package_json.get(path)?).ok()
    }
    fn has_pom_xml(&self, path: &str) -> bool {
        self.pom.iter().any(|known| known == path)
    }
    fn has_file(&self, path: &str, _name: &str) -> bool {
        self.wrapper.get(path).copied().unwrap_or(false)
    }
}

struct Effects {
    files: Files,
    answers: HashMap<String, String>,
    calls: Mutex<Vec<(String, Vec<String>)>>,
}

impl ReportEffects for Effects {
    fn files(&self) -> &dyn ServiceFiles {
        &self.files
    }
    fn exec(&self, service: String, command: Vec<String>) -> BoxFut<'_, Result<ExecOutput, SandboxFailure>> {
        self.calls.lock().unwrap().push((service.clone(), command));
        let stdout = self.answers.get(&service).cloned().unwrap_or_default();
        Box::pin(async move { Ok(ExecOutput { exit_code: Some(0), stdout, stderr: String::new() }) })
    }
}

fn effects_of(scenario: &Value) -> Effects {
    let mut package_json = HashMap::new();
    let mut pom = Vec::new();
    let mut wrapper = HashMap::new();
    for service in scenario["services"].as_array().unwrap() {
        let path = service["path"].as_str().unwrap().to_owned();
        if let Some(text) = service["packageJson"].as_str() {
            package_json.insert(path.clone(), text.to_owned());
        }
        if service["pom"].as_bool() == Some(true) {
            pom.push(path.clone());
        }
        wrapper.insert(path, service["wrapper"].is_string());
    }
    let answers = scenario["exec"].as_object().unwrap().iter().map(|(name, text)| (name.clone(), text.as_str().unwrap().to_owned())).collect();
    Effects { files: Files { package_json, pom, wrapper }, answers, calls: Mutex::new(Vec::new()) }
}

fn targets_of(scenario: &Value) -> Vec<ServiceTarget> {
    scenario["services"]
        .as_array()
        .unwrap()
        .iter()
        .map(|service| ServiceTarget {
            name: service["name"].as_str().unwrap().to_owned(),
            path: service["path"].as_str().unwrap().to_owned(),
            template: service["template"].as_str().unwrap().to_owned(),
            includes: service["includes"].as_array().map(|list| list.iter().map(|item| item.as_str().unwrap().to_owned()).collect()).unwrap_or_default(),
            state: Some(service["state"].as_str().unwrap_or("ready").to_owned()),
        })
        .collect()
}

/// 옛 `collectGateTestReports`의 순서를 같은 입력에 되풀이한다(세션 표 없이): 상태 → 선택 → 수거 → 기록 → 사이드카 글 → 이벤트
async fn replay(scenario: &Value, now: &str) -> (Vec<(String, Vec<String>)>, Option<JsObject>, Option<String>, Option<f64>) {
    if scenario["status"].as_str().unwrap_or("ready") != "ready" {
        return (Vec::new(), None, None, None);
    }
    let passed = services_with_passed_gate_tests(&js_list(&scenario["tests"]), &js_list(&scenario["checks"]));
    if passed.is_empty() {
        return (Vec::new(), None, None, None);
    }
    let mut results = match (scenario.get("previous"), scenario["previousRaw"].as_str()) {
        (_, Some(raw)) => parse_sidecar(raw).unwrap_or_default(),
        (Some(previous), _) => parse_sidecar(&previous.to_string()).unwrap(),
        _ => JsObject::new(),
    };
    let effects = effects_of(scenario);
    let collection = collect_service_reports(&targets_of(scenario), &passed, &effects, &Cancel::default(), COLLECT_TIMEOUT_MS).await;
    assert!(!collection.cancelled);
    let changed = apply_outcomes(&mut results, &collection.outcomes, scenario["verifiedSha"].as_str().unwrap(), now);
    let calls = effects.calls.lock().unwrap().clone();
    if !changed {
        return (calls, Some(results), None, None);
    }
    let mut snapshot = JsObject::new();
    let revision = bump_tests_revision(&mut snapshot);
    let text = sidecar_text(&results, now);
    (calls, Some(results), Some(text), Some(revision))
}

#[tokio::test]
async fn 수거_시나리오가_진짜_ts의_호출_기록_사이드카_이벤트와_같다() {
    let vectors = vectors();
    let now = vectors["now"].as_str().unwrap();
    let scenarios = vectors["scenarios"].as_array().unwrap();
    assert!(scenarios.len() >= 20);
    let mut collected = 0;
    for scenario in scenarios {
        let label = scenario["label"].as_str().unwrap();
        let expected = &scenario["expected"];
        let (calls, memory, sidecar, revision) = replay(scenario, now).await;
        let expected_calls: Vec<(String, Vec<String>)> =
            expected["calls"].as_array().unwrap().iter().map(|call| (call["service"].as_str().unwrap().to_owned(), call["command"].as_array().unwrap().iter().map(|part| part.as_str().unwrap().to_owned()).collect())).collect();
        assert_eq!(calls, expected_calls, "{label}: 수거 명령");
        // 기록이 바뀌었으면 TS는 사이드카를 썼고 이벤트를 냈다. 바뀌지 않았으면(그 기록은 처음 있던 것 그대로) 쓰지 않는다
        match (expected["testsRevision"].as_u64(), &revision) {
            (Some(want), Some(got)) => assert_eq!(*got, want as f64, "{label}: testsRevision"),
            (None, None) => {}
            (want, got) => panic!("{label}: testsRevision {want:?} != {got:?}"),
        }
        if let Some(revision) = revision {
            assert_eq!(js_json::stringify(&tests_changed_event(revision)), expected["events"][0].to_string(), "{label}: 이벤트");
            assert_eq!(expected["events"].as_array().unwrap().len(), 1, "{label}: 이벤트 수");
            // 기록이 바뀌었으면 TS가 새로 쓴 파일과 글자까지 같다
            assert_eq!(sidecar.as_deref(), expected["sidecar"].as_str(), "{label}: 사이드카 글");
            collected += 1;
        } else {
            // 바뀌지 않았으면 이벤트도 없고 새 글도 없다(파일은 처음 있던 그대로다)
            assert!(expected["events"].as_array().unwrap().is_empty(), "{label}: 이벤트가 없어야 한다");
            assert!(sidecar.is_none(), "{label}: 쓰지 않아야 한다");
            if let Some(previous) = scenario.get("previous") {
                assert_eq!(expected["sidecar"].as_str().map(|text| serde_json::from_str::<Value>(text).unwrap()), Some(previous.clone()), "{label}: 파일은 처음 그대로");
            }
        }
        // 메모리의 기록(없는 서비스는 없다)은 키 순서까지 같다
        let want_memory = &expected["memory"];
        match (want_memory.as_object(), &memory) {
            (Some(want), Some(got)) => {
                let got_keys: Vec<&str> = got.entries_js_order().into_iter().map(|(key, _)| key).collect();
                let want_keys: Vec<&str> = want.keys().map(String::as_str).collect();
                assert_eq!(got_keys, want_keys, "{label}: 서비스 순서");
                for (key, value) in want {
                    let got_value = got.get(key).unwrap();
                    assert_eq!(js_json::stringify(got_value), js_json::stringify(&js(value)), "{label}: {key}의 기록");
                }
            }
            (None, None) => {}
            (None, Some(got)) => assert!(got.entries().is_empty(), "{label}: 모은 것이 없는데 기록이 있다"),
            (want, got) => panic!("{label}: 메모리 {want:?} != {}", got.is_some()),
        }
    }
    assert!(collected >= 15, "기록을 바꾼 시나리오가 충분해야 한다: {collected}");
}
