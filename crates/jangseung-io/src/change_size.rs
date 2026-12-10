//! 체크포인트 하나의 변경이 크면 나누기를 권하는 알림의 순수 계산(H6d-3a, ADR-321). 옛 TS는 `apps/studio/lib/server/session-change-size.ts`(ADR-269)다:
//! `git diff --numstat -z -M`이 준 글에서 크기를 세고(`measure_change_size`), 알릴 크기인지와 보일 글을 정한다(`change_size_view`·`change_size_notice`).
//! git 실행은 [`crate::checkpoint_changes::change_numstat`], 기억·알림 내기·버리기 조건은 엔진(`jangseung-server`의 `engine::change_size_run`)이 한다.
//!
//! **알림만 한다.** 게이트 판정·체크포인트·PR은 이 모듈의 결과로 바뀌지 않는다. 틀리는 방향은 "알리지 않는 쪽"이다: 읽을 수 없는 출력은 0이 아니라 모름(`None`)이고 모름은 알림이 없다.
//! 이 모듈은 어디서도 판정을 열지 않는다(거부 목록도 허용 목록도 아니다). 단 **파일 이름은 에이전트가 쓴 글**이고 알림·스냅샷으로 나가므로 보이기 전에 거른다(`describe_file`).
//!
//! 글 거르기는 옛 TS와 **같은 규칙**이다(넓히거나 좁히지 않는다):
//! - [`strip_escapes`]: 옛 `session-gate-repeat.ts`의 `stripEscapes`. CSI(`ESC [ … 끝글자`)와 OSC(`ESC ] … BEL` 또는 `ESC ] … ESC \`)를 통째로 지운다.
//! - [`clean_draft_text`]: 옛 `session-terminal-draft.ts`의 `cleanDraftText`. 줄바꿈(U+000A)만 남기고 ESC를 포함한 제어 문자·DEL·C1·글 방향을 바꾸는 문자와 보이지 않는 문자·줄/문단 구분자를 지운다.
//!   규칙은 유니코드 `Cf` 전체가 아니라 목록이다(soft hyphen 같은 표시용 글자는 남는다). 시험이 **모든 코드 포인트**를 옛 TS 결과와 견준다.
//!
//! Node와 일부러 다른 것:
//! ① 길이를 UTF-16 코드 단위로 센다(옛 `String.length`·`slice`와 같다). 서로게이트 쌍의 가운데를 자르면 옛 TS는 짝 없는 서로게이트를 남기고 JSON으로 나가며 `\udXXX`가 된다.
//!    Rust 문자열에는 짝 없는 서로게이트가 없어 그 자리는 U+FFFD가 된다(napi 경계가 `toWellFormed`로 읽는 값과 같다). 벡터에는 이 사례를 넣지 않고 Rust 시험이 고정한다.
//! ② 줄 수는 `u64`다. 옛 TS는 `Number`(f64)로 더하고 `Number.isSafeInteger`가 아니면 모름으로 접는다: 같은 규칙으로 f64로 더하고 안전한 정수가 아니면 `None`이다.

/// 파일이 이만큼 이상 바뀌면 알린다. 근거는 "리뷰 가능성은 변경이 클수록 떨어진다"는 실무 권고뿐이고 이 저장소에서 잰 값이 아니다(ADR-269)
pub const CHANGE_SIZE_FILES: u64 = 20;
/// 바꾼 줄(추가+삭제)이 이만큼 이상이면 알린다(근거는 위와 같다)
pub const CHANGE_SIZE_LINES: u64 = 400;

/// 가장 많이 바뀐 파일 이름을 보일 때 남기는 UTF-16 코드 단위 수
const TOP_CHARS: usize = 60;
/// JS `Number.MAX_SAFE_INTEGER`
const MAX_SAFE: f64 = 9_007_199_254_740_991.0;

/// 센 크기. `top`은 가장 많이 바뀐 파일(에이전트가 만든 이름이라 보이기 전에 거른다. 여기서는 거르지 않은 그대로다)
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChangeSize {
    pub files: u64,
    pub lines: u64,
    pub top: Option<String>,
}

/// 알린 크기. 보이는 곳이 읽는 값이고 `top`은 이미 거른 글이다
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChangeSizeView {
    /// 이 크기를 센 체크포인트. 지금 최신 체크포인트와 다르면 보이지 않는다
    pub sha: String,
    pub files: u64,
    pub lines: u64,
    pub top: Option<String>,
}

/// 줄 수를 세지 않는 파일(옛 `isCountedOut`): 사람이 리뷰하지 않는 만들어진 파일이라 크기에 넣으면 의존성 한 줄 바꾼 체크포인트도 알림이 된다.
/// 이름(마지막 구성요소)으로만 가린다. 빼면 알림이 덜 난다 — 알림 기능이라 그쪽으로 틀리는 것이 낫다
fn is_counted_out(file: &str) -> bool {
    let name = file.rsplit_once('/').map_or(file, |(_, name)| name).to_lowercase();
    name.ends_with(".lock")
        || name.ends_with(".lockb")
        || name == "package-lock.json"
        || name == "pnpm-lock.yaml"
        || name == "packages.lock.json"
        || name == "npm-shrinkwrap.json"
        || name == "go.sum"
        || name == "gradle.lockfile"
        || name.ends_with(".min.js")
        || name.ends_with(".min.css")
        || name.ends_with(".map")
}

/// 옛 `ROW = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/`: `추가\t삭제\t경로`. `\d`는 ASCII 숫자뿐이다. (추가, 삭제, 경로)
fn parse_row(token: &str) -> Option<(&str, &str, &str)> {
    let (add, rest) = token.split_once('\t')?;
    let (del, file) = rest.split_once('\t')?;
    let count = |text: &str| text == "-" || (!text.is_empty() && text.bytes().all(|b| b.is_ascii_digit()));
    (count(add) && count(del)).then_some((add, del, file))
}

/// `Number(text)`: `-`는 0(이진 파일), 숫자 글은 f64로 읽는다(너무 길면 정밀도를 잃는 것까지 JS와 같다)
fn number(text: &str) -> f64 {
    if text == "-" {
        0.0
    } else {
        text.parse::<f64>().unwrap_or(f64::INFINITY)
    }
}

/// `git diff --numstat -z -M` 글에서 크기를 센다. 한 줄은 `추가\t삭제\t경로\0`이고, 이름 바꾸기는 `추가\t삭제\t\0옛\0새\0`다(새 이름만 센다).
/// 이진 파일은 `-\t-`라 파일로만 세고 줄은 더하지 않는다. **읽을 수 없는 모양이 하나라도 있으면 `None`(모름)이다** — 일부만 읽은 합계로 알리거나 0으로 세지 않는다.
/// `numstat`은 git이 낸 글을 이름으로 되돌린 것(`js::well_formed_from_encoded`)이어야 한다
pub fn measure_change_size(numstat: &str) -> Option<ChangeSize> {
    let mut tokens: Vec<&str> = numstat.split('\0').collect();
    // 마지막 NUL 뒤의 빈 조각은 끝 표시다
    if tokens.last() == Some(&"") {
        tokens.pop();
    }
    let mut files: u64 = 0;
    let mut lines = 0.0_f64;
    let mut top: Option<&str> = None;
    let mut top_lines = 0.0_f64;
    let mut index = 0;
    while index < tokens.len() {
        let (add, del, mut file) = parse_row(tokens[index])?;
        if file.is_empty() {
            // 이름 바꾸기·복사: 다음 두 조각이 옛 이름과 새 이름이다
            let to = tokens.get(index + 2).copied();
            if tokens.get(index + 1).is_none() || to.is_none() || to == Some("") {
                return None;
            }
            file = to?;
            index += 3;
        } else {
            index += 1;
        }
        if is_counted_out(file) {
            continue;
        }
        files += 1;
        let changed = number(add) + number(del);
        lines += changed;
        if changed > top_lines {
            top_lines = changed;
            top = Some(file);
        }
    }
    if !(lines.is_finite() && lines <= MAX_SAFE) {
        return None;
    }
    Some(ChangeSize { files, lines: lines as u64, top: top.map(str::to_owned) })
}

/// 화면·알림에 낼 파일 이름(옛 `describeFile`). 에이전트가 만든 글이라 제어 문자·이스케이프를 거르고, 공백 덩어리는 하나로 줄이고, 길면 끝 60 UTF-16 코드 단위만 남긴다
pub fn describe_file(file: &str) -> String {
    let cleaned = clean_draft_text(&strip_escapes(file));
    let collapsed = collapse_spaces(&cleaned);
    let clean = jangseung_guard::js::trim(&collapsed);
    let units: Vec<u16> = clean.encode_utf16().collect();
    if units.len() > TOP_CHARS {
        // `…${clean.slice(-60).trimStart()}`
        let tail = String::from_utf16_lossy(&units[units.len() - TOP_CHARS..]);
        format!("…{}", tail.trim_start_matches(jangseung_guard::js::is_js_whitespace))
    } else {
        clean.to_owned()
    }
}

/// `.replace(/\s+/g, ' ')`
fn collapse_spaces(text: &str) -> String {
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
    out
}

/// 알릴 크기면 보일 값을, 아니거나 모르면(`None`) 아무것도 돌려주지 않는다
pub fn change_size_view(size: Option<&ChangeSize>, sha: &str) -> Option<ChangeSizeView> {
    let size = size?;
    if size.files < CHANGE_SIZE_FILES && size.lines < CHANGE_SIZE_LINES {
        return None;
    }
    let top = size.top.as_deref().map(describe_file).unwrap_or_default();
    Some(ChangeSizeView { sha: sha.to_owned(), files: size.files, lines: size.lines, top: (!top.is_empty()).then_some(top) })
}

/// 세션 알림 글. 화면 문구라 내부 문서 번호를 쓰지 않는다. `top`은 한 번 더 거른다(옛 코드가 그렇다)
pub fn change_size_notice(view: &ChangeSizeView) -> String {
    let top = view.top.as_deref().filter(|top| !top.is_empty()).map(describe_file).unwrap_or_default();
    let top_part = if top.is_empty() { String::new() } else { format!(". 가장 많이 바뀐 파일: {top}") };
    format!(
        "이번 체크포인트가 파일 {}개, {}줄(추가+삭제)을 바꿨습니다{top_part}. 한 번에 리뷰하기에는 큰 변경일 수 있어 요청을 나눠 체크포인트를 작게 남기는 것을 권합니다. 잠금 파일은 세지 않았고, 게이트와 체크포인트는 그대로입니다",
        view.files, view.lines
    )
}

/// CSI·OSC 이스케이프 시퀀스를 통째로 지운다(옛 `stripEscapes`. ESC 한 글자만 지우면 `[31m` 같은 꼬리가 남는다).
/// 옛 정규식: `\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)`(전역)
pub fn strip_escapes(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '\u{1b}' {
            if let Some(end) = escape_end(&chars, i) {
                i = end;
                continue;
            }
        }
        out.push(chars[i]);
        i += 1;
    }
    out
}

/// `chars[at]`(ESC)에서 시작하는 시퀀스가 있으면 끝(다음 글자의 자리)
fn escape_end(chars: &[char], at: usize) -> Option<usize> {
    match chars.get(at + 1)? {
        '[' => {
            let mut j = at + 2;
            while chars.get(j).is_some_and(|c| c.is_ascii_digit() || matches!(c, ';' | '?')) {
                j += 1;
            }
            while chars.get(j).is_some_and(|c| (' '..='/').contains(c)) {
                j += 1;
            }
            chars.get(j).is_some_and(|c| ('@'..='~').contains(c)).then_some(j + 1)
        }
        ']' => {
            let mut j = at + 2;
            while chars.get(j).is_some_and(|c| !matches!(c, '\u{7}' | '\u{1b}')) {
                j += 1;
            }
            match chars.get(j)? {
                '\u{7}' => Some(j + 1),
                _ => (chars.get(j + 1) == Some(&'\\')).then_some(j + 2),
            }
        }
        _ => None,
    }
}

/// 저장·표시하는 글에서 뺄 글자(옛 `UNSAFE_KEEP_NEWLINE`): ESC를 포함한 제어 문자(줄바꿈은 남긴다), DEL, C1, 글 방향을 뒤집는 문자와 보이지 않는 문자, 줄·문단 구분자.
/// 목록으로 적는다 — 유니코드 `Cf` 전체를 거르면 soft hyphen처럼 표시에 쓰는 글자까지 지워진다(#1571)
fn is_unsafe_char(c: char) -> bool {
    matches!(
        c,
        '\u{0000}'..='\u{0009}'
            | '\u{000b}'..='\u{001f}'
            | '\u{007f}'..='\u{009f}'
            | '\u{061c}'
            | '\u{180e}'
            | '\u{200b}'..='\u{200f}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202a}'..='\u{202e}'
            | '\u{2060}'..='\u{2064}'
            | '\u{2066}'..='\u{2069}'
            | '\u{feff}'
            | '\u{fff9}'..='\u{fffb}'
    )
}

/// 저장하거나 화면·API에 내보낼 글: 제어 문자·방향 문자를 뺀다(줄바꿈은 남는다)
pub fn clean_draft_text(text: &str) -> String {
    text.chars().filter(|c| !is_unsafe_char(*c)).collect()
}
