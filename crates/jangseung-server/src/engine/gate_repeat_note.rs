//! 같은 게이트 실패가 이어지는지 세어 사람에게 알린다(`apps/studio/lib/server/session-gate-repeat.ts`의 `stepGateRepeat`·`describeChecks`·`gateRepeatNotice`, #1568·#1816).
//! 지문은 `jangseung_guard::gate_repeat::fingerprint`가 만든다(Node도 같은 Rust 값을 쓴다). 여기는 그 지문을 이어 받아 "연속 횟수"를 세는 순수 함수와 보일 글을 거르는 함수뿐이다.
//!
//! **알림만 한다. 막는 쪽도 여는 쪽도 아니다.** 이 모듈은 게이트 판정·돌려보내기·시도 상한을 읽지도 바꾸지도 않는다(결과로 돌려주는 것은 알릴지 말지뿐이다).
//! 틀리는 방향은 "알리지 않는 쪽"이다: 지문을 만들 수 없으면(글이 게이트 실패가 아님) 세지도 끊지도 않고, 문턱이 잘못이면 알리지 않는다.

use jangseung_guard::gate_repeat::fingerprint;
use jangseung_guard::js::{trim, trim_end, truncate_utf16, utf16_len};
use jangseung_io::change_size::{clean_draft_text, strip_escapes};

/// 같은 지문이 이만큼 연속으로 나오면 알린다(Node `GATE_REPEAT_THRESHOLD`). 시도 상한이 3이라 2보다 크면 알림이 상한과 겹치고, 1이면 모든 실패가 알림이 된다
pub const GATE_REPEAT_THRESHOLD: u32 = 2;

/// 검사 이름 하나의 길이 상한(UTF-16 코드 단위)과 보이는 검사 수
const CHECK_CHARS: usize = 60;
const CHECKS_SHOWN: usize = 3;

/// 한 연속의 기억(한 실행당 하나)
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GateRepeatState {
    /// 지문. 같으면 같은 실패다
    pub key: String,
    /// 이 지문이 연속으로 나온 횟수
    pub count: u32,
    /// 실패한 검사(`단계/이름`). 아직 거르지 않은 글이다: 보이기 전에 [`describe_checks`]로 거른다
    pub checks: Vec<String>,
    /// 이 연속에서 이미 알렸다
    pub notified: bool,
}

/// 이번에 처음 문턱에 닿아 낼 알림: 연속 횟수와 거른 검사 이름
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GateRepeatNotify {
    pub count: u32,
    pub checks: String,
}

/// 게이트가 돌려보낸 글 하나를 넣어 기억을 한 걸음 나아가게 한다(`stepGateRepeat`). 새 기억과 알릴 것을 돌려준다.
/// - 지문이 없으면 기억은 그대로다(세지도 끊지도 않는다: 게이트 밖 사유로 돌려보낸 글이 낀 연속을 끊지 않는다)
/// - 지문이 같으면 횟수를 더하고, 문턱에 처음 닿을 때만 알린다. 문턱이 1 미만이면 알리지 않는다
/// - 지문이 다르면 그 지문부터 다시 센다(알림 표시도 새로 시작한다)
pub fn step_gate_repeat(state: Option<GateRepeatState>, feedback: &str, threshold: u32) -> (Option<GateRepeatState>, Option<GateRepeatNotify>) {
    let Some(print) = fingerprint(feedback) else { return (state, None) };
    let same = state.as_ref().is_some_and(|state| state.key == print.key);
    let count = if same { state.as_ref().map_or(0, |state| state.count).saturating_add(1) } else { 1 };
    let armed = threshold >= 1;
    let reached = armed && count >= threshold;
    let already_notified = same && state.as_ref().is_some_and(|state| state.notified);
    let notify = (reached && !already_notified).then(|| GateRepeatNotify { count, checks: describe_checks(&print.checks) });
    let next = GateRepeatState { key: print.key, count, checks: print.checks, notified: already_notified || reached };
    (Some(next), notify)
}

/// 화면·알림에 낼 검사 이름(`describeChecks`). 에이전트가 만든 글이 섞일 수 있어 제어 문자·이스케이프를 거르고 줄이며 셋까지만 적는다
pub fn describe_checks(checks: &[String]) -> String {
    let clean: Vec<String> = checks
        .iter()
        .map(|check| collapse_whitespace(&clean_draft_text(&strip_escapes(check))))
        .filter(|check| !check.is_empty())
        .map(|check| if utf16_len(&check) > CHECK_CHARS { format!("{}…", trim_end(&truncate_utf16(&check, CHECK_CHARS))) } else { check })
        .collect();
    let shown = clean.iter().take(CHECKS_SHOWN).cloned().collect::<Vec<_>>().join(", ");
    if clean.len() > CHECKS_SHOWN {
        format!("{shown} 외 {}개", clean.len() - CHECKS_SHOWN)
    } else {
        shown
    }
}

/// `.replace(/\s+/g, ' ').trim()`
fn collapse_whitespace(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut in_space = false;
    for c in text.chars() {
        if jangseung_guard::js::is_js_whitespace(c) {
            if !in_space {
                out.push(' ');
            }
            in_space = true;
        } else {
            out.push(c);
            in_space = false;
        }
    }
    trim(&out).to_owned()
}

/// 세션 알림 글(`gateRepeatNotice`). 화면 문구라 내부 문서 번호를 쓰지 않는다
pub fn gate_repeat_notice(notify: &GateRepeatNotify) -> String {
    let place = if notify.checks.is_empty() { String::new() } else { format!("({})", notify.checks) };
    format!("같은 게이트 실패가 {}번 연속으로 되풀이되고 있습니다{place}. 에이전트가 고칠 수 없는 환경·설정 문제일 수 있으니 확인해 보세요. 게이트와 돌려보내기는 그대로 계속되고, 시도 상한에 닿으면 멈춥니다", notify.count)
}

#[cfg(test)]
mod tests {
    use super::*;

    const HEAD: &str = "[jangseung 검증 게이트] 변경 사항이 검증을 통과하지 못했습니다.";

    fn failure(check: &str, error: &str) -> String {
        format!("{HEAD} 아래 결과를 보고 고친 뒤 다시 끝내세요.\n\n워크플로 검사 실패:\n- [test] {check} (시도 1회)\n  {error}\n")
    }

    #[test]
    fn 같은_실패가_문턱에_닿으면_한_번만_알리고_다른_실패는_처음부터_센다() {
        let first = failure("app-test", "expected 1 got 2");
        let (state, notify) = step_gate_repeat(None, &first, 2);
        assert!(notify.is_none());
        assert_eq!(state.as_ref().map(|state| state.count), Some(1));
        let (state, notify) = step_gate_repeat(state, &first, 2);
        assert_eq!(notify, Some(GateRepeatNotify { count: 2, checks: "test/app-test".to_owned() }));
        assert!(state.as_ref().is_some_and(|state| state.notified));
        let (state, notify) = step_gate_repeat(state, &first, 2);
        assert!(notify.is_none(), "같은 연속에서 다시 알렸다");
        assert_eq!(state.as_ref().map(|state| state.count), Some(3));
        // 다른 지문: 처음부터 다시 센다(알림 표시도 새로)
        let (state, notify) = step_gate_repeat(state, &failure("app-test", "다른 오류"), 2);
        assert!(notify.is_none());
        assert_eq!(state.as_ref().map(|state| (state.count, state.notified)), Some((1, false)));
    }

    #[test]
    fn 지문이_없는_글은_세지도_끊지도_않고_문턱이_영이면_알리지_않는다() {
        let (state, _) = step_gate_repeat(None, &failure("app-test", "오류"), 2);
        let (kept, notify) = step_gate_repeat(state.clone(), "게이트 밖 사유로 돌려보낸 글", 2);
        assert_eq!((kept, notify), (state, None));
        let (state, notify) = step_gate_repeat(None, &failure("app-test", "오류"), 0);
        let (_, again) = step_gate_repeat(state, &failure("app-test", "오류"), 0);
        assert_eq!((notify, again), (None, None));
    }

    #[test]
    fn 검사_이름은_거르고_줄이고_셋까지만_적는다() {
        let long = "가".repeat(70);
        let checks = vec!["a\u{1b}[31mb\u{1b}[0m  c\td".to_owned(), "  ".to_owned(), long.clone(), "x".to_owned(), "y".to_owned(), "z".to_owned()];
        assert_eq!(describe_checks(&checks), format!("ab cd, {}…, x 외 2개", "가".repeat(60)));
        assert_eq!(describe_checks(&[]), "");
    }

    #[test]
    fn 알림_글은_검사_이름이_없으면_괄호를_뺀다() {
        let with = gate_repeat_notice(&GateRepeatNotify { count: 3, checks: "test/a".to_owned() });
        assert!(with.starts_with("같은 게이트 실패가 3번 연속으로 되풀이되고 있습니다(test/a). 에이전트가"));
        let without = gate_repeat_notice(&GateRepeatNotify { count: 2, checks: String::new() });
        assert!(without.starts_with("같은 게이트 실패가 2번 연속으로 되풀이되고 있습니다. 에이전트가"));
        assert!(without.ends_with("시도 상한에 닿으면 멈춥니다"));
    }
}
