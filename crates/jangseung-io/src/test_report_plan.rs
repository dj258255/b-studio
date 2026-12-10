//! 게이트가 통과시킨 시험의 보고서를 체크포인트 뒤에 서비스 안에서 모으는 일의 계획(H6d-4, ADR-326). 옛 TS는 `apps/studio/lib/server/sessions.ts`의 `collectGateTestReports`·`collectParsedRun`·`gateReportNotFoundEntry`와
//! `gate-test-evidence.ts`의 `servicesWithPassedGateTests`다. 파서·계획·실행기 판별은 `jangseung_guard`의 `test_results`·`test_run`을 그대로 쓴다.
//! 세션 표·사이드카 파일·기다리지 않는 작업은 `jangseung-server`의 `engine::test_reports_run`이다.
//!
//! # 막는 쪽인가 여는 쪽인가
//! **여는 쪽이다**(근거를 더한다). 여기서 한 번 잘못 더하면 검증하지 않은 서비스·코드가 시험 근거를 얻는다(ADR-153). 그래서 모르는 입력은 모두 "근거를 더하지 않는 쪽"으로 처리한다.
//! - [`services_with_passed_gate_tests`]: 선언한 test 항목 **전부**가 이번 게이트의 test 체크에서 `ok == true`로 통과한 서비스만 고른다. 선언 항목의 모양을 읽지 못하면(서비스는 글인데 이름이 글이 아님) 그 서비스는 고르지 않는다.
//!   체크의 `ok`는 참(`true`)이어야 한다(옛 TS는 참으로 읽히는 값이면 됐다). 이름·단계는 정확히 같은 글자만 맞춘다. 서비스 선택은 **게이트가 쓴 선언과 그 체크만** 쓴다(지금의 프로젝트 값이 아니다).
//! - [`collect_service_reports`]: 수거 명령이 실패하거나(시간 초과·취소·실행 오류·상한 초과) 출력이 잘렸거나 파서가 오류를 내면 그 서비스는 [`ServiceOutcome::Failed`]다. 옛 TS는 실행 오류를 "보고서 없음"으로 읽어 "찾지 못함" 항목을 남겼다.
//!   Rust는 항목도 남기지 않고 알림이 된다(실패를 "근거 없음"이나 "통과"로 접지 않는다). 잘린 XML이 일부 케이스만 근거로 남지 않게 한다.
//! - [`apply_outcomes`]: 모은 보고서는 **받은 sha**에만 묶는다. sha는 호출하는 쪽이 저장한 체크포인트의 것을 넘기며 이 모듈은 다른 값을 만들지 않는다. 모으지 않은 서비스의 기록은 지우지도 새 sha로 옮기지도 않는다.
//!
//! # Node와 다르게 한 점
//! 1. 실행 오류·시간 초과·상한 초과·파서 오류는 "찾지 못함" 항목이 아니라 [`ServiceOutcome::Failed`]다(위). 보고서가 비어 있거나 읽었지만 케이스가 0개인 것은 옛 TS처럼 "찾지 못함"이다.
//! 2. 서비스 폴더의 `package.json`은 **일반 파일이고 [`MAX_PACKAGE_JSON_BYTES`] 이하일 때만** 읽는다(링크·큰 파일은 읽지 않아 실행기를 알 수 없음으로 둔다 = 그 서비스는 모으지 않는다). 상한은 읽기 전에 본다.
//! 3. 한 서비스가 실패해도 다른 서비스는 계속 모은다(옛 TS는 던지면 나머지를 모으지 않았다).
//! 4. 케이스 수가 [`MAX_CASES`]를 넘으면 일부만 남기지 않고 실패다.

use std::collections::HashSet;
use std::future::Future;
use std::pin::Pin;
use std::time::Duration;

use jangseung_guard::js_json::{object, JsObject, JsValue};
use jangseung_guard::test_results::{parse_jest_like_json, parse_junit_xml};
use jangseung_guard::test_run::{build_test_run_plan, detect_runner, report_roots_for_includes, runner_label, split_collected_reports, CONTAINER_PROJECT_ROOT};

use crate::container_verify::Cancel;
use crate::gate_host::{ExecOutput, SandboxFailure};

/// 수거 명령 하나의 시간 상한(ms)
pub const COLLECT_TIMEOUT_MS: u64 = 15_000;
/// 수거 명령이 돌려줄 수 있는 글의 상한(바이트). 효과는 이만큼까지만 읽고 넘으면 오류로 답한다
pub const MAX_COLLECT_BYTES: usize = 8 * 1024 * 1024;
/// 서비스 폴더의 `package.json`을 읽는 상한(바이트)
pub const MAX_PACKAGE_JSON_BYTES: u64 = 1024 * 1024;
/// 사이드카 파일을 읽고 쓰는 상한(바이트). 쓸 글이 이를 넘으면 다시 읽지 못하는 파일을 만들지 않으려 쓰지 않는다
pub const MAX_SIDECAR_BYTES: u64 = 32 * 1024 * 1024;
/// 사이드카가 담을 수 있는 서비스 수
pub const MAX_STORED_SERVICES: usize = 256;
/// 보고서 하나가 담을 수 있는 케이스 수
pub const MAX_CASES: usize = 50_000;
/// 사이드카 파일의 형식 번호
pub const SIDECAR_VERSION: f64 = 1.0;

pub type BoxFut<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

// ───────────────────────── 서비스 고르기 ─────────────────────────

/// 선언한 test 항목을 이번 게이트가 모두 통과시킨 서비스(`servicesWithPassedGateTests`). 순서는 선언에 처음 나온 순서다.
/// 같은 이름의 체크가 둘 이상이면 모두 통과해야 하고, test가 아닌 단계의 체크와 선언에 없는 이름은 세지 않는다
pub fn services_with_passed_gate_tests(tests: &[JsValue], checks: &[JsValue]) -> Vec<String> {
    let mut order: Vec<&str> = Vec::new();
    // 서비스 → 선언 항목의 이름들(이름을 읽지 못한 항목이 있으면 None: 맞출 수 없으니 그 서비스는 고르지 않는다)
    let mut declared: Vec<(&str, Option<Vec<&str>>)> = Vec::new();
    for test in tests {
        let Some(service) = test.prop("service").and_then(JsValue::as_str) else { continue };
        let name = test.prop("name").and_then(JsValue::as_str);
        match declared.iter_mut().find(|(known, _)| *known == service) {
            Some((_, names)) => match (names.as_mut(), name) {
                (Some(names), Some(name)) => names.push(name),
                _ => *names = None,
            },
            None => {
                order.push(service);
                declared.push((service, name.map(|name| vec![name])));
            }
        }
    }
    // 이름을 읽지 못한 체크는 (어느 이름의 통과도 아니므로) 세지 않는다. 같은 이름의 읽지 못한 모양이 통과를 가리지 못하게, 이름이 맞는 체크 중 하나라도 `ok`가 참이 아니면 실패다
    let all_checks_named = |name: &str| -> bool {
        let named: Vec<bool> = checks
            .iter()
            .filter(|check| check.prop("stage").and_then(JsValue::as_str) == Some("test") && check.prop("name").and_then(JsValue::as_str) == Some(name))
            .map(|check| matches!(check.prop("ok"), Some(JsValue::Bool(true))))
            .collect();
        !named.is_empty() && named.iter().all(|ok| *ok)
    };
    order
        .into_iter()
        .filter(|service| {
            let Some((_, Some(names))) = declared.iter().find(|(known, _)| known == service) else { return false };
            names.iter().all(|name| all_checks_named(name))
        })
        .map(str::to_owned)
        .collect()
}

// ───────────────────────── 서비스 폴더 읽기와 수거 명령(효과) ─────────────────────────

/// 서비스 폴더(프로젝트 루트 기준 상대 경로) 안의 힌트를 읽는다. 읽지 못하면 없는 것으로 답한다(그러면 실행기를 알 수 없어 그 서비스는 모으지 않는다)
pub trait ServiceFiles: Send + Sync {
    /// `package.json`을 읽어 파싱한 값. 파일이 없거나, 일반 파일이 아니거나(링크), [`MAX_PACKAGE_JSON_BYTES`]를 넘거나, JSON이 아니면 `None`이다. 상한은 읽기 전에 본다
    fn package_json(&self, service_path: &str) -> Option<JsValue>;
    /// `pom.xml`이 있는가
    fn has_pom_xml(&self, service_path: &str) -> bool;
    /// 서비스 폴더에 그 이름의 파일(`gradlew`·`mvnw`)이 있는가
    fn has_file(&self, service_path: &str, name: &str) -> bool;
}

/// 엔진이 꽂는 바깥 효과
pub trait ReportEffects: Send + Sync {
    fn files(&self) -> &dyn ServiceFiles;

    /// 서비스 컨테이너 안에서 명령을 돌린다(`sandbox.exec`). **돌려주는 글은 [`MAX_COLLECT_BYTES`]까지만 읽어 와야 한다**(넘으면 `Err`. 잘린 글을 `Ok`로 돌려주지 않는다).
    /// 이 Future를 버리는 것이 곧 취소다(시간 상한·취소 신호가 먼저 오면 버려지고, 효과는 컨테이너 안 프로세스를 끊어야 한다). 종료 코드가 0이 아니어도 글이 있으면 쓴다
    /// (수거 명령의 마지막 `[ -f ]`가 거짓이면 종료 코드가 1이다)
    fn exec(&self, service: String, command: Vec<String>) -> BoxFut<'_, Result<ExecOutput, SandboxFailure>>;
}

/// 수거 대상이 될 수 있는 서비스(프로젝트의 managed 항목). 서비스가 `ready`인지는 호출하는 쪽이 고른다
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServiceTarget {
    pub name: String,
    pub path: String,
    pub template: String,
    pub includes: Vec<String>,
    /// 스냅샷의 서비스 상태(`ready`만 수거한다)
    pub state: Option<String>,
}

/// 서비스 하나를 모은 결과
#[derive(Debug, Clone, PartialEq)]
pub enum ServiceOutcome {
    /// 케이스를 하나 이상 읽었다. `run`은 `{cases: [...]}`
    Report { runner: String, run: JsValue },
    /// 보고서가 없거나 읽었지만 케이스가 없다. `unreadable`은 글은 있었는데 케이스를 하나도 못 읽은 경우다(알림을 더 낸다)
    NotFound { runner: String, unreadable: bool },
    /// 모으지 못했다(시간 초과·취소·실행 오류·상한 초과·파서 오류). 기록을 바꾸지 않고 알림이 된다
    Failed(String),
}

/// 모은 결과. `cancelled`가 참이면 종료 신호 때문에 멈춘 것이다(남은 서비스는 모으지 않았다)
#[derive(Debug, Clone, PartialEq)]
pub struct Collection {
    pub outcomes: Vec<(String, ServiceOutcome)>,
    pub cancelled: bool,
}

/// 실행기를 정하고 수거 명령을 만든다. 실행기를 알 수 없으면 `None`이다(그 서비스는 모으지 않는다)
fn plan_for(target: &ServiceTarget, files: &dyn ServiceFiles) -> Option<(&'static str, jangseung_guard::test_run::TestRunPlan)> {
    let package_json = files.package_json(&target.path);
    let runner = detect_runner(&target.template, files.has_pom_xml(&target.path), package_json.as_ref())?;
    // 래퍼는 gradle·maven만 본다(`hasBuildWrapper`: 그 밖의 실행기는 늘 참)
    let wrapper = match runner {
        "gradle" => files.has_file(&target.path, "gradlew"),
        "maven" => files.has_file(&target.path, "mvnw"),
        _ => true,
    };
    let roots = report_roots_for_includes(&target.includes, CONTAINER_PROJECT_ROOT);
    let plan = build_test_run_plan(runner, None, None, None, Some(wrapper), &roots).ok()?;
    Some((runner, plan))
}

/// 수거 명령의 출력을 보고서 값으로 읽는다(`collectParsedRun`의 뒤쪽): 파일별로 나눠 이어 붙이고 비었으면 `{cases: []}`, 아니면 형식에 맞는 파서로 읽는다.
/// 돌려주는 두 번째 값은 "글은 있었는가"다
fn parse_collected(stdout: &str, format: &str) -> Result<(JsValue, bool), String> {
    let text = split_collected_reports(stdout, "report").into_iter().map(|(_, content)| content).collect::<Vec<_>>().join("\n\n");
    if jangseung_guard::js::trim(&text).is_empty() {
        return Ok((object(vec![("cases", Some(JsValue::Arr(Vec::new())))]), false));
    }
    let run = if format == "junit-xml" { parse_junit_xml(&text)? } else { parse_jest_like_json(&text)? };
    Ok((run, true))
}

fn case_count(run: &JsValue) -> Option<usize> {
    match run.prop("cases") {
        Some(JsValue::Arr(cases)) => Some(cases.len()),
        _ => None,
    }
}

/// 통과한 서비스(`passed`)를 `targets`의 순서대로 모은다(`collectGateTestReports`의 앞쪽). `ready`가 아닌 서비스와 실행기를 알 수 없는 서비스는 건너뛴다.
/// 수거 명령마다 [`COLLECT_TIMEOUT_MS`](`timeout_ms`)와 취소 신호를 건다. 취소가 서면 거기서 멈추고 `cancelled`다
pub async fn collect_service_reports(targets: &[ServiceTarget], passed: &[String], effects: &dyn ReportEffects, cancel: &Cancel, timeout_ms: u64) -> Collection {
    let wanted: HashSet<&str> = passed.iter().map(String::as_str).collect();
    let mut outcomes = Vec::new();
    let mut seen: HashSet<&str> = HashSet::new();
    for target in targets {
        if !wanted.contains(target.name.as_str()) || target.state.as_deref() != Some("ready") || !seen.insert(target.name.as_str()) {
            continue;
        }
        if cancel.is_cancelled() {
            return Collection { outcomes, cancelled: true };
        }
        let Some((runner, plan)) = plan_for(target, effects.files()) else { continue };
        let exec = effects.exec(target.name.clone(), plan.collect.clone());
        let raced = tokio::select! {
            result = tokio::time::timeout(Duration::from_millis(timeout_ms), exec) => Some(result),
            () = cancel.cancelled() => None,
        };
        let outcome = match raced {
            None => return Collection { outcomes, cancelled: true },
            Some(Err(_)) => ServiceOutcome::Failed(format!("수거 명령이 {}초 안에 끝나지 않았습니다", timeout_ms / 1000)),
            Some(Ok(Err(failure))) => ServiceOutcome::Failed(format!("수거 명령을 실행하지 못했습니다: {}", failure.message)),
            Some(Ok(Ok(output))) if output.stdout.len() > MAX_COLLECT_BYTES => ServiceOutcome::Failed("수거 명령의 출력이 상한을 넘어 보고서를 읽지 않았습니다".to_owned()),
            Some(Ok(Ok(output))) => match parse_collected(&output.stdout, plan.format) {
                Err(reason) => ServiceOutcome::Failed(format!("보고서를 읽지 못했습니다: {reason}")),
                Ok((run, had_text)) => match case_count(&run) {
                    None => ServiceOutcome::Failed("보고서를 읽은 값에 cases가 없습니다".to_owned()),
                    Some(count) if count > MAX_CASES => ServiceOutcome::Failed(format!("보고서의 케이스가 {MAX_CASES}개를 넘어 일부만 남기지 않았습니다")),
                    Some(0) => ServiceOutcome::NotFound { runner: runner.to_owned(), unreadable: had_text },
                    Some(_) => ServiceOutcome::Report { runner: runner.to_owned(), run },
                },
            },
        };
        outcomes.push((target.name.clone(), outcome));
    }
    Collection { outcomes, cancelled: false }
}

// ───────────────────────── 기록 ─────────────────────────

/// 저장하는 서비스 하나의 기록(`StoredTestRun`). 키 순서는 `{ at, source, runner, run, sha }`이다(옛 TS 객체와 같다)
pub fn stored_run(at: &str, runner: &str, run: JsValue, sha: &str) -> JsValue {
    object(vec![("at", Some(JsValue::str(at))), ("source", Some(JsValue::str("gate"))), ("runner", Some(JsValue::str(runner))), ("run", Some(run)), ("sha", Some(JsValue::str(sha)))])
}

/// 보고서를 하나도 못 찾았을 때 남길 안내(`gateReportNotFoundEntry`). 이전 기록이 없거나 이미 안내를 보여 주고 있을 때만 돌려준다(성공한 기록을 덮지 않는다). 키 순서는 `{ at, source, runner, run, sha, error }`다
pub fn gate_report_not_found_entry(previous: Option<&JsValue>, runner: &str, sha: &str, now: &str) -> Option<JsValue> {
    // 옛 TS: `if (previous && previous.error === undefined) return undefined`. 성공한 기록(안내가 없는 기록)은 덮지 않는다
    if previous.is_some_and(|previous| previous.prop("error").is_none()) {
        return None;
    }
    let label = runner_label(runner).ok()?;
    let error = format!(
        "게이트가 돌린 테스트 명령의 보고서를 찾지 못했습니다({label}가 기대하는 경로에 아무것도 남지 않았습니다) — workflow.tests의 명령이 JSON/XML 보고서를 남기는지 확인하세요(Vitest/Jest는 사용자 스크립트가 --reporter=json --outputFile을 쓰지 않으면 jangseung이 찾는 자리에 남지 않습니다)"
    );
    let JsValue::Obj(mut entry) = stored_run(now, runner, object(vec![("cases", Some(JsValue::Arr(Vec::new())))]), sha) else { unreachable!("object()는 객체를 돌려준다") };
    entry.set("error", JsValue::Str(error));
    Some(JsValue::Obj(entry))
}

/// 모은 결과를 기록(`results`)에 적는다. 바뀐 것이 있으면 `true`다. `Failed`는 기록을 건드리지 않는다. 모으지 않은 서비스의 기록은 그대로 둔다(지우지도 새 sha로 옮기지도 않는다)
pub fn apply_outcomes(results: &mut JsObject, outcomes: &[(String, ServiceOutcome)], sha: &str, now: &str) -> bool {
    let mut changed = false;
    for (name, outcome) in outcomes {
        match outcome {
            ServiceOutcome::Failed(_) => {}
            ServiceOutcome::Report { runner, run } => {
                results.set(name, stored_run(now, runner, run.clone(), sha));
                changed = true;
            }
            ServiceOutcome::NotFound { runner, .. } => {
                if let Some(entry) = gate_report_not_found_entry(results.get(name), runner, sha, now) {
                    results.set(name, entry);
                    changed = true;
                }
            }
        }
    }
    changed
}

/// 실패한 서비스를 사람이 읽는 글로(알림에 쓴다). 서비스 이름과 이유는 [`crate::merge_preview_plan::plain_text`]로 거른다
pub fn failure_lines(outcomes: &[(String, ServiceOutcome)]) -> Vec<String> {
    use crate::merge_preview_plan::plain_text;
    outcomes
        .iter()
        .filter_map(|(name, outcome)| match outcome {
            ServiceOutcome::Failed(reason) => Some(format!("{}: {}", plain_text(name), plain_text(reason))),
            ServiceOutcome::NotFound { unreadable: true, .. } => Some(format!("{}: 보고서 글은 있었지만 읽을 수 있는 케이스가 없었습니다", plain_text(name))),
            _ => None,
        })
        .collect()
}

// ───────────────────────── 사이드카 글 ─────────────────────────

/// 사이드카 파일의 글(`JSON.stringify({ version: 1, savedAt, results }, null, 2)`, 끝 줄바꿈 없음)
pub fn sidecar_text(results: &JsObject, saved_at: &str) -> String {
    let document = object(vec![("version", Some(JsValue::Num(SIDECAR_VERSION))), ("savedAt", Some(JsValue::str(saved_at))), ("results", Some(JsValue::Obj(results.clone())))]);
    jangseung_guard::js_json::stringify_indent(&document, 2, &jangseung_guard::js::json_quote)
}

/// 저장된 기록 하나가 읽을 수 있는 모양인가: 객체이고 `at`·`source`는 글, `run.cases`는 배열이다. 모르는 모양은 버린다(근거가 줄어드는 쪽이다)
fn is_stored_run(value: &JsValue) -> bool {
    matches!(value, JsValue::Obj(_))
        && value.prop("at").and_then(JsValue::as_str).is_some()
        && value.prop("source").and_then(JsValue::as_str).is_some()
        && matches!(value.prop("run").and_then(|run| run.prop("cases")), Some(JsValue::Arr(_)))
        && value.prop("sha").is_none_or(|sha| sha.as_str().is_some())
        && value.prop("error").is_none_or(|error| error.as_str().is_some())
}

/// 사이드카 글을 읽는다. 글이 JSON이 아니거나 `version`이 1이 아니거나 `results`가 객체가 아니면 `Err`다(옛 TS는 무시하고 빈 기록으로 시작한다. 호출하는 쪽이 같이 무시한다).
/// 읽을 수 없는 모양의 항목은 버리고, 항목이 [`MAX_STORED_SERVICES`]를 넘으면 `Err`다(일부만 남기지 않는다)
pub fn parse_sidecar(text: &str) -> Result<JsObject, String> {
    let document = jangseung_guard::js_json::parse(text)?;
    if !matches!(document.prop("version"), Some(JsValue::Num(version)) if *version == SIDECAR_VERSION) {
        return Err("알 수 없는 형식".to_owned());
    }
    let Some(JsValue::Obj(results)) = document.prop("results") else { return Err("알 수 없는 형식".to_owned()) };
    if results.entries().len() > MAX_STORED_SERVICES {
        return Err(format!("기록된 서비스가 {MAX_STORED_SERVICES}개를 넘습니다"));
    }
    let mut kept = JsObject::new();
    for (name, value) in results.entries_js_order() {
        if is_stored_run(value) {
            kept.set(name, value.clone());
        }
    }
    Ok(kept)
}

// ───────────────────────── 이벤트 ─────────────────────────

/// `{ type: 'tests_changed', revision, running: [] }`(`markTestsChanged`가 내는 이벤트)
pub fn tests_changed_event(revision: f64) -> JsValue {
    object(vec![("type", Some(JsValue::str("tests_changed"))), ("revision", Some(JsValue::Num(revision))), ("running", Some(JsValue::Arr(Vec::new())))])
}

/// 스냅샷의 `testsRevision`을 하나 올리고 `testsRunning`을 비운다(`markTestsChanged`). 새 번호를 돌려준다. 번호를 숫자로 읽지 못하면 0에서 시작한다(옛 `?? 0`)
pub fn bump_tests_revision(snapshot: &mut JsObject) -> f64 {
    let revision = match snapshot.get("testsRevision") {
        Some(JsValue::Num(number)) if number.is_finite() => number + 1.0,
        _ => 1.0,
    };
    snapshot.set("testsRevision", JsValue::Num(revision));
    snapshot.set("testsRunning", JsValue::Arr(Vec::new()));
    revision
}

/// 알림 글(`[jangseung] 게이트가 남긴 시험 보고를 모으지 못해 …`). `reasons`는 [`failure_lines`]나 단일 사유다
pub fn failure_notice(reasons: &[String]) -> String {
    format!("[jangseung] 게이트가 남긴 시험 보고를 모으지 못해 이 체크포인트의 시험 근거가 비어 있습니다. 요구사항과 올리기 전 점검에서 재확인이 필요하다고 보일 수 있습니다: {}", reasons.join("; "))
}
