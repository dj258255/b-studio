//! 글·이벤트의 세부 규칙. 진짜 TS와의 글자 견주기는 `tests/engine_close_text.rs`(벡터)가 한다
use super::*;
use jangseung_guard::js_json;

fn files(count: usize) -> Vec<String> {
    (0..count).map(|index| format!("f{index}")).collect()
}

#[test]
fn 사람_한도_설정이_틀리면_글을_짓지_않고_오류다() {
    let run = StoppedRun { stop_reason: Some("budget"), limit_kind: Some("user"), by: Some("kim"), ..StoppedRun::default() };
    let env = Env::from_pairs([("JANGSEUNG_USER_TOKEN_LIMIT", "abc")]);
    assert!(stopped_summary(&run, &env, None, Some(&[]), "", &[]).is_err());
    // 한도 종류가 사람 한도가 아니면 사람 한도 설정은 읽지 않는다
    let session = StoppedRun { stop_reason: Some("budget"), limit_kind: Some("session"), by: Some("kim"), ..StoppedRun::default() };
    assert!(stopped_summary(&session, &env, Some(1000.0), Some(&[]), "", &[]).is_ok());
}

#[test]
fn 토큰_수를_글로_쓰지_못하면_오류다() {
    let run = StoppedRun { stop_reason: Some("budget"), limit_kind: Some("session"), ..StoppedRun::default() };
    assert!(stopped_summary(&run, &Env::default(), Some(-5.0), Some(&[]), "", &[]).is_err());
}

#[test]
fn 되돌리지_못했다는_사실을_되돌렸다고_쓰지_않는다() {
    let env = Env::default();
    let input = ClosedInput { outcome_known: true, reverted: None, kept_docs: &[], revert_error: "잠김", run: StoppedRun::default(), env: &env, session_limit: None };
    // 사유가 결과를 말했어도 되돌리지 못한 갈래는 덧붙인다
    assert_eq!(closed_summary(CloseText::Reverted, "사유", &input).unwrap(), "사유\n\n변경을 되돌리지 못했습니다: 잠김.");
}

#[test]
fn 사유가_빈_글이면_앞의_빈_줄이_잘린다() {
    let env = Env::default();
    let f = files(1);
    let input = ClosedInput { outcome_known: false, reverted: Some(&f), kept_docs: &[], revert_error: "", run: StoppedRun::default(), env: &env, session_limit: None };
    assert_eq!(closed_summary(CloseText::Reverted, "", &input).unwrap(), "바뀐 파일 1개를 되돌렸습니다(대화 탭에서 되살릴 수 있습니다).");
}

#[test]
fn 알림_글은_스무_개까지만_보이고_넘으면_외를_붙인다() {
    let note = reverted_terminal_note("요청", &files(21)).unwrap();
    assert!(note.contains("되돌린 파일 21개: f0, f1"), "{note}");
    assert!(note.contains("f19 외."), "{note}");
    assert!(!note.contains("f20"), "{note}");
}

#[test]
fn run_finished는_빈_사유와_빈_상한_표시를_키로_만들지_않는다() {
    let event = run_finished_event(&RunFinished {
        run_id: "r",
        status: "failed",
        summary: "s",
        incomplete: Some(""),
        unguarded_writes: false,
        platform_failure: Some(""),
        usage: None,
        duration_ms: 1.0,
        session_tokens: None,
        next_demo_request: None,
        next_demo_question: None,
    });
    assert_eq!(js_json::stringify(&event), r#"{"type":"run_finished","runId":"r","status":"failed","summary":"s","durationMs":1}"#);
}

#[test]
fn 모델이_둘_이상이면_모델을_비운다() {
    let mut usage = RunUsage { model_calls: 2, ..RunUsage::default() };
    usage.usage_by_model.insert("a".into(), Default::default());
    assert_eq!(observed_run_model(Some(&usage)).as_deref(), Some("a"));
    usage.usage_by_model.insert("b".into(), Default::default());
    assert_eq!(observed_run_model(Some(&usage)), None);
    assert_eq!(observed_run_model(None), None);
}

#[test]
fn 호출이_없는_사용량은_없는_것으로_본다() {
    assert!(run_usage_of(&RunUsage::default()).is_none());
    assert!(run_usage_of(&RunUsage { model_calls: 1, ..RunUsage::default() }).is_some());
}

#[test]
fn 걸린_시간은_반올림한_정수다() {
    let started = std::time::Instant::now();
    let value = elapsed_ms(started);
    assert!(value >= 0.0 && value.fract() == 0.0, "{value}");
}
