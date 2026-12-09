//! 터미널 실행의 끝 글·`run_finished` 이벤트·모델 이름 다듬기·모델 관측 파일(`engine/close_text.rs`·`engine/model_observation.rs`, H6a-4a, ADR-300, #1664)을 진짜 TS가 낸 벡터와 견준다.
//! 벡터: `vectors/close-text-vectors.json`(생성: `apps/studio/lib/server/sessions-close-text-vectors.test.ts`). 어디에도 잇지 않았다: 시험이 새 함수를 직접 부른다.
//! 모든 파일은 임시 폴더다. 환경은 `Env::from_pairs`로 넘기고 프로세스 환경을 바꾸지 않는다.
use std::collections::BTreeMap;
use std::path::Path;

use jangseung_guard::js_json::{self, JsValue};
use jangseung_server::auth::Env;
use jangseung_server::engine::close_text::{
    clean_model_name, closed_summary, observed_run_model, platform_notice_text, reverted_terminal_note, reverted_text, run_finished_event, stopped_summary, ClosedInput, RunFinished, StoppedRun,
};
use jangseung_server::engine::model_observation::{cli_model_override, read_observations, record_observation, Observation, ENV_FILE};
use jangseung_server::engine::terminal_telemetry::{RunUsage, Tokens};
use jangseung_session::terminal::CloseText;
use serde_json::Value;

fn vectors() -> Value {
    serde_json::from_str(include_str!("vectors/close-text-vectors.json")).unwrap_or_else(|error| panic!("벡터 파일: {error}"))
}

fn strings(value: &Value) -> Vec<String> {
    value.as_array().expect("배열").iter().map(|item| item.as_str().expect("글").to_owned()).collect()
}

fn opt_strings(value: &Value) -> Option<Vec<String>> {
    if value.is_null() {
        None
    } else {
        Some(strings(value))
    }
}

fn opt_str(value: &Value) -> Option<&str> {
    value.as_str()
}

fn env_of(env: &Value) -> Env {
    let mut pairs: Vec<(String, String)> = Vec::new();
    if let Some(limit) = env["limit"].as_str() {
        pairs.push(("JANGSEUNG_USER_TOKEN_LIMIT".to_owned(), limit.to_owned()));
    }
    if let Some(window) = env["window"].as_str() {
        pairs.push(("JANGSEUNG_USER_TOKEN_WINDOW".to_owned(), window.to_owned()));
    }
    Env::from_pairs(pairs)
}

fn stopped_run(run: &Value) -> StoppedRun<'_> {
    StoppedRun { stop_reason: opt_str(&run["stopReason"]), limit_kind: opt_str(&run["limitKind"]), by: opt_str(&run["by"]) }
}

fn tokens_of(value: &Value) -> Tokens {
    let read = |key: &str| value[key].as_f64().unwrap_or_else(|| panic!("{key}"));
    Tokens { input_tokens: read("inputTokens"), output_tokens: read("outputTokens"), cache_read_tokens: read("cacheReadTokens"), cache_write_tokens: read("cacheWriteTokens") }
}

fn close_text_of(name: &str) -> CloseText {
    match name {
        "stopped" => CloseText::Stopped,
        "platform_kept" => CloseText::PlatformKept,
        "kept" => CloseText::Kept,
        "reverted" => CloseText::Reverted,
        "cancelled_report" => CloseText::CancelledReport,
        "settled" => CloseText::Settled,
        other => panic!("모르는 갈래 {other}"),
    }
}

#[test]
fn 되돌린_결과_글은_진짜_ts와_같다() {
    let table = vectors();
    let cases = table["revertedText"].as_array().unwrap();
    assert_eq!(cases.len(), 30);
    for case in cases {
        let (reverted, kept) = (strings(&case["reverted"]), strings(&case["keptDocs"]));
        let restorable = case["restorable"].as_bool().unwrap();
        assert_eq!(reverted_text(&reverted, &kept, restorable), case["text"].as_str().unwrap(), "{case}");
    }
}

#[test]
fn 멈춘_이유_글은_진짜_ts와_같다() {
    let table = vectors();
    let cases = table["stoppedSummary"].as_array().unwrap();
    assert_eq!(cases.len(), 60);
    for case in cases {
        let run = &case["run"];
        let reverted = opt_strings(&case["reverted"]);
        let kept = strings(&case["keptDocs"]);
        let got = stopped_summary(&stopped_run(run), &env_of(&run["env"]), run["tokenLimit"].as_f64(), reverted.as_deref(), case["revertError"].as_str().unwrap(), &kept).expect("글");
        assert_eq!(got, case["text"].as_str().unwrap(), "{case}");
    }
}

#[test]
fn 닫기_글_네_갈래는_진짜_ts와_같다() {
    let table = vectors();
    let cases = table["closedSummary"].as_array().unwrap();
    assert_eq!(cases.len(), 240);
    let mut changed = 0;
    for case in cases {
        let run = &case["run"];
        let reverted = opt_strings(&case["reverted"]);
        let kept = strings(&case["keptDocs"]);
        let env = env_of(&run["env"]);
        let input = ClosedInput {
            outcome_known: case["outcomeKnown"].as_bool().unwrap(),
            reverted: reverted.as_deref(),
            kept_docs: &kept,
            revert_error: case["revertError"].as_str().unwrap(),
            run: stopped_run(run),
            env: &env,
            session_limit: run["tokenLimit"].as_f64(),
        };
        let summary = case["summary"].as_str().unwrap();
        let got = closed_summary(close_text_of(case["text"].as_str().unwrap()), summary, &input).expect("글");
        assert_eq!(got, case["out"].as_str().unwrap(), "{case}");
        if got != summary {
            changed += 1;
        }
    }
    // 글을 바꾸는 사례가 충분히 들어 있다(사례가 모두 그대로 통과하는 벡터는 아무것도 확인하지 않는다)
    assert!(changed > 100, "{changed}");
}

#[test]
fn 알림_글은_진짜_ts와_같다() {
    let table = vectors();
    for case in table["terminalNote"].as_array().unwrap() {
        let got = reverted_terminal_note(case["request"].as_str().unwrap(), &strings(&case["reverted"]));
        assert_eq!(got.as_deref(), case["out"].as_str(), "{case}");
    }
    assert_eq!(reverted_terminal_note("요청", &[]), None);
    for case in table["platformNotice"].as_array().unwrap() {
        assert_eq!(platform_notice_text(case["failure"].as_str().unwrap()), case["out"].as_str().unwrap());
    }
}

fn run_usage_of(value: &Value) -> Option<RunUsage> {
    if value.is_null() {
        return None;
    }
    let mut by_model = BTreeMap::new();
    for (name, tokens) in value["usageByModel"].as_object().unwrap() {
        by_model.insert(name.clone(), tokens_of(tokens));
    }
    Some(RunUsage { usage: tokens_of(&value["usage"]), usage_by_model: by_model, model_calls: u32::try_from(value["modelCalls"].as_u64().unwrap()).unwrap() })
}

#[test]
fn run_finished_이벤트는_진짜_ts와_같은_글자다() {
    let table = vectors();
    let cases = table["runFinished"].as_array().unwrap();
    assert_eq!(cases.len(), 7);
    for case in cases {
        let input = &case["input"];
        let finished = &input["finished"];
        let usage = run_usage_of(&input["usage"]);
        let snapshot = &input["snapshot"];
        // 스냅샷의 합계: 키가 없으면 없음, null이면 null(`sessionTokens: null`)
        let tokens: Option<JsValue> = match snapshot.get("tokens") {
            None => None,
            Some(Value::Null) => Some(JsValue::Null),
            Some(value) => Some(js_json::parse(&value.to_string()).unwrap()),
        };
        let event = run_finished_event(&RunFinished {
            run_id: "run-1",
            status: finished["status"].as_str().unwrap(),
            summary: finished["summary"].as_str().unwrap(),
            incomplete: opt_str(&finished["incomplete"]),
            unguarded_writes: finished["unguardedWrites"].as_bool().unwrap_or(false),
            platform_failure: opt_str(&finished["platformFailure"]),
            usage: usage.as_ref(),
            duration_ms: input["durationMs"].as_f64().unwrap(),
            session_tokens: tokens.as_ref(),
            next_demo_request: opt_str(&snapshot["nextDemoRequest"]),
            next_demo_question: opt_str(&snapshot["nextDemoQuestion"]),
        });
        assert_eq!(js_json::stringify(&event), case["event"].as_str().unwrap(), "{}", case["name"]);
    }
}

#[test]
fn 진짜_세션_흐름이_낸_닫기_글과_이벤트와_같다() {
    let table = vectors();
    let real = &table["realFlow"];
    let wanted = real["runFinished"].as_str().unwrap();
    let parsed: Value = serde_json::from_str(wanted).unwrap();
    let full = parsed["summary"].as_str().unwrap();
    // 사유 글은 되돌림 결과 앞까지(진짜 흐름의 사유는 StopFailure 훅이 쓴 글이다)
    let reason = full.split("\n\n").next().unwrap();
    let files = strings(&real["revertedFiles"]);
    let env = Env::default();
    let input = ClosedInput { outcome_known: false, reverted: Some(&files), kept_docs: &[], revert_error: "", run: StoppedRun::default(), env: &env, session_limit: None };
    let summary = closed_summary(CloseText::Reverted, reason, &input).unwrap();
    assert_eq!(summary, full);
    let event = run_finished_event(&RunFinished {
        run_id: "<runId>",
        status: "failed",
        summary: &summary,
        incomplete: None,
        unguarded_writes: false,
        platform_failure: None,
        usage: None,
        duration_ms: -1.0,
        session_tokens: None,
        next_demo_request: None,
        next_demo_question: None,
    });
    assert_eq!(js_json::stringify(&event), wanted);
}

#[test]
fn 텔레메트리의_모델_이름은_진짜_ts와_같이_다듬는다() {
    let table = vectors();
    for case in table["cleanModelName"].as_array().unwrap() {
        let got = case["input"].as_str().and_then(clean_model_name);
        assert_eq!(got.as_deref(), case["out"].as_str(), "{case}");
    }
    let cases = table["observedModel"].as_array().unwrap();
    assert_eq!(cases.len(), 9);
    for case in cases {
        let usage = run_usage_of(&case["usageByModel"].as_object().map_or(Value::Null, |by_model| serde_json::json!({ "usage": tokens_json(), "usageByModel": by_model, "modelCalls": 1 })));
        assert_eq!(observed_run_model(usage.as_ref()).as_deref(), case["out"]["model"].as_str(), "{case}");
    }
}

fn tokens_json() -> Value {
    serde_json::json!({ "inputTokens": 1, "outputTokens": 2, "cacheReadTokens": 3, "cacheWriteTokens": 4 })
}

#[test]
fn 세션에_정한_모델_걸러내기는_진짜_ts와_같다() {
    let table = vectors();
    for case in table["cliModelOverride"].as_array().unwrap() {
        assert_eq!(cli_model_override(case["input"].as_str()).as_deref(), case["out"].as_str(), "{case}");
    }
}

fn record_of(value: &Value) -> Option<Observation> {
    let model_id = value["modelId"].as_str()?.to_owned();
    let passed = value["passed"].as_bool()?;
    let number = |item: &Value| match item {
        Value::String(text) => text.strip_prefix('@').map(|name| match name {
            "NaN" => f64::NAN,
            "Infinity" => f64::INFINITY,
            other => panic!("모르는 표시 {other}"),
        }),
        other => other.as_f64(),
    };
    Some(Observation { model_id, passed, latency_ms: number(&value["latencyMs"])?, cost_usd: value.get("costUsd").and_then(number) })
}

fn fill(count: usize) -> String {
    let items: Vec<Value> = (0..count).map(|index| serde_json::json!({ "modelId": format!("m{index}"), "passed": index % 2 == 0, "latencyMs": index })).collect();
    // 진짜 TS는 `JSON.stringify(목록, null, 2)`로 만든다. 읽는 쪽이 보는 것은 값이라 글자 모양은 중요하지 않다
    serde_json::to_string_pretty(&items).unwrap()
}

#[test]
fn 관측_파일은_진짜_ts와_같은_글자로_쓰인다() {
    let table = vectors();
    let cases = table["observation"].as_array().unwrap();
    assert_eq!(cases.len(), 18);
    let mut written = 0;
    for case in cases {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("observations").join("model-observations.json");
        let env = Env::from_pairs([(ENV_FILE, path.to_str().unwrap())]);
        assert_eq!(jangseung_server::engine::model_observation::observations_path(&env).unwrap(), path);
        if case["initial"].is_string() || case["fill"].is_number() {
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            let initial = case["initial"].as_str().map_or_else(|| fill(usize::try_from(case["fill"].as_u64().unwrap()).unwrap()), str::to_owned);
            std::fs::write(&path, initial).unwrap();
        }
        let mut errors: Vec<String> = Vec::new();
        for record in case["records"].as_array().unwrap() {
            match record_of(record) {
                Some(observation) => {
                    if let Err(error) = record_observation(&path, &observation) {
                        errors.push(error);
                    }
                }
                // 글이 아닌 모델 id·참/거짓이 아닌 passed는 Rust 타입이 만들 수 없다(진짜 TS는 같은 값을 거절한다)
                None => errors.push("모델 실측값이 올바르지 않습니다".to_owned()),
            }
        }
        let expected_errors: Vec<String> = strings(&case["errors"]);
        assert_eq!(errors, expected_errors, "{}", case["name"]);
        let count = usize::try_from(case["count"].as_u64().unwrap()).unwrap();
        let list = read_observations(&path).unwrap();
        assert_eq!(list.len(), count, "{}", case["name"]);
        match case["text"].as_str() {
            Some(text) => {
                assert_eq!(std::fs::read_to_string(&path).unwrap(), text, "{}", case["name"]);
                written += 1;
            }
            None if case.get("text").is_some() => assert!(!path.exists(), "{}", case["name"]),
            None => {
                // 큰 파일: 개수와 처음·끝 항목, 글자의 길이
                let text = std::fs::read_to_string(&path).unwrap();
                assert_eq!(text.len() as u64, case["textLength"].as_u64().unwrap(), "{}", case["name"]);
                let first = js_json::stringify(&list[0]);
                let last = js_json::stringify(list.last().unwrap());
                assert_eq!(first, case["first"].to_string(), "{}", case["name"]);
                assert_eq!(last, case["last"].to_string(), "{}", case["name"]);
                written += 1;
            }
        }
    }
    assert_eq!(written, 12);
}

#[test]
fn 환경이_가리킨_위치가_절대_경로가_아니면_정하지_못한다() {
    for value in ["", "relative/obs.json", "./obs.json"] {
        let env = Env::from_pairs([(ENV_FILE, value)]);
        assert!(jangseung_server::engine::model_observation::observations_path(&env).is_err(), "{value:?}");
    }
    let home = Env::from_pairs([("HOME", "/home/someone")]);
    assert_eq!(jangseung_server::engine::model_observation::observations_path(&home).unwrap(), Path::new("/home/someone/.cache/jangseung/model-observations.json"));
}
