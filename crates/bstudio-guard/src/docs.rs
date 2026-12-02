//! "문서" 탭(ADR-094)의 순수 판정(ADR-191 3단계 3k). 옛 `packages/agent/src/docs.ts`: 제목의 파일 이름 조각(slug), 다음 설계 문서·ADR 번호,
//! 문서 경로, 새 문서·기록 항목 템플릿, 기록 덧붙이기, 로드맵 진행 현황과 `docs/README.md` 색인 다시 만들기, 문서 요약 뽑기.
//!
//! 정규식은 모두 손으로 옮겼다(JS 되돌아감 우선순위를 따라): `^docs\/(\d{2,})-.+\.md$`, `^docs\/adr\/ADR-(\d{3,})-.+\.md$`, `^#\s+(.+?)\s*$`.
//! `\s`는 JS 공백(`js::is_js_whitespace`), `.`은 줄 끝 글자 넷(`\n \r U+2028 U+2029`)을 빼고 읽는다.
//!
//! 경로 안전: slug·경로는 옛 구현과 글자까지 같다(넓히지도 좁히지도 않는다). slug는 `\ / : * ? " < > |`를 지우고 공백을 `-`로 바꾸며,
//! 경로는 늘 `docs/NN-` 또는 `docs/adr/ADR-NNN-`로 시작하므로 slug가 `..`여도 폴더 밖을 가리키지 못한다.
//!
//! 의도한 차이:
//! - 색인 표의 정렬(`localeCompare`)은 `js_locale`의 근사다. ASCII는 ICU와 같고 그 밖의 글자는 코드 포인트 순서다
//!   (ICU는 Han이 Hangul 뒤, 악센트 글자는 밑글자와 같은 1차 가중치, 정규화가 다른 같은 글자를 같게 본다). 표 줄의 순서에만 영향이 있고 경로·내용은 같다.
//! - 짝 없는 서로게이트는 napi 경계에서 U+FFFD가 된다.
//! - 색인 요약 목록(JSON)의 모양이 어긋나면(문자열이 아닌 path·title·paragraph) 던진다. 옛 구현은 `undefined`를 글자로 찍었다.

use crate::js;

/// 번호를 두 자리 이상으로 0으로 채운다(`n < 10 ? "0"+n : n`). 소수·음수·NaN도 JS 글자 그대로
pub(crate) fn pad(n: f64) -> String {
    if n < 10.0 {
        format!("0{}", js::number_to_string(n))
    } else {
        js::number_to_string(n)
    }
}

/// 제목을 파일 이름 조각으로: trim → `\ / : * ? " < > |` 지움 → 공백 묶음을 `-` → `-` 묶음을 `-` 하나 → 앞뒤 `-` 제거 → 비면 `제목-없음`
pub fn slugify_title(title: &str) -> String {
    let trimmed = js::trim(title);
    let mut dashed = String::new();
    let mut in_ws = false;
    for c in trimmed.chars() {
        if matches!(c, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
            continue; // 지운 자리는 앞뒤 글자를 이어 붙인다(공백 묶음 판정도 이어진다: `a / b`는 `a  b`)
        }
        if js::is_js_whitespace(c) {
            if !in_ws {
                dashed.push('-');
                in_ws = true;
            }
        } else {
            dashed.push(c);
            in_ws = false;
        }
    }
    let mut collapsed = String::new();
    let mut prev_dash = false;
    for c in dashed.chars() {
        if c == '-' {
            if !prev_dash {
                collapsed.push('-');
            }
            prev_dash = true;
        } else {
            collapsed.push(c);
            prev_dash = false;
        }
    }
    let slug = collapsed.trim_matches('-');
    if slug.is_empty() {
        "제목-없음".to_owned()
    } else {
        slug.to_owned()
    }
}

/// `/^#\s+(.+?)\s*$/.exec(line)?.[1]`. `line`에는 `\n`이 없다(`\r`·U+2028·U+2029는 있을 수 있다)
fn heading_title(line: &str) -> Option<String> {
    let rest = line.strip_prefix('#')?;
    let chars: Vec<char> = rest.chars().collect();
    let lead = chars.iter().take_while(|c| js::is_js_whitespace(**c)).count();
    if lead == 0 {
        return None;
    }
    if lead == chars.len() {
        // 공백뿐: `\s+`가 한 글자씩 물러나며, `.+?`가 줄 끝 글자가 아닌 글자 하나를 먹는 가장 큰 k(1 이상)를 찾는다
        let k = (1..lead).rev().find(|&k| !js::is_js_line_terminator(chars[k]))?;
        return Some(chars[k].to_string());
    }
    // `\s+`가 공백을 모두 먹고, `.+?`가 끝 공백을 뺀 나머지를 먹는다. 그 안에 줄 끝 글자가 있으면 어떤 물러남도 맞지 않는다
    let tail = &chars[lead..];
    let end = tail.iter().rposition(|c| !js::is_js_whitespace(*c)).map(|i| i + 1)?;
    let title = &tail[..end];
    if title.iter().any(|c| js::is_js_line_terminator(*c)) {
        return None;
    }
    Some(title.iter().collect())
}

/// `/^#{1,6}\s/`
fn starts_with_heading(line: &str) -> bool {
    let hashes = line.bytes().take_while(|b| *b == b'#').count();
    (1..=6).contains(&hashes) && line[hashes..].chars().next().is_some_and(js::is_js_whitespace)
}

/// `/^(<!--|\||-\s|\d+[.)]\s)/`
fn starts_block(line: &str) -> bool {
    if line.starts_with("<!--") || line.starts_with('|') {
        return true;
    }
    if let Some(rest) = line.strip_prefix('-') {
        return rest.chars().next().is_some_and(js::is_js_whitespace);
    }
    let digits = line.bytes().take_while(u8::is_ascii_digit).count();
    if digits == 0 {
        return false;
    }
    let mut after = line[digits..].chars();
    matches!(after.next(), Some('.') | Some(')')) && after.next().is_some_and(js::is_js_whitespace)
}

/// `markdown.split(/\r?\n/)`
pub(crate) fn split_lines(markdown: &str) -> Vec<&str> {
    let parts: Vec<&str> = markdown.split('\n').collect();
    let last = parts.len() - 1;
    parts.iter().enumerate().map(|(i, p)| if i < last { p.strip_suffix('\r').unwrap_or(p) } else { p }).collect()
}

/// 첫 H1과 그 뒤 첫 문단. H1이 없으면 둘 다 빈 글자
pub fn extract_doc_summary(markdown: &str) -> (String, String) {
    let lines = split_lines(markdown);
    let Some((title_index, title)) = lines.iter().enumerate().find_map(|(i, line)| heading_title(line).map(|t| (i, t))) else {
        return (String::new(), String::new());
    };
    let mut paragraph: Vec<&str> = Vec::new();
    for raw in &lines[title_index + 1..] {
        let line = js::trim(raw);
        if line.is_empty() {
            if !paragraph.is_empty() {
                break;
            }
            continue;
        }
        if starts_with_heading(line) || starts_block(line) {
            break;
        }
        paragraph.push(line);
    }
    (title, paragraph.join(" "))
}

/// 문서 하나의 요약. 제목이 없으면 파일 이름(확장자 `.md`를 뺀 마지막 조각)
pub fn build_doc_summary(path: &str, markdown: &str) -> (String, String, String) {
    let (title, paragraph) = extract_doc_summary(markdown);
    let last = path.rsplit('/').next().unwrap_or(path);
    let fallback = last.strip_suffix(".md").unwrap_or(last);
    let title = if title.is_empty() { fallback.to_owned() } else { title };
    (path.to_owned(), title, paragraph)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slug() {
        assert_eq!(slugify_title("결제 도메인 핵심 개념"), "결제-도메인-핵심-개념");
        assert_eq!(slugify_title("질문: \"이게 맞나?\" / 확인"), "질문-이게-맞나-확인");
        assert_eq!(slugify_title("   "), "제목-없음");
        assert_eq!(slugify_title("../etc"), "..etc");
        assert_eq!(slugify_title("a\\b"), "ab");
    }

    #[test]
    fn heading_regex() {
        assert_eq!(heading_title("# 제목  "), Some("제목".into()));
        assert_eq!(heading_title("#제목"), None);
        assert_eq!(heading_title("#  "), Some(" ".into()));
        assert_eq!(heading_title("# "), None);
        assert_eq!(heading_title("# a\u{2028}b"), None);
    }

}
