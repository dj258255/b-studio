//! 터미널 실행을 닫을 때의 글과 `run_finished` 이벤트(H6a-4a, ADR-300, #1664). `apps/studio/lib/server/sessions.ts`의 `abandonTerminalRun`·`announceTerminalRun`에서 글과 이벤트를 만드는 부분만 꺼냈다.
//! **어디에도 잇지 않았다**: 닫기 조립(H6a-4b)이 이 함수들을 부른다. 지금은 시험이 직접 부른다. 모두 순수 함수다(파일·시계·환경을 읽지 않는다. 환경은 `Env`로 받는다).
//!
//! 갈래는 코어(`jangseung_session::terminal::CloseText`)가 이미 정한다. 이 모듈은 그 갈래를 입력으로 받아 글을 만든다. 글은 진짜 TS와 같은 글자여야 한다(`tests/vectors/close-text-vectors.json`, 생성: `sessions-close-text-vectors.test.ts`).
//! 이미 있는 것은 다시 만들지 않았다: `describe_window`·`format_token_count`·`user_limit_setting`·`clip_text`(terminal_prompt.rs), `RunUsage`(terminal_telemetry.rs).
//!
//! # 옮기지 않은 것 (사용자 결정 2026-12-05)
//! `run_finished.model`의 **첫 갈래**(상태 줄이 알린 모델, `terminalActivity.model`)는 옮기지 않았다. 엔진에 상태 줄 처리(`terminal-activity`)가 없다. 둘째 갈래(텔레메트리에 모델 이름이 하나뿐일 때 그것)만 쓴다.
//! 그래서 Node에서 상태 줄이 모델을 알린 실행은 Rust 엔진에서 `model`이 비거나 다른 값일 수 있다. 표시용 필드이고 라우팅(모델 관측)과 무관하다(관측은 세션에 정한 모델 id만 쓴다, `model_observation.rs`).
//!
//! # 막는 쪽/여는 쪽 (함수마다)
//! 이 모듈은 아무것도 막거나 열지 않는다. 글과 이벤트가 **화면에 보이는 말**이고 판정(통과·되돌리기)은 코어가 이미 했다. 그래도 틀리면 안 되는 자리를 적는다.
//! - `reverted_text`·`stopped_summary`·`closed_summary`·`reverted_terminal_note`: 말하는 쪽. 되돌리지 못했다는 사실(`reverted == None`)을 "되돌렸다"로 쓰지 않는다. 모르는 값(한도 설정 오류·토큰 수를 글로 못 쓴 것)은 글을 지어내지 않고 `Err`로 돌려준다
//!   (Node는 던지고, 닫기 단계가 던진 오류를 로그만 남기고 요약을 바꾸지 않는다. 부르는 쪽이 같게 처리한다).
//! - `run_finished_event`: 말하는 쪽. `platformFailure`는 비어 있으면 키를 빼고(Node의 참/거짓 판정), 사용량이 없으면 `usage`·`metrics`를 지어내지 않는다.
//! - `clean_model_name`·`observed_run_model`: **표시 전용**. CLI가 보낸 값이라 판정에 쓰지 않는다. 길이 상한과 제어 글자 제거는 막는 쪽(넓게 맞춰도 더 줄일 뿐)이다.

use jangseung_guard::docker_format::strip_ansi;
use jangseung_guard::js;
use jangseung_guard::js_json::{object, JsObject, JsValue};
use jangseung_session::terminal::CloseText;

use super::terminal_prompt::{clip_text, describe_window, format_token_count, user_limit_setting, UsageWindow, UserLimitSetting};
use super::terminal_telemetry::RunUsage;
use crate::auth::Env;

/// 문서로 남긴 파일을 글에 보이는 개수(`SHOWN_DOCS`)
const SHOWN_DOCS: usize = 5;
/// 모델 이름의 길이 상한(UTF-16 코드 단위, `MODEL_NAME_CHARS`)
const MODEL_NAME_CHARS: usize = 80;
/// 다음 요청의 에이전트에게 알리는 글에 보이는 되돌린 파일의 수와 요청 글의 길이
const NOTE_FILES: usize = 20;
const NOTE_REQUEST_CHARS: usize = 200;

// ───────────────────────── 되돌린 결과 글 ─────────────────────────

fn kept_sentence(kept_docs: &[String]) -> String {
    let shown = kept_docs.iter().take(SHOWN_DOCS).map(String::as_str).collect::<Vec<_>>().join(", ");
    let more = if kept_docs.len() > SHOWN_DOCS { format!(" 외 {}개", kept_docs.len() - SHOWN_DOCS) } else { String::new() };
    format!("문서 {}개({shown}{more})는 되돌리지 않고 체크포인트로 남겼습니다", kept_docs.len())
}

/// `revertedText(reverted, keptDocs, { restorable })`(revert-outcome.ts). 되돌린 것도 남긴 것도 없으면 "바뀐 파일은 없었습니다", 되돌린 것이 있으면 개수(`restorable`이면 되살릴 수 있다는 말), 남긴 문서가 있으면 뒤에 덧붙인다
pub fn reverted_text(reverted: &[String], kept_docs: &[String], restorable: bool) -> String {
    if reverted.is_empty() {
        return if kept_docs.is_empty() { "바뀐 파일은 없었습니다".to_owned() } else { format!("되돌릴 변경은 없었고 {}", kept_sentence(kept_docs)) };
    }
    let main = format!("바뀐 파일 {}개를 되돌렸습니다{}", reverted.len(), if restorable { "(대화 탭에서 되살릴 수 있습니다)" } else { "" });
    if kept_docs.is_empty() {
        main
    } else {
        format!("{main}. {}", kept_sentence(kept_docs))
    }
}

/// 닫는 실행의 멈춘 까닭(`run.stopReason`·`run.limitKind`·`run.by`). `terminal_run.rs`의 `TerminalRunState`와 `ActiveRun`에서 읽는다
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct StoppedRun<'a> {
    /// 토큰 한도로 멈췄으면 `budget`
    pub stop_reason: Option<&'a str>,
    /// 어느 한도인지: `session`·`user`·`usage_unreadable`
    pub limit_kind: Option<&'a str>,
    /// 요청을 보낸 사람(사람 한도의 주인)
    pub by: Option<&'a str>,
}

/// `limitReason(run, limit)`: 한도로 멈췄을 때 어느 한도인지. 사람 한도는 새 세션을 만들어도 풀리지 않으므로 구분해서 말한다.
/// 사람 한도 설정이 잘못됐거나 토큰 수를 글로 쓰지 못하면 `Err`다(Node는 던진다)
fn limit_reason(run: &StoppedRun<'_>, env: &Env, session_limit: Option<f64>) -> Result<String, String> {
    match run.limit_kind {
        Some("usage_unreadable") => Ok("사람별 토큰 사용량 기록을 읽지 못해".to_owned()),
        Some("user") => {
            let personal: Option<UserLimitSetting> = user_limit_setting(&|name| env.get(name).map(str::to_owned), run.by)?;
            let window = personal.map_or(UsageWindow::Day, |setting| setting.window);
            let limit = personal.map_or(0.0, |setting| setting.limit);
            Ok(format!("{} 쓸 수 있는 토큰 한도({})에 도달해", describe_window(window), format_token_count(limit)?))
        }
        _ => Ok(format!("세션 토큰 한도({})에 도달해", format_token_count(session_limit.unwrap_or(0.0))?)),
    }
}

/// `stoppedSummary(run, limit, reverted, revertError, keptDocs)`: 멈춘 이유와 되돌린 결과. `reverted == None`이면 되돌리지 못한 것이고 `revert_error`가 그 이유다
pub fn stopped_summary(run: &StoppedRun<'_>, env: &Env, session_limit: Option<f64>, reverted: Option<&[String]>, revert_error: &str, kept_docs: &[String]) -> Result<String, String> {
    if run.stop_reason == Some("budget") {
        let reason = format!("{} 요청을 멈췄습니다", limit_reason(run, env, session_limit)?);
        return Ok(match reverted {
            None => format!("{reason}. 변경을 되돌리지 못했습니다: {revert_error}"),
            Some(files) => format!("{reason}. {}", reverted_text(files, kept_docs, false)),
        });
    }
    Ok(match reverted {
        None => format!("요청을 취소했지만 변경을 되돌리지 못했습니다: {revert_error}"),
        Some(files) if !files.is_empty() => format!("요청을 취소하고 {}", reverted_text(files, kept_docs, false)),
        Some(files) => format!("요청을 취소했습니다. {}", reverted_text(files, kept_docs, false)),
    })
}

/// `closedSummary`의 입력: 되돌리기가 끝난 뒤의 사실
#[derive(Clone, Copy, Debug)]
pub struct ClosedInput<'a> {
    /// 사유 글이 이미 되돌림 결과를 말했다(`outcomeKnown`, 이슈 #1303)
    pub outcome_known: bool,
    /// 되돌린 파일. `None`이면 되돌리지 못했다
    pub reverted: Option<&'a [String]>,
    /// 되돌리지 않고 체크포인트로 남긴 문서
    pub kept_docs: &'a [String],
    /// 되돌리지 못한 이유(`describe(revertError)`)
    pub revert_error: &'a str,
    pub run: StoppedRun<'a>,
    /// 사람 한도 설정을 읽는 환경(`JANGSEUNG_USER_TOKEN_LIMIT`·`JANGSEUNG_USER_TOKEN_WINDOW`)
    pub env: &'a Env,
    /// 세션 토큰 한도(`snapshot.tokenLimit`)
    pub session_limit: Option<f64>,
}

/// `build_summary`의 네 갈래(Node `abandonTerminalRun`의 `build_summary`). 돌려주는 값이 새 요약 글이다. 글을 바꾸지 않는 갈래(`Stopped`·`Settled`, 사유가 이미 결과를 말한 `Reverted`·`CancelledReport`)는 `summary`를 그대로 돌려준다.
/// 결과를 말하는 글은 되돌리기가 끝난 뒤에 붙인다. 사유 글에는 "되돌렸다"를 미리 쓰지 않는다. `.trim()`은 JS와 같은 공백 규칙이다
pub fn closed_summary(text: CloseText, summary: &str, input: &ClosedInput<'_>) -> Result<String, String> {
    Ok(match text {
        CloseText::PlatformKept => js::trim(&format!("{summary}\n\n변경은 되돌리지 않았습니다.")).to_owned(),
        CloseText::Kept => js::trim(&format!("{summary}\n\n샌드박스가 켜지는 중이거나 켜지지 못해 변경을 되돌리지 못했습니다. 바뀐 파일은 작업 복사본에 그대로 남아 있습니다.")).to_owned(),
        CloseText::Reverted | CloseText::CancelledReport => {
            // 사유가 이미 결과를 말했고(요청 사이 Git 맞추기의 되돌림) 이 되돌리기가 아무것도 찾지 못했으면 "바뀐 파일은 없었습니다"를 덧붙이지 않는다
            if input.outcome_known && input.reverted.is_some_and(<[String]>::is_empty) && input.kept_docs.is_empty() {
                return Ok(summary.to_owned());
            }
            if text == CloseText::CancelledReport {
                return stopped_summary(&input.run, input.env, input.session_limit, input.reverted, input.revert_error, input.kept_docs);
            }
            let outcome = match input.reverted {
                None => format!("변경을 되돌리지 못했습니다: {}", input.revert_error),
                Some(files) => reverted_text(files, input.kept_docs, true),
            };
            js::trim(&format!("{summary}\n\n{outcome}.")).to_owned()
        }
        CloseText::Stopped | CloseText::Settled => summary.to_owned(),
    })
}

/// `revertedTerminalNote`: 되돌린 실행의 변경을 다음 요청의 에이전트에게 알리는 글(`terminalNotes`에 쌓는다). 되돌린 파일이 없으면 쌓지 않는다(`None`)
pub fn reverted_terminal_note(request: &str, reverted: &[String]) -> Option<String> {
    if reverted.is_empty() {
        return None;
    }
    let shown = reverted.iter().take(NOTE_FILES).map(String::as_str).collect::<Vec<_>>().join(", ");
    let more = if reverted.len() > NOTE_FILES { " 외" } else { "" };
    Some(format!(
        "[jangseung] 앞 요청(\"{}\")의 변경은 검증을 통과하지 못했거나 닫혀서 마지막 체크포인트로 되돌렸습니다. 되돌린 파일 {}개: {shown}{more}. 이 파일을 다루기 전에 다시 읽으세요. 보관본은 jangseung 화면에서 되살릴 수 있습니다.",
        clip_text(request, NOTE_REQUEST_CHARS),
        reverted.len()
    ))
}

/// `notice_platform`의 글(`platformNoticeText`): 샌드박스·도커 쪽 문제로 검증하지 못해 되돌리지 않았다. 사유는 판정이 `NoticePlatform`일 때 늘 있다(`platform_failure`가 참일 때만 그 갈래다)
pub fn platform_notice_text(platform_failure: &str) -> String {
    format!("jangseung 쪽(샌드박스·도커) 문제로 검증하지 못했습니다. 바꾼 코드의 문제가 아니라서 변경을 되돌리지 않고 작업 복사본에 그대로 뒀습니다(체크포인트는 남기지 않았습니다). 문제를 해결한 뒤 다음 요청을 보내면 그때 이 변경을 다시 검증합니다: {platform_failure}")
}

// ───────────────────────── 모델 이름 ─────────────────────────

/// `cleanModelName(value)`(terminal-activity.ts): CLI가 알린 모델 이름을 한 줄·80자 안으로 다듬는다. 색 코드를 지우고 제어 글자를 빈칸으로 바꾸고 빈칸을 하나로 줄여 앞뒤를 자른다. 비면 없다.
/// 자르다가 서로게이트 쌍 가운데가 걸리면 JS는 짝 없는 서로게이트를 남기지만 Rust 문자열은 담지 못해 U+FFFD가 된다(`truncate_utf16`, 표시 전용이라 받아들인 차이)
pub fn clean_model_name(value: &str) -> Option<String> {
    let stripped = strip_ansi(value);
    let mut flat = String::new();
    let mut pending_space = false;
    for ch in stripped.chars() {
        let control = matches!(ch, '\u{0000}'..='\u{001f}' | '\u{007f}');
        if control || js::is_js_whitespace(ch) {
            pending_space = true;
            continue;
        }
        if pending_space {
            flat.push(' ');
            pending_space = false;
        }
        flat.push(ch);
    }
    // 끝에 남은 빈칸은 붙이지 않았고(`pending_space`), 앞의 빈칸은 첫 글자 앞에서 붙지 않게 아래에서 거른다
    let flat = js::trim(&flat).to_owned();
    if flat.is_empty() {
        return None;
    }
    if js::utf16_len(&flat) > MODEL_NAME_CHARS {
        let cut = js::truncate_utf16(&flat, MODEL_NAME_CHARS - 1);
        return Some(format!("{}…", js::trim_end(&cut)));
    }
    Some(flat)
}

/// `observedRunModel`의 **둘째 갈래**: 텔레메트리에 모델 이름이 하나뿐이면 그것(다듬은 것). 둘 이상이면(서브에이전트·보조 호출이 섞인다) 어느 것이 메인인지 알 수 없어 비운다.
/// 첫 갈래(상태 줄이 알린 모델)는 옮기지 않았다(모듈 머리말). 세션에 정해 둔 모델은 요청일 뿐 실제로 쓴 모델이 아니라서 쓰지 않는다
pub fn observed_run_model(usage: Option<&RunUsage>) -> Option<String> {
    let usage = usage?;
    if usage.usage_by_model.len() != 1 {
        return None;
    }
    usage.usage_by_model.keys().next().and_then(|name| clean_model_name(name))
}

// ───────────────────────── run_finished ─────────────────────────

/// 이 실행에 붙은 사용량이 있으면 그것(`run.terminalUsage`는 첫 모델 호출이 붙을 때 만들어지므로 호출 수가 0이면 없다)
pub fn run_usage_of(usage: &RunUsage) -> Option<&RunUsage> {
    (usage.model_calls > 0).then_some(usage)
}

/// `terminalRunMetrics(run)`: 터미널 실행의 합계를 `run_finished.metrics`에 실을 꼴로 만든다. 모델 이름별로만 세고 툴 시간은 재지 않는다.
/// `usageByModel`의 키 순서는 이름순이다(`RunUsage`가 삽입 순서를 기억하지 않는다. Node는 삽입 순서). 모델이 둘 이상일 때만 보이는 차이다
pub fn run_metrics(usage: &RunUsage) -> JsValue {
    let mut by_model = JsObject::new();
    for (name, tokens) in &usage.usage_by_model {
        by_model.set(name, tokens.to_js());
    }
    object(vec![
        ("modelCalls", Some(JsValue::Num(f64::from(usage.model_calls)))),
        ("maxContextTokens", Some(JsValue::Num(0.0))),
        ("toolMs", Some(JsValue::Num(0.0))),
        ("gateMs", Some(JsValue::Num(0.0))),
        ("usageByModel", Some(JsValue::Obj(by_model))),
    ])
}

/// `run_finished` 이벤트의 입력(Node의 `finished`·`run`·`session.snapshot`에서 읽는 값)
#[derive(Clone, Copy, Debug)]
pub struct RunFinished<'a> {
    pub run_id: &'a str,
    pub status: &'a str,
    pub summary: &'a str,
    /// 턴 상한에 닿았지만 통과해 남긴 실행(`max_turns`). 비어 있으면 키가 없다
    pub incomplete: Option<&'a str>,
    /// 이 컴퓨터 방식 터미널 실행이 게이트를 통과했다(#850). 거짓이면 키가 없다
    pub unguarded_writes: bool,
    /// 샌드박스·도커 쪽 문제로 검증하지 못한 사유. 비어 있으면 키가 없다(Node는 참/거짓으로 판정한다)
    pub platform_failure: Option<&'a str>,
    /// 이 실행에 붙은 사용량(`run_usage_of`). 없으면 `usage`·`metrics`·`model`이 없다
    pub usage: Option<&'a RunUsage>,
    /// 요청을 시작한 뒤 닫을 때까지의 벽시계 시간(ms, `elapsed_ms`)
    pub duration_ms: f64,
    /// `session.snapshot.tokens`. 없으면 키가 없다
    pub session_tokens: Option<&'a JsValue>,
    pub next_demo_request: Option<&'a str>,
    pub next_demo_question: Option<&'a str>,
}

/// `Math.round(performance.now() - startedMs)`: 반올림은 0.5를 올린다(`Math.round`)
pub fn elapsed_ms(started: std::time::Instant) -> f64 {
    (started.elapsed().as_secs_f64() * 1000.0 + 0.5).floor()
}

/// `run_finished` 이벤트(`runFinishedEvent`). 키 순서는 `type, runId, status, summary, incomplete?, unguardedWrites?, platformFailure?, usage?, metrics?, model?, durationMs, sessionTokens?, nextDemoRequest?, nextDemoQuestion?`.
/// Node의 `undefined`는 키를 만들지 않는다(`object`가 `None`을 건너뛴다)
pub fn run_finished_event(input: &RunFinished<'_>) -> JsValue {
    let model = observed_run_model(input.usage);
    object(vec![
        ("type", Some(JsValue::str("run_finished"))),
        ("runId", Some(JsValue::str(input.run_id))),
        ("status", Some(JsValue::str(input.status))),
        ("summary", Some(JsValue::str(input.summary))),
        ("incomplete", input.incomplete.filter(|text| !text.is_empty()).map(JsValue::str)),
        ("unguardedWrites", input.unguarded_writes.then_some(JsValue::Bool(true))),
        ("platformFailure", input.platform_failure.filter(|text| !text.is_empty()).map(JsValue::str)),
        ("usage", input.usage.map(|usage| usage.usage.to_js())),
        ("metrics", input.usage.map(run_metrics)),
        ("model", model.map(JsValue::Str)),
        ("durationMs", Some(JsValue::Num(input.duration_ms))),
        ("sessionTokens", input.session_tokens.cloned()),
        ("nextDemoRequest", input.next_demo_request.map(JsValue::str)),
        ("nextDemoQuestion", input.next_demo_question.map(JsValue::str)),
    ])
}

#[cfg(test)]
#[path = "close_text_tests.rs"]
mod tests;
