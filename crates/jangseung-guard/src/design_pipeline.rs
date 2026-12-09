//! 설계 파이프라인(ADR-100)의 순수 판정(ADR-191 3단계 3o). 옛 `packages/agent/src/design-pipeline.ts`: 설계 문서 번호·경로,
//! "작업 묶음" 표 읽기, 요청 프롬프트·빈 틀, 설계 승인 확인(`check_design_approval`), 검토 독립성, 완료·성공 판정.
//! zod 스키마·타입·상수(경로 폴더, 안내 글자)는 TS에 남는다.
//!
//! 정규식은 모두 손으로 옮겼다(JS 되돌아감 우선순위를 따라): `^docs\/design\/(\d{2,})-.+\.md$`는 `docs::numbered_path`를 쓴다,
//! 표 머리 `\|\s*묶음\s*\|…[^|]*\|…`(어디서든 맞으면 된다, 글자 사이 `\s*`는 되돌아갈 일이 없다), `^(B\d+)\s*(.*)$`, `(\d+)\s*[-~]\s*(\d+)`.
//! `\s`는 JS 공백(`js::is_js_whitespace`), `\d`는 ASCII 숫자, `.`은 줄 끝 글자 넷(`\n \r U+2028 U+2029`)을 빼고 읽는다.
//!
//! 막는 검사: `check_design_approval`은 구현 시작을 막는다. 같음 비교만 쓴다(접두·대소문자 무시·포함으로 넓히지 않는다):
//! 상태는 정확히 `approved`일 때만 승인, 요구사항 id는 글자가 정확히 같을 때만 겹친다. 모르는 입력(글자가 아닌 상태)은 승인이 아니다.
//!
//! 의도한 차이: 짝 없는 서로게이트는 napi 경계에서 U+FFFD가 된다. 그 밖에 옛 구현과 다른 입력은 없다(모양이 어긋난 설계 기록은
//! 옛 구현도 `.some`에서 던졌고 새 구현도 던진다. 승인된 기록은 요구사항 목록을 읽지 않는 점까지 같다).

use crate::docs::{pad, slugify_title};
use crate::js_json::{self, JsValue};
use std::collections::HashSet;

pub const DESIGN_PIPELINE_DIR: &str = "docs/design";

/// `docs/design/NN-제목.md`
pub fn design_pipeline_doc_path(number: f64, title: &str) -> String {
    format!("{DESIGN_PIPELINE_DIR}/{}-{}.md", pad(number), slugify_title(title))
}

/// `docPath.replace(/\.md$/, '.meta.json')`: 끝이 `.md`일 때만 그 끝을 바꾼다
pub fn design_pipeline_sidecar_path(doc_path: &str) -> String {
    match doc_path.strip_suffix(".md") {
        Some(stem) => format!("{stem}.meta.json"),
        None => doc_path.to_owned(),
    }
}

// ---------------------------------------------------------------------------
// 작업 묶음 표
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 요청 프롬프트 · 템플릿
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 승인 게이트(서버 강제)
// ---------------------------------------------------------------------------

/// 요청 글에 언급된 요구사항 id가, 아직 승인되지 않은 설계 문서가 다루는 범위에 걸리는 기록의 순번들(오름차순).
/// 막는 검사다: 같음 비교(글자가 정확히 같을 때만)이고, 상태는 정확히 `approved`일 때만 승인이다.
/// `docs_json`은 `[{status, requirementIds}]`. 요청 id가 비면 기록은 읽지 않고 `[]`(옛 구현이 그 앞에서 돌려줬다).
/// 승인되지 않은 기록의 `requirementIds`가 배열이 아니면 던진다(옛 구현의 `.some`도 던졌다). 배열 안의 글자가 아닌 값은 어느 id와도 같지 않다.
pub fn check_design_approval(requirement_ids_in_request: &[String], docs_json: &str) -> Result<Vec<usize>, String> {
    if requirement_ids_in_request.is_empty() {
        return Ok(Vec::new());
    }
    let mentioned: HashSet<&str> = requirement_ids_in_request.iter().map(String::as_str).collect();
    let JsValue::Arr(docs) = js_json::parse_native(docs_json)? else {
        return Err("설계 문서 목록은 배열이어야 합니다".to_owned());
    };
    let mut blocking = Vec::new();
    for (index, doc) in docs.iter().enumerate() {
        let JsValue::Obj(object) = doc else {
            return Err("설계 문서 기록은 객체여야 합니다".to_owned());
        };
        if matches!(object.get("status"), Some(JsValue::Str(status)) if status == "approved") {
            continue;
        }
        let Some(JsValue::Arr(ids)) = object.get("requirementIds") else {
            return Err("설계 문서의 requirementIds는 배열이어야 합니다".to_owned());
        };
        if ids.iter().any(|id| matches!(id, JsValue::Str(s) if mentioned.contains(s.as_str()))) {
            blocking.push(index);
        }
    }
    Ok(blocking)
}

// ---------------------------------------------------------------------------
// 리뷰어 독립성 · 단계 판정
// ---------------------------------------------------------------------------

/// 구현·검토가 같은 계열이면 `same-family`, 둘 중 하나라도 `unknown`이면 `unknown`, 다르면 `independent`
pub fn review_independence(implementer: &str, reviewer: &str) -> &'static str {
    if implementer == "unknown" || reviewer == "unknown" {
        "unknown"
    } else if implementer == reviewer {
        "same-family"
    } else {
        "independent"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn strs(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn approval() {
        let ids = strs(&["R-1"]);
        let docs = r#"[{"status":"draft","requirementIds":["R-10","r-1"," R-1","R-1 "]},{"status":"Approved","requirementIds":["R-1"]},{"status":"approved","requirementIds":["R-1"]},{"status":"approved","requirementIds":5}]"#;
        assert_eq!(check_design_approval(&ids, docs).unwrap(), vec![1]);
        assert!(check_design_approval(&[], "not json").unwrap().is_empty());
        assert!(check_design_approval(&ids, r#"[{"status":"draft","requirementIds":5}]"#).is_err());
        // 기록이 객체가 아니면 던진다(옛 구현은 `.some`에서 던졌다). 껍데기가 늘 객체로 만들어 넘기므로 이 가지는 Rust 시험으로만 닿는다
        assert!(check_design_approval(&ids, "[5]").is_err());
        assert!(check_design_approval(&ids, "[null]").is_err());
        assert!(check_design_approval(&ids, r#"{"status":"draft"}"#).is_err());
    }

    #[test]
    fn review_independence_families() {
        assert_eq!(review_independence("unknown", "claude"), "unknown");
        assert_eq!(review_independence("claude", "claude"), "same-family");
        assert_eq!(review_independence("claude", "openai"), "independent");
    }
}
