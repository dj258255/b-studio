//! 게이트 실패의 지문(ADR-268, #1568). 돌려보낸 게이트 결과 글(`feedback`)에서 "어느 검사가 어떤 오류로 실패했는가"만 남기고
//! 시간·임시 경로·포트·id처럼 실행마다 바뀌는 값을 지워 같은 실패는 같은 지문이 되게 한다.
//!
//! **알림에만 쓴다.** 지문이 같아도 게이트 판정·돌려보내기·시도 상한은 바뀌지 않는다(여는 쪽 코드가 없다).
//! 틀리는 방향은 "알림이 안 나는 쪽"이다: 지문을 만들 수 없으면 `None`(반복으로 세지 않는다), 정규화가 좁으면(바뀌는 값을 못 지우면)
//! 같은 실패를 다른 실패로 보아 알리지 않는다. 정규화가 넓으면(서로 다른 실패가 같아지면) 사람이 한 번 더 보게 될 뿐이다.
//!
//! 입력은 게이트(`gate_check.rs`의 `failure`)가 만든 글이다: 머리 한 줄, 빈 줄, 본문. 본문은
//! `[서비스·계약 보고]` + `워크플로 검사 실패:` 아래 `- [단계] 이름 (시도 N회)` 줄과 그 상세 줄들이다.

use regex::Regex;
use std::sync::LazyLock;

/// 게이트가 돌려보낼 때 글 앞에 붙이는 머리. 이것으로 시작하지 않는 글(게이트 밖 사유)은 지문을 만들지 않는다
const HEAD: &str = "[jangseung 검증 게이트] 변경 사항이 검증을 통과하지 못했습니다.";
/// 실패한 검사 목록이 시작되는 줄
const FAILED_MARKER: &str = "워크플로 검사 실패:";
/// 검사 하나가 지문에 싣는 상세 줄 수
const DETAIL_LINES: usize = 3;
/// 지문에 싣는 검사 수. 넘는 검사는 개수만 지문에 더한다
const MAX_CHECKS: usize = 8;
/// 정규화한 줄 하나의 길이(글자) 상한
const LINE_CHARS: usize = 200;
/// 본문에서 훑는 바이트 상한. 넘는 뒤쪽은 지문에 들어가지 않는다(앞쪽 오류 줄로 충분하다)
const SCAN_BYTES: usize = 64 * 1024;

/// 실패 지문. `key`가 같으면 같은 실패다. `summary`는 사람에게 보일 "단계/검사" 목록이다(아직 거르지 않은 글: 보이기 전에 제어 문자를 거른다)
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GateFingerprint {
    pub key: String,
    /// 실패한 검사의 `단계/이름`. 지문과 달리 대소문자·값을 그대로 둔다(화면에 보이려는 것이라 TS가 거른 뒤 쓴다)
    pub checks: Vec<String>,
}

struct Rules {
    ansi: Regex,
    datetime: Regex,
    date: Regex,
    clock: Regex,
    uuid: Regex,
    tmp: Regex,
    port: Regex,
    pid: Regex,
    hex_addr: Regex,
    hex_id: Regex,
    big_number: Regex,
    duration: Regex,
    header: Regex,
    errorish: Regex,
}

static RULES: LazyLock<Rules> = LazyLock::new(|| Rules {
    ansi: Regex::new(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)").unwrap(),
    datetime: Regex::new(r"\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?").unwrap(),
    date: Regex::new(r"\b\d{4}-\d{2}-\d{2}\b").unwrap(),
    clock: Regex::new(r"\b\d{1,2}:\d{2}:\d{2}(?:[.,]\d+)?\b").unwrap(),
    uuid: Regex::new(r"(?i)\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b").unwrap(),
    // /tmp/..., /var/folders/xx/yyy/T/..., /private/var/folders/...: 임시 폴더 밑의 첫 이름(mkdtemp의 무작위 이름)을 지운다. 뒤의 상대 경로는 남긴다
    tmp: Regex::new(r"(?:/private)?(?:/var/folders/[^/\s]+/[^/\s]+/[A-Za-z]|/tmp)/[^/\s:'\x22)\]]+").unwrap(),
    port: Regex::new(r"(?i)\b(localhost|\d{1,3}(?:\.\d{1,3}){3}|\[::1?\]):\d{2,5}\b").unwrap(),
    pid: Regex::new(r"(?i)\b(pid|process)([ =:#]+)\d+\b").unwrap(),
    hex_addr: Regex::new(r"\b0x[0-9a-fA-F]{4,}\b").unwrap(),
    // 7자 이상의 16진 문자열 중 숫자와 글자가 모두 있는 것(git sha, 임시 id). 순수 글자 단어(`deadbeef` 같은 것)와 순수 숫자는 건드리지 않는다: 숫자는 big_number가 따로 본다
    hex_id: Regex::new(r"(?i)\b[0-9a-f]{7,64}\b").unwrap(),
    // 10자리 이상의 정수(epoch 시각, 큰 카운터). 작은 수(기대 값, 줄 번호)는 실패의 내용이라 남긴다
    big_number: Regex::new(r"\b\d{10,}\b").unwrap(),
    // 5 ms, 1.2s, 3초, 2 min … 걸린 시간. 단위가 붙은 수만 지운다
    duration: Regex::new(r"(?i)\b\d+(?:\.\d+)?\s?(?:ms|µs|us|ns|s|sec|secs|seconds|min|mins|minutes|h|hrs|초|분)\b").unwrap(),
    header: Regex::new(r"^- \[([^\]\n]*)\] (.*) \(시도 [^)\n]*회\)$").unwrap(),
    errorish: Regex::new(r"(?i)error|fail|exception|expected|assert|cannot|can't|not found|undefined|timeout|timed out|denied|refused|✗|✕|×|실패|오류|에러|찾을 수 없|없습니다|거절").unwrap(),
});

/// 바뀌는 값을 지운 한 줄. 지울 것이 없고 글자도 없으면 빈 글자
fn normalize_line(line: &str) -> String {
    let r = &*RULES;
    let s = r.ansi.replace_all(line, "");
    let s: String = s.chars().filter(|c| !c.is_control() || *c == '\t').collect();
    let s = r.datetime.replace_all(&s, "<time>");
    let s = r.date.replace_all(&s, "<time>");
    let s = r.clock.replace_all(&s, "<time>");
    let s = r.uuid.replace_all(&s, "<id>");
    let s = r.tmp.replace_all(&s, "<tmp>");
    let s = r.port.replace_all(&s, "${1}:<port>");
    let s = r.pid.replace_all(&s, "${1}${2}<pid>");
    let s = r.hex_addr.replace_all(&s, "<hex>");
    let s = r.duration.replace_all(&s, "<dur>");
    let s = r.hex_id.replace_all(&s, |caps: &regex::Captures| {
        let token = &caps[0];
        if token.chars().any(|c| c.is_ascii_digit()) && token.chars().any(|c| c.is_ascii_alphabetic()) {
            "<id>".to_owned()
        } else {
            token.to_owned()
        }
    });
    let s = r.big_number.replace_all(&s, "<n>");
    let collapsed = s.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase();
    collapsed.chars().take(LINE_CHARS).collect()
}

/// 줄이 장식뿐인가(구분선·상자 글자·빈 줄). 글자나 숫자가 하나도 없으면 장식이다
fn decoration(line: &str) -> bool {
    !line.chars().any(char::is_alphanumeric)
}

/// 상세 줄에서 지문에 실을 줄 몇 개. 오류처럼 보이는 줄을 먼저(앞에서부터) 고르고, 하나도 없으면 앞의 줄들을 쓴다
fn pick_lines(lines: &[String]) -> Vec<String> {
    let usable: Vec<&String> = lines.iter().filter(|line| !decoration(line)).collect();
    let errors: Vec<&&String> = usable.iter().filter(|line| RULES.errorish.is_match(line)).collect();
    if errors.is_empty() {
        usable.into_iter().take(DETAIL_LINES).cloned().collect()
    } else {
        errors.into_iter().take(DETAIL_LINES).map(|line| (**line).clone()).collect()
    }
}

/// 한 구역(보고 또는 검사 하나)의 줄을 정규화해 모은다
fn section(raw: &[&str]) -> Vec<String> {
    pick_lines(&raw.iter().map(|line| normalize_line(line)).collect::<Vec<_>>())
}

/// 게이트가 돌려보낸 결과 글에서 지문을 만든다. 게이트의 실패 글이 아니거나 읽을 줄이 없으면 `None`(반복으로 세지 않는다)
pub fn fingerprint(feedback: &str) -> Option<GateFingerprint> {
    let rest = feedback.strip_prefix(HEAD)?;
    // 머리 줄의 나머지("아래 결과를 보고 …")는 글이 늘 같으므로 지문에 넣지 않는다
    let rest = rest.find('\n').map_or("", |at| &rest[at..]);
    // 본문이 매우 길면 앞쪽만 훑는다(글자 경계에서 자른다)
    let mut end = rest.len().min(SCAN_BYTES);
    while !rest.is_char_boundary(end) {
        end -= 1;
    }
    let body = rest[..end].trim_start_matches(['\n', '\r', ' ']);

    let (report, listed) = match body.find(FAILED_MARKER) {
        Some(at) => (&body[..at], Some(&body[at + FAILED_MARKER.len()..])),
        None => (body, None),
    };

    let mut parts: Vec<(String, Vec<String>)> = Vec::new();
    let mut shown: Vec<String> = Vec::new();
    // 서비스 재시작·계약 보고(검사 목록 앞의 글)
    let report_lines = section(&report.lines().collect::<Vec<_>>());
    if !report_lines.is_empty() {
        parts.push(("report".to_owned(), report_lines));
    }
    // 실패한 검사들: `- [단계] 이름 (시도 N회)` 줄이 시작이고, 다음 시작 줄이나 `[참고]` 줄 앞까지가 그 검사의 상세다
    let mut extra_checks = 0usize;
    if let Some(listed) = listed {
        let mut current: Option<(String, String, Vec<&str>)> = None;
        let flush = |entry: Option<(String, String, Vec<&str>)>, parts: &mut Vec<(String, Vec<String>)>, shown: &mut Vec<String>, extra: &mut usize| {
            if let Some((name, display, detail)) = entry {
                if shown.len() >= MAX_CHECKS {
                    *extra += 1;
                } else {
                    parts.push((name, section(&detail)));
                    shown.push(display);
                }
            }
        };
        for line in listed.lines() {
            if let Some(caps) = RULES.header.captures(line) {
                flush(current.take(), &mut parts, &mut shown, &mut extra_checks);
                let name = format!("{}/{}", normalize_line(&caps[1]), normalize_line(&caps[2]));
                let display: String = format!("{}/{}", caps[1].trim(), caps[2].trim()).chars().take(LINE_CHARS).collect();
                current = Some((name, display, Vec::new()));
            } else if line.starts_with("[참고]") {
                flush(current.take(), &mut parts, &mut shown, &mut extra_checks);
            } else if let Some((_, _, detail)) = current.as_mut() {
                detail.push(line);
            }
        }
        flush(current.take(), &mut parts, &mut shown, &mut extra_checks);
    }
    if parts.is_empty() {
        return None;
    }
    let mut key = String::new();
    for (name, lines) in &parts {
        key.push_str(name);
        key.push('\n');
        for line in lines {
            key.push_str("  ");
            key.push_str(line);
            key.push('\n');
        }
    }
    if extra_checks > 0 {
        key.push_str(&format!("+{extra_checks}\n"));
    }
    Some(GateFingerprint { key, checks: shown })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn feedback(body: &str) -> String {
        format!("{HEAD} 아래 결과를 보고 고친 뒤 턴을 끝내세요.\n\n{body}")
    }

    fn failed(checks: &[(&str, &str, u32, &str)]) -> String {
        let lines: Vec<String> = checks
            .iter()
            .map(|(stage, name, attempts, detail)| format!("- [{stage}] {name} (시도 {attempts}회){}", if detail.is_empty() { String::new() } else { format!("\n{detail}") }))
            .collect();
        feedback(&format!("워크플로 검사 실패:\n{}", lines.join("\n")))
    }

    #[test]
    fn same_failure_in_two_runs_has_same_fingerprint_even_with_attempt_count() {
        let a = failed(&[("test", "vitest", 1, "FAIL src/a.test.ts\nError: expected 3 to be 4")]);
        let b = failed(&[("test", "vitest", 2, "FAIL src/a.test.ts\nError: expected 3 to be 4")]);
        assert_eq!(fingerprint(&a).unwrap(), fingerprint(&b).unwrap());
        assert_eq!(fingerprint(&a).unwrap().checks, vec!["test/vitest".to_owned()]);
        // 화면에 보일 이름은 대소문자·값을 그대로 둔다(지문만 정규화한다)
        let shown = failed(&[("Test", "Unit Suite 2026-12-02", 1, "Error: x")]);
        assert_eq!(fingerprint(&shown).unwrap().checks, vec!["Test/Unit Suite 2026-12-02".to_owned()]);
    }

    #[test]
    fn different_failures_have_different_fingerprints() {
        let a = failed(&[("test", "vitest", 1, "Error: expected 3 to be 4")]);
        // 기대 값이 다르다: 바뀌는 값이 아니라 실패의 내용이다
        let b = failed(&[("test", "vitest", 1, "Error: expected 3 to be 5")]);
        // 검사 이름이 다르다
        let c = failed(&[("test", "pytest", 1, "Error: expected 3 to be 4")]);
        // 단계가 다르다
        let d = failed(&[("browser_check", "vitest", 1, "Error: expected 3 to be 4")]);
        let keys: Vec<String> = [a, b, c, d].iter().map(|text| fingerprint(text).unwrap().key).collect();
        for i in 0..keys.len() {
            for j in (i + 1)..keys.len() {
                assert_ne!(keys[i], keys[j], "{i} {j}");
            }
        }
    }

    #[test]
    fn varying_values_do_not_change_the_fingerprint() {
        let base = |time: &str, tmp: &str, port: &str, id: &str, dur: &str| {
            failed(&[(
                "test",
                "vitest",
                1,
                &format!("[{time}] Error: ECONNREFUSED 127.0.0.1:{port}\nError: cannot open {tmp}/src/db.ts:12:5\nrequest {id} failed after {dur}"),
            )])
        };
        let a = base("2026-12-02T10:11:12.345Z", "/var/folders/ab/cdef123/T/b-studio-x1y2z3", "54021", "3f2a9c1d-0b1e-4c2d-8a9f-1234567890ab", "1.25s");
        let b = base("2026-12-03T22:01:59Z", "/var/folders/zz/qqq999/T/b-studio-k9k9k9", "61877", "aa11bb22-cc33-4dd4-8ee5-0f0f0f0f0f0f", "812ms");
        assert_eq!(fingerprint(&a).unwrap(), fingerprint(&b).unwrap());
        // 임시 폴더 밑의 상대 경로는 남는다: 다른 파일의 같은 오류는 다른 실패다
        let c = base("2026-12-03T22:01:59Z", "/var/folders/zz/qqq999/T/b-studio-k9k9k9", "61877", "aa11bb22-cc33-4dd4-8ee5-0f0f0f0f0f0f", "812ms").replace("db.ts", "cache.ts");
        assert_ne!(fingerprint(&a).unwrap().key, fingerprint(&c).unwrap().key);
    }

    #[test]
    fn hex_ids_pids_ansi_and_epoch_numbers_are_erased() {
        let a = failed(&[("run", "server", 1, "\x1b[31mError\x1b[0m: pid 4242 crashed at 0x7ffee4b2c3a0 commit 9fceb02d3c1a epoch 1764670000123")]);
        let b = failed(&[("run", "server", 1, "Error: pid 99 crashed at 0x7ffee9999999 commit 1a2b3c4d5e6f epoch 1764679999999")]);
        assert_eq!(fingerprint(&a).unwrap(), fingerprint(&b).unwrap());
    }

    #[test]
    fn plain_words_and_small_numbers_are_kept() {
        // 순수 글자(deadbeef·defaced)와 작은 수는 실패의 내용이라 지우지 않는다
        let a = failed(&[("test", "t", 1, "Error: defaced 12 files")]);
        let b = failed(&[("test", "t", 1, "Error: defaced 13 files")]);
        assert_ne!(fingerprint(&a).unwrap().key, fingerprint(&b).unwrap().key);
        assert!(fingerprint(&a).unwrap().key.contains("defaced"));
    }

    #[test]
    fn picks_first_error_lines_not_banner_lines() {
        let a = failed(&[("test", "vitest", 1, "RUN v1.6.0 /work/app\n\nstarted at 10:00:01\nError: boom\nsecond\nError: boom2")]);
        let b = failed(&[("test", "vitest", 1, "RUN v1.7.1 /work/app\nError: boom\nError: boom2")]);
        assert_eq!(fingerprint(&a).unwrap(), fingerprint(&b).unwrap());
    }

    #[test]
    fn falls_back_to_first_lines_when_no_error_looking_line() {
        let a = failed(&[("review", "manual", 1, "아직 확인하지 않았습니다\n---\n두 번째")]);
        let fp = fingerprint(&a).unwrap();
        assert!(fp.key.contains("아직 확인하지 않았습니다"), "{}", fp.key);
        assert!(fp.key.contains("두 번째"), "{}", fp.key);
        assert!(!fp.key.contains("---"), "{}", fp.key);
    }

    #[test]
    fn multiple_checks_are_all_in_the_fingerprint_and_order_matters_little_for_names() {
        let a = failed(&[("test", "a", 1, "Error: x"), ("browser_check", "b", 1, "Error: y")]);
        let fp = fingerprint(&a).unwrap();
        assert_eq!(fp.checks, vec!["test/a".to_owned(), "browser_check/b".to_owned()]);
        // 한 검사만 남으면 다른 실패다
        let only = failed(&[("test", "a", 1, "Error: x")]);
        assert_ne!(fp.key, fingerprint(&only).unwrap().key);
    }

    #[test]
    fn service_report_without_failed_list_is_fingerprinted() {
        let a = feedback("서비스 web 재시작 실패: Error: listen EADDRINUSE :::3001 at 10:01:02");
        let b = feedback("서비스 web 재시작 실패: Error: listen EADDRINUSE :::3001 at 11:59:59");
        assert_eq!(fingerprint(&a).unwrap(), fingerprint(&b).unwrap());
        assert!(fingerprint(&a).unwrap().checks.is_empty());
    }

    #[test]
    fn report_before_failed_list_is_included() {
        let a = feedback("Error: contract mismatch at 10:00:00\n\n워크플로 검사 실패:\n- [test] t (시도 1회)\nError: z");
        let b = feedback("Error: contract mismatch at 11:00:00\n\n워크플로 검사 실패:\n- [test] t (시도 2회)\nError: z");
        let c = feedback("Error: other\n\n워크플로 검사 실패:\n- [test] t (시도 2회)\nError: z");
        assert_eq!(fingerprint(&a).unwrap(), fingerprint(&b).unwrap());
        assert_ne!(fingerprint(&a).unwrap().key, fingerprint(&c).unwrap().key);
    }

    #[test]
    fn reference_note_tail_does_not_enter_the_detail() {
        let a = failed(&[("test", "t", 1, "Error: z")]) + "\n\n[참고] 서비스 재시작·계약 확인은 통과했습니다.\n서비스 2개 10:00:00";
        let b = failed(&[("test", "t", 1, "Error: z")]);
        assert_eq!(fingerprint(&a).unwrap(), fingerprint(&b).unwrap());
        // 오류처럼 보이는 줄이 없어 앞 줄을 그대로 쓰는 검사에서도 꼬리가 섞이지 않는다
        let c = failed(&[("review", "manual", 1, "확인 기록 없음")]) + "\n\n[참고] 서비스 재시작·계약 확인은 통과했습니다.\n서비스 2개 10:00:00";
        let d = failed(&[("review", "manual", 1, "확인 기록 없음")]);
        assert_eq!(fingerprint(&c).unwrap(), fingerprint(&d).unwrap());
    }

    #[test]
    fn not_a_gate_failure_or_empty_gives_none() {
        assert_eq!(fingerprint(""), None);
        assert_eq!(fingerprint("[jangseung 검증 게이트] 검증하는 동안 바뀐 파일이 있어 통과로 인정하지 않았습니다.\n- a.ts"), None);
        assert_eq!(fingerprint(&feedback("")), None);
        assert_eq!(fingerprint(&feedback("\n\n---\n===\n")), None);
        // 머리는 맞지만 검사 목록이 비어 있고 상세도 없다
        assert_eq!(fingerprint(&feedback("워크플로 검사 실패:\n")), None);
    }

    #[test]
    fn many_checks_are_capped_but_extra_count_is_in_the_key() {
        let many: Vec<(String, String)> = (0..12).map(|i| (format!("c{i}"), "Error: x".to_owned())).collect();
        let refs: Vec<(&str, &str, u32, &str)> = many.iter().map(|(n, d)| ("test", n.as_str(), 1u32, d.as_str())).collect();
        let fp = fingerprint(&failed(&refs)).unwrap();
        assert_eq!(fp.checks.len(), MAX_CHECKS);
        assert!(fp.key.contains("+4"), "{}", fp.key);
    }

    #[test]
    fn huge_body_is_bounded_and_does_not_split_a_char() {
        let detail = format!("Error: x\n{}", "가".repeat(200_000));
        let fp = fingerprint(&failed(&[("test", "t", 1, &detail)])).unwrap();
        assert!(fp.key.chars().count() < 1_000);
    }
}
