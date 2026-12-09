//! JS가 `JSON.stringify`로 쓰는 글자를 만든다(읽기 엔진 모델, ADR-254).
//!
//! 엔진이 드는 값(`JsValue`)은 `jangseung_session::json_text::parse_encoded`로 읽은 것이다. 짝 없는 서로게이트(`\ud800`)는 Rust 문자열에 담을 수 없어
//! 단사 인코딩(U+E010 + 니블 셋)으로 들고 있고, 쓸 때 `\ud800` 이스케이프로 되돌린다(`JSON.stringify`와 같다). 숫자는 `JSON.stringify`처럼 쓴다
//! (유한하지 않은 수는 `null`, `-0`은 `0`).
//!
//! 키 순서에는 뜻이 없다. 비교할 때는 `canonical`로 키를 정렬한 글자를 쓴다(기준 사진 `harness.ts`의 `sortedKeys` 뒤 `JSON.stringify`와 같은 규칙):
//! 정수 꼴 키가 숫자 순서로 먼저 오고, 나머지는 UTF-16 코드 단위 순서다(`Object.keys().sort()`). 짝 없는 서로게이트 키는 인코딩 글자가 아니라
//! 원래 코드 단위(0xD800..0xDFFF)로 견준다.

use jangseung_guard::js;
use jangseung_guard::js_json::{array_index, JsObject, JsValue};
use jangseung_session::json_text::{parse_encoded, ReadFail};

/// 인코딩한 글자의 UTF-16 코드 단위(`'a\ud800b'.split('')`의 단위들)
pub fn utf16_units(text: &str) -> Vec<u16> {
    let chars: Vec<char> = text.chars().collect();
    let mut units = Vec::with_capacity(chars.len());
    let mut at = 0;
    while at < chars.len() {
        match js::read_lone_escape(&chars, at) {
            Some((Ok(c), used)) => {
                let mut buf = [0u16; 2];
                units.extend_from_slice(c.encode_utf16(&mut buf));
                at += used;
            }
            Some((Err(unit), used)) => {
                units.push(unit as u16);
                at += used;
            }
            None => {
                let mut buf = [0u16; 2];
                units.extend_from_slice(chars[at].encode_utf16(&mut buf));
                at += 1;
            }
        }
    }
    units
}

/// 인코딩한 글자의 `length`
pub fn js_length(text: &str) -> usize {
    utf16_units(text).len()
}

/// `JSON.stringify(문자열)`. 인코딩한 짝 없는 서로게이트는 `\ud800` 꼴로, 글자 그대로의 예약 글자(U+E000..U+E01F)는 그 글자로 쓴다
pub(crate) fn write_str(text: &str, out: &mut String) {
    out.push('"');
    let chars: Vec<char> = text.chars().collect();
    let mut at = 0;
    while at < chars.len() {
        if let Some((decoded, used)) = js::read_lone_escape(&chars, at) {
            match decoded {
                Ok(c) => out.push(c),
                Err(unit) => out.push_str(&format!("\\u{unit:04x}")),
            }
            at += used;
            continue;
        }
        match chars[at] {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{8}' => out.push_str("\\b"),
            '\u{c}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
        at += 1;
    }
    out.push('"');
}

fn entries<'a>(object: &'a JsObject, sorted: bool) -> Vec<(&'a str, &'a JsValue)> {
    let mut ordered = object.entries_js_order();
    if sorted {
        // 정수 꼴 키는 `entries_js_order`가 이미 앞에 숫자 순으로 모았다. 나머지만 코드 단위 순서로 다시 줄 세운다(키는 서로 달라 동률이 없다)
        let ints = ordered.iter().take_while(|(key, _)| array_index(key).is_some()).count();
        ordered[ints..].sort_by_cached_key(|(key, _)| utf16_units(key));
    }
    ordered
}

fn write_value(value: &JsValue, sorted: bool, out: &mut String) {
    match value {
        JsValue::Null => out.push_str("null"),
        JsValue::Bool(on) => out.push_str(if *on { "true" } else { "false" }),
        JsValue::Num(n) if n.is_finite() => out.push_str(&js::number_to_string(*n)),
        JsValue::Num(_) => out.push_str("null"),
        JsValue::Str(text) => write_str(text, out),
        JsValue::Arr(items) => {
            out.push('[');
            for (at, item) in items.iter().enumerate() {
                if at > 0 {
                    out.push(',');
                }
                write_value(item, sorted, out);
            }
            out.push(']');
        }
        JsValue::Obj(object) => {
            out.push('{');
            for (at, (key, item)) in entries(object, sorted).into_iter().enumerate() {
                if at > 0 {
                    out.push(',');
                }
                write_str(key, out);
                out.push(':');
                write_value(item, sorted, out);
            }
            out.push('}');
        }
    }
}

/// `JSON.stringify(값)`(키는 JS 객체의 순서)
pub fn stringify(value: &JsValue) -> String {
    let mut out = String::new();
    write_value(value, false, &mut out);
    out
}

/// 키를 정렬한 `JSON.stringify`(`JSON.stringify(sortedKeys(값))`). Node의 답과 Rust의 답을 견주는 글자다
pub fn canonical(value: &JsValue) -> String {
    let mut out = String::new();
    write_value(value, true, &mut out);
    out
}

/// JSON 글자를 읽어 `canonical`로 쓴다. 읽지 못하면 이유를 돌려준다(JSON이 아니거나 읽는 깊이를 넘었다)
pub fn canonical_text(text: &str) -> Result<String, String> {
    match parse_encoded(text) {
        Ok(value) => Ok(canonical(&value)),
        Err(ReadFail::Invalid) => Err("JSON이 아닙니다".to_owned()),
        Err(ReadFail::TooDeep) => Err("너무 깊어(2,000단계 초과) 읽지 못했습니다".to_owned()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn canon(text: &str) -> String {
        canonical_text(text).unwrap()
    }

    #[test]
    fn 키를_정렬하고_정수_꼴_키를_먼저_둔다() {
        assert_eq!(canon(r#"{"b":1,"a":{"z":1,"y":2},"10":0,"2":0,"":3}"#), r#"{"2":0,"10":0,"":3,"a":{"y":2,"z":1},"b":1}"#);
    }

    #[test]
    fn 배열_순서는_그대로다() {
        assert_eq!(canon(r#"[{"b":1,"a":2},3,[2,1]]"#), r#"[{"a":2,"b":1},3,[2,1]]"#);
    }

    #[test]
    fn 코드_단위_순서로_견준다() {
        // U+FF5E(BMP 끝)는 U+1F600(서로게이트 쌍 0xD83D..)보다 코드 단위로 뒤다(코드 포인트 순서와 반대)
        assert_eq!(canon("{\"\u{ff5e}\":1,\"\u{1f600}\":2}"), "{\"\u{1f600}\":2,\"\u{ff5e}\":1}");
    }

    #[test]
    fn 짝_없는_서로게이트_키는_원래_코드_단위로_견준다() {
        // 0xD800은 U+E000(예약 글자)보다 앞이고 'a'보다 뒤다. 인코딩 글자(U+E010..)로 견주면 거꾸로다
        assert_eq!(canon(r#"{"\ue000":1,"\ud800":2,"a":3}"#), "{\"a\":3,\"\\ud800\":2,\"\u{e000}\":1}");
    }

    #[test]
    fn 숫자와_글자는_json_stringify와_같다() {
        assert_eq!(canon(r#"{"a":1.0,"b":-0,"c":1e21,"d":1e999,"e":"x\u0000y\u2028\ud83d"}"#), "{\"a\":1,\"b\":0,\"c\":1e+21,\"d\":null,\"e\":\"x\\u0000y\u{2028}\\ud83d\"}");
    }

    #[test]
    fn json이_아니면_알린다() {
        assert!(canonical_text("{").is_err());
    }
}
