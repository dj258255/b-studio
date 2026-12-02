//! 모델 승격 뒤 다시 보낼 말(ADR-191 3단계 3i). 옮기기 전 TS는 `packages/agent/src/escalation.ts`다. 승격 판정(서명 집합·횟수 경계)은 채팅 경로와 함께 지웠다.
//!

/// 승격을 알린 뒤 모델에게 다시 보낼 말. 마지막 실패 안내가 비어 있지 않으면 함께 보낸다
pub fn escalation_prompt(summary: &str, last_feedback: Option<&str>) -> String {
    match last_feedback {
        Some(feedback) if !feedback.is_empty() => format!("{summary}\n\n직전 검증 결과를 다시 보냅니다.\n\n{feedback}"),
        _ => summary.to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 마지막_실패_안내는_있을_때만_붙는다() {
        assert_eq!(escalation_prompt("요약", None), "요약");
        assert_eq!(escalation_prompt("요약", Some("")), "요약");
        assert_eq!(escalation_prompt("요약", Some("실패")), "요약\n\n직전 검증 결과를 다시 보냅니다.\n\n실패");
    }
}
