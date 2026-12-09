//! 모델 답에서 JSON 글자를 꺼내는 판정(옛 TS: `task-plan.ts`의 `parsePlannerReply`, ADR-191 3단계 3ad). 요구사항 추출·추천 답을 읽던 쪽은 #1560에서 지웠다.
//!
//! 남은 것: 답에서 JSON 글자 꺼내기(코드 펜스·첫 `{`~마지막 `}`).
//! 남긴 것: zod 스키마 검증, 모델 호출, `jsonrepair`(깨진 JSON 고치기는 JS 라이브러리다. Rust는 `jsonrepair`에 건넬 글자를 꺼내 줄 뿐이고, 꺼낸 글자를 `JSON.parse`·`jsonrepair`로 읽는 것은 TS다. 꺼낸 대상과 검증하는 대상이 같다).
//!
//! 글자는 부르는 쪽이 `encodeLoneSurrogates`한 것을 받고 결과 글자도 같은 인코딩이다(짝 없는 서로게이트가 napi 경계에서 U+FFFD로 합쳐지지 않게).

use crate::js;

// ---------------------------------------------------------------------------
// 답에서 JSON 글자 꺼내기(parsePlannerReply의 읽기 앞 단계)
// ---------------------------------------------------------------------------

const FENCE: &str = "```";

/// 짝 없는 서로게이트를 인코딩한 글자라 `{`·`` ` ``·공백은 인코딩 안에서 나오지 않는다(인코딩은 U+E000..U+E01F만 쓴다)
fn last_fence_start(text: &str) -> Option<usize> {
    (0..text.len()).rev().filter(|i| text.is_char_boundary(*i)).find(|i| text[*i..].starts_with(FENCE))
}

/// `/```(?:json)?\s*([\s\S]*)```/.exec(text)?.[1]`. 정규식의 되돌아가기 순서를 그대로 따른다:
/// 가장 왼쪽 펜스 시작 `p`(그 뒤에 `p+3` 이상에서 시작하는 펜스가 있어야 한다) → `json`을 먹은 쪽 먼저 → 공백을 많이 먹은 쪽 먼저 →
/// 끝은 항상 마지막 펜스의 시작(`[\s\S]*`가 욕심쟁이)
fn fenced_group(text: &str) -> Option<&str> {
    let last = last_fence_start(text)?;
    let p = (0..text.len()).filter(|i| text.is_char_boundary(*i)).find(|i| text[*i..].starts_with(FENCE) && last >= i + 3)?;
    let after = p + FENCE.len();
    let mut starts: Vec<usize> = Vec::new();
    let bases: Vec<usize> = if text[after..].starts_with("json") { vec![after + 4, after] } else { vec![after] };
    for base in bases {
        let mut ends = vec![base];
        for (offset, c) in text[base..].char_indices() {
            if !js::is_js_whitespace(c) {
                break;
            }
            ends.push(base + offset + c.len_utf8());
        }
        starts.extend(ends.into_iter().rev());
    }
    let start = starts.into_iter().find(|s| last >= *s)?;
    Some(&text[start..last])
}

/// `parsePlannerReply`가 `JSON.parse`에 건넬 글자와, 그것이 실패했을 때 `jsonrepair`에 건넬 글자. `{`가 없으면 `None`
pub fn extract_reply_json(text: &str) -> Option<(String, String)> {
    let source = match fenced_group(text) {
        Some(group) if group.contains('{') => group,
        _ => text,
    };
    let start = source.find('{')?;
    let end = source.rfind('}');
    Some(match end {
        Some(end) if end > start => (source[start..=end].to_owned(), source[start..].to_owned()),
        _ => (source[start..].to_owned(), source[start..].to_owned()),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    

    #[test]
    fn 펜스와_중괄호로_답에서_json을_꺼낸다() {
        assert_eq!(extract_reply_json("계획입니다.\n```json\n{\"tasks\":[]}\n```"), Some(("{\"tasks\":[]}".to_owned(), "{\"tasks\":[]}\n".to_owned())));
        assert_eq!(extract_reply_json("앞 {\"a\":1} 뒤"), Some(("{\"a\":1}".to_owned(), "{\"a\":1} 뒤".to_owned())));
        assert_eq!(extract_reply_json("나눌 수 없습니다"), None);
        // 중괄호가 없는 펜스 안은 쓰지 않고 전체 글에서 찾는다
        assert_eq!(extract_reply_json("{\"a\":1}\n```\nx\n```").map(|p| p.0), Some("{\"a\":1}".to_owned()));
        // 닫는 `}`가 없으면 끝까지
        assert_eq!(extract_reply_json("{\"a\":[1,2").map(|p| p.0), Some("{\"a\":[1,2".to_owned()));
        // 펜스가 하나뿐이면 펜스로 보지 않는다
        assert_eq!(extract_reply_json("```json\n{\"a\":1}").map(|p| p.0), Some("{\"a\":1}".to_owned()));
        // 마지막 펜스까지 잡는다
        assert_eq!(extract_reply_json("```json\n{\"a\":\"```\",\"b\":1}\n```").map(|p| p.0), Some("{\"a\":\"```\",\"b\":1}".to_owned()));
    }

}
