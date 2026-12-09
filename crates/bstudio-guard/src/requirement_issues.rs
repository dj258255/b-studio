//! 요구사항 이슈 상태 동기화의 문안과 판정(이슈를 만들어 발행하던 쪽은 #1560에서 지웠다)(옛 TS: `packages/agent/src/requirement-issues.ts`, ADR-191 3단계 3c).
//!
//! 순수 함수만 있다(파일·네트워크 없음). 입력은 TS가 `JSON.stringify`로 넘긴 값(`JsValue`)이고 JS가 읽던 규칙대로 읽는다:
//! 없는 필드는 템플릿 문자열에서 `undefined`로, `a ?? b`·`a && b`는 `nullish`·`truthy`로 옮겼다.
//! 정규식의 `\s`·`.`·`\S`는 JS의 글자 집합(`js::WS_CLASS`, 줄 끝 글자 네 개)으로 풀어 썼고 `\d`는 ASCII다.
//!
//! 의도한 차이: (1) 짝 없는 서로게이트는 Node 경계에서 U+FFFD가 된다(js_json 참고). (2) 입력이 타입 선언과 다른 모양이면
//! (예: 배열이 아님) JS는 TypeError, 여기는 이유가 담긴 오류로 던진다.

use regex::{Regex, RegexBuilder};
use std::sync::LazyLock;

use crate::js_json::{nullish, JsValue};

pub const REQUIREMENT_LABEL: &str = "b-studio:req";

const S: &str = r"[\t\n\x0B\x0C\r \x{A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}]";
const NS: &str = r"[^\t\n\x0B\x0C\r \x{A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}]";

fn compile(pattern: &str) -> Regex {
    RegexBuilder::new(pattern)
        .size_limit(1 << 30)
        .build()
        .expect("정규식")
}

static MENTION: LazyLock<Regex> = LazyLock::new(|| compile(r"\[(R[1-9][0-9]*)\]"));
static STATUS_ANY: LazyLock<Regex> =
    LazyLock::new(|| compile(&format!(r"<!--{S}*b-studio:req-status{S}+id={NS}+{S}*-->")));
static ALLOWED_ENDPOINTS: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    [
        r"^/repos/[^/]+/[^/]+/issues$",
        r"^/repos/[^/]+/[^/]+/issues/[0-9]+$",
        r"^/repos/[^/]+/[^/]+/issues/[0-9]+/comments$",
        r"^/repos/[^/]+/[^/]+/issues/comments/[0-9]+$",
        r"^/repos/[^/]+/[^/]+/issues/[0-9]+/sub_issues$",
        r"^/repos/[^/]+/[^/]+/labels$",
    ]
    .iter()
    .map(|p| compile(p))
    .collect()
});

// ---------------------------------------------------------------------------
// JS 읽기 도우미
// ---------------------------------------------------------------------------

/// 템플릿 문자열 `${value}`: 없으면 `undefined`
fn tpl(v: Option<&JsValue>) -> String {
    v.map_or_else(|| "undefined".to_owned(), JsValue::to_js_string)
}

fn truthy(v: Option<&JsValue>) -> bool {
    v.is_some_and(JsValue::truthy)
}

fn is_str(v: Option<&JsValue>, expected: &str) -> bool {
    matches!(v, Some(JsValue::Str(s)) if s == expected)
}

fn array<'a>(v: Option<&'a JsValue>, what: &str) -> Result<&'a [JsValue], String> {
    match v {
        Some(JsValue::Arr(items)) => Ok(items),
        _ => Err(format!("{what}은(는) 배열이어야 합니다")),
    }
}

fn object_of<'a>(v: Option<&'a JsValue>, what: &str) -> Result<&'a JsValue, String> {
    match v {
        Some(o @ JsValue::Obj(_)) => Ok(o),
        _ => Err(format!("{what}은(는) 객체여야 합니다")),
    }
}

// ---------------------------------------------------------------------------
// 해시·관리형 영역
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 제목·라벨
// ---------------------------------------------------------------------------

pub fn requirement_label_set(requirement: &JsValue, status: &str) -> Vec<String> {
    vec![
        REQUIREMENT_LABEL.to_owned(),
        format!("kind:{}", tpl(requirement.prop("kind"))),
        format!("priority:{}", tpl(requirement.prop("priority"))),
        format!("status:{status}"),
    ]
}

// ---------------------------------------------------------------------------
// 하위 이슈 본문 · 추적 이슈 본문
// ---------------------------------------------------------------------------

pub fn build_tracking_issue_body(
    project_name: &str,
    rows: &JsValue,
    updated_at: Option<&str>,
) -> Result<String, String> {
    let rows = array(Some(rows), "rows")?;
    let mut table_rows: Vec<String> = Vec::new();
    let mut checklist: Vec<String> = Vec::new();
    for row in rows {
        let requirement = object_of(row.prop("requirement"), "requirement")?;
        if !truthy(row.prop("checklistOnly")) {
            let issue = row
                .prop("issue")
                .map_or_else(|| "-".to_owned(), |n| format!("#{}", n.to_js_string()));
            table_rows.push(format!(
                "| {} | {} | {} | {} | {} | {} |",
                tpl(requirement.prop("id")),
                tpl(requirement.prop("title")),
                tpl(requirement.prop("kind")),
                tpl(requirement.prop("priority")),
                tpl(row.prop("status")),
                issue
            ));
        } else {
            checklist.push(format!(
                "- [{}] {}. {}",
                if is_str(row.prop("status"), "검증됨") {
                    "x"
                } else {
                    " "
                },
                tpl(requirement.prop("id")),
                tpl(requirement.prop("title"))
            ));
        }
    }
    let updated_note = match updated_at {
        Some(at) if !at.is_empty() => format!(" 마지막 갱신: {at}."),
        _ => String::new(),
    };
    let mut lines: Vec<String> = vec![
        format!("`{project_name}`의 `docs/requirements.md`에서 자동으로 만든 요구사항 추적 이슈입니다. **파일이 원본입니다** — 이슈를 발행하거나 PR을 만들 때 상태를 다시 씁니다.{updated_note}"),
        String::new(),
        "| id | 제목 | 종류 | 우선순위 | 상태 | 하위 이슈 |".to_owned(),
        "| --- | --- | --- | --- | --- | --- |".to_owned(),
    ];
    lines.extend(table_rows);
    if !checklist.is_empty() {
        lines.push(String::new());
        lines.push("### 체크리스트 전용(could·docs — 하위 이슈를 만들지 않습니다)".to_owned());
        lines.extend(checklist);
    }
    Ok(lines.join("\n"))
}

// ---------------------------------------------------------------------------
// 발행 계획
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 상태 댓글
// ---------------------------------------------------------------------------

pub fn build_status_comment(
    requirement_id: &str,
    status: &str,
    rows: &JsValue,
) -> Result<String, String> {
    let rows = array(Some(rows), "rows")?;
    let or_dash = |v: Option<&JsValue>| if nullish(v) { "-".to_owned() } else { tpl(v) };
    let body: Vec<String> = if rows.is_empty() {
        vec!["| (근거 없음) | - | - | - | - |".to_owned()]
    } else {
        rows.iter()
            .map(|row| {
                format!(
                    "| {} | {} | {} | {} | {} |",
                    tpl(row.prop("scenario")),
                    or_dash(row.prop("test")),
                    tpl(row.prop("result")),
                    or_dash(row.prop("commit")),
                    or_dash(row.prop("gate"))
                )
            })
            .collect()
    };
    let mut lines = vec![
        format!("<!-- b-studio:req-status id={requirement_id} -->"),
        format!("**상태: {status}**"),
        String::new(),
        "| 시나리오 | 테스트 | 결과 | 커밋 | 게이트 |".to_owned(),
        "| --- | --- | --- | --- | --- |".to_owned(),
    ];
    lines.extend(body);
    lines.push(String::new());
    lines.push("이 댓글은 jangseung이 자동으로 갱신합니다(새 댓글을 남기지 않고 이 댓글만 고칩니다). 직접 고치지 마세요.".to_owned());
    lines.push("<!-- /b-studio:req-status -->".to_owned());
    Ok(lines.join("\n"))
}

/// 요구사항 id를 주면(빈 문자열이 아니면) 그 요구사항 것인지까지
pub fn is_status_comment(body: &str, requirement_id: Option<&str>) -> bool {
    match requirement_id {
        Some(id) if !id.is_empty() => compile(&format!(
            r"<!--{S}*b-studio:req-status{S}+id={}{S}*-->",
            regex::escape(id)
        ))
        .is_match(body),
        _ => STATUS_ANY.is_match(body),
    }
}

/// 처음 맞는 댓글의 자리(없으면 -1)
pub fn find_pinned_status_comment(bodies: &[String], requirement_id: &str) -> i32 {
    bodies
        .iter()
        .position(|b| is_status_comment(b, Some(requirement_id)))
        .map_or(-1, |i| i as i32)
}

// ---------------------------------------------------------------------------
// PR 본문
// ---------------------------------------------------------------------------

pub fn implements_trailer(reference: &JsValue) -> String {
    match reference.prop("rev") {
        Some(rev) => format!(
            "Implements: {}@rev{}",
            tpl(reference.prop("id")),
            rev.to_js_string()
        ),
        None => format!("Implements: {}", tpl(reference.prop("id"))),
    }
}

pub fn extract_requirement_mentions(texts: &[String]) -> Vec<String> {
    let mut found: Vec<String> = Vec::new();
    for text in texts {
        for m in MENTION.captures_iter(text) {
            let id = m[1].to_owned();
            if !found.contains(&id) {
                found.push(id);
            }
        }
    }
    found
}

pub fn build_requirements_addendum(refs: &JsValue, include_closes: bool) -> Result<String, String> {
    let refs = array(Some(refs), "refs")?;
    if refs.is_empty() {
        return Ok(String::new());
    }
    let closes: Vec<String> = if include_closes {
        refs.iter()
            .filter(|r| r.prop("issue").is_some() && is_str(r.prop("status"), "검증됨"))
            .map(|r| format!("Closes #{}", tpl(r.prop("issue"))))
            .collect()
    } else {
        Vec::new()
    };
    let note = if closes.is_empty() {
        ""
    } else {
        "\n\n(`Closes #n`은 이 PR이 기본 브랜치로 열릴 때만 이슈를 자동으로 닫습니다.)"
    };
    let mut lines = closes;
    lines.extend(refs.iter().map(implements_trailer));
    Ok(format!("\n\n{}{note}", lines.join("\n")))
}

pub fn build_review_requirements_context(entries: &JsValue) -> Result<String, String> {
    let entries = array(Some(entries), "entries")?;
    if entries.is_empty() {
        return Ok(String::new());
    }
    let mut lines: Vec<String> = Vec::new();
    for entry in entries {
        let scenarios = match entry.prop("scenarios") {
            Some(s) if !matches!(s, JsValue::Null) => array(Some(s), "scenarios")?
                .iter()
                .map(|s| {
                    format!(
                        "Given {} When {} Then {}",
                        tpl(s.prop("given")),
                        tpl(s.prop("when")),
                        tpl(s.prop("then"))
                    )
                })
                .collect::<Vec<_>>()
                .join(" / "),
            _ => String::new(),
        };
        let tail = if scenarios.is_empty() {
            String::new()
        } else {
            format!(" — {scenarios}")
        };
        lines.push(format!(
            "- {}. {}{tail}",
            tpl(entry.prop("id")),
            tpl(entry.prop("title"))
        ));
    }
    Ok(format!("[이 PR이 구현하는 요구사항]\n{}", lines.join("\n")))
}

// ---------------------------------------------------------------------------
// 이슈 폼
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// API 경로 화이트리스트
// ---------------------------------------------------------------------------

pub fn is_allowed_requirement_endpoint(pathname: &str) -> bool {
    ALLOWED_ENDPOINTS.iter().any(|p| p.is_match(pathname))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 허용_경로() {
        assert!(is_allowed_requirement_endpoint(
            "/repos/a/b/issues/42/comments"
        ));
        assert!(!is_allowed_requirement_endpoint(
            "/repos/a/b/issues/42/comments/extra"
        ));
        assert!(!is_allowed_requirement_endpoint("/repos/a/b/issues\n"));
    }
}
