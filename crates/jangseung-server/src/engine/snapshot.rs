//! 세션 스냅샷(`SessionSnapshot`)을 JSON 값으로 들고, 엔진이 읽는 필드만 보기(접근 함수)로 꺼낸다(ADR-254).
//!
//! 타입 구조체로만 들면 모르는 필드를 버린다. Node는 `...data.snapshot`으로 읽은 그대로 들고 간다(새 필드·옛 필드 모두). 그래서 값은 `JsValue`로 들고,
//! 여기의 접근 함수는 읽기만 한다. 값을 바꾸는 것은 `archived_snapshot` 하나다(`session-store.ts`의 `archivedSnapshot`).

use jangseung_guard::js_json::{JsObject, JsValue};

use super::json_out;

/// 저장 파일의 스냅샷 객체를 읽는 보기. 모르는 필드는 `get`으로 그대로 꺼낼 수 있다
#[derive(Clone, Copy)]
pub struct SnapshotView<'a>(&'a JsObject);

impl<'a> SnapshotView<'a> {
    /// 객체가 아니면 없다(저장 파일의 `snapshot`이 객체가 아니면 형식 검사가 이미 걸렀다)
    pub fn new(value: &'a JsValue) -> Option<Self> {
        match value {
            JsValue::Obj(object) => Some(Self(object)),
            _ => None,
        }
    }

    /// 어떤 필드든 읽은 그대로. 없으면 `undefined`
    pub fn get(&self, key: &str) -> Option<&'a JsValue> {
        self.0.get(key)
    }

    /// 세션 id. 글자가 아니면 없다(엔진은 글자 id만 주소로 쓴다)
    pub fn id(&self) -> Option<&'a str> {
        self.get("id").and_then(JsValue::as_str)
    }

    pub fn project_id(&self) -> Option<&'a JsValue> {
        self.get("projectId")
    }

    pub fn project_name(&self) -> Option<&'a JsValue> {
        self.get("projectName")
    }

    pub fn status(&self) -> Option<&'a JsValue> {
        self.get("status")
    }

    /// `String(snapshot.status)`(복구 판정에 넘기는 글자). 없으면 `"undefined"`
    pub fn status_text(&self) -> String {
        self.status().map_or_else(|| "undefined".to_owned(), JsValue::to_js_string)
    }

    pub fn mode(&self) -> Option<&'a JsValue> {
        self.get("mode")
    }

    /// `sessionBackend(snapshot)`: `snapshot.backend ?? snapshot.mode`. 이 필드가 생기기 전 기록은 mode가 곧 서버 모드였다
    pub fn backend(&self) -> Option<&'a JsValue> {
        nullish_or(self.get("backend"), self.mode())
    }

    pub fn account_id(&self) -> Option<&'a JsValue> {
        self.get("accountId")
    }

    pub fn owner(&self) -> Option<&'a JsValue> {
        self.get("owner")
    }

    /// `snapshot.workspace ?? 'copy'`가 아니라 읽은 그대로(기본값은 요약이 정한다)
    pub fn workspace(&self) -> Option<&'a JsValue> {
        self.get("workspace")
    }

    pub fn checkpoints(&self) -> Option<&'a JsValue> {
        self.get("checkpoints")
    }

    pub fn label(&self) -> Option<&'a JsValue> {
        self.get("label")
    }

    pub fn services(&self) -> Option<&'a JsValue> {
        self.get("services")
    }

    /// 되감기 끝의 `snapshot_sync`가 맞추는 세 필드
    pub fn repository(&self) -> Option<&'a JsValue> {
        self.get("repository")
    }

    pub fn review(&self) -> Option<&'a JsValue> {
        self.get("review")
    }
}

/// `a ?? b`: `a`가 없거나 `null`이면 `b`
fn nullish_or<'a>(a: Option<&'a JsValue>, b: Option<&'a JsValue>) -> Option<&'a JsValue> {
    match a {
        None | Some(JsValue::Null) => b,
        some => some,
    }
}

/// `sessionBackend`(`sessions.ts`): 이 세션이 실제로 쓰는 백엔드
pub fn session_backend(snapshot: &JsValue) -> Option<&JsValue> {
    SnapshotView::new(snapshot).and_then(|view| view.backend())
}

/// 보관 스냅샷을 만들 수 없는 까닭(Node가 던지는 자리)
#[derive(Debug, PartialEq, Eq)]
pub struct ArchiveError(pub String);

/// `...service` 스프레드. 객체는 키를 그대로, `null`·수·`true`/`false`는 비어 있고, 배열은 인덱스 키이고, 글자는 UTF-16 단위마다 인덱스 키다
fn spread(service: &JsValue) -> JsObject {
    let mut out = JsObject::new();
    match service {
        JsValue::Obj(object) => {
            for (key, value) in object.entries() {
                out.set(key, value.clone());
            }
        }
        JsValue::Arr(items) => {
            for (at, item) in items.iter().enumerate() {
                out.set(&at.to_string(), item.clone());
            }
        }
        JsValue::Str(text) => {
            for (at, unit) in json_out::utf16_units(text).into_iter().enumerate() {
                out.set(&at.to_string(), JsValue::Str(unit_text(unit)));
            }
        }
        JsValue::Null | JsValue::Bool(_) | JsValue::Num(_) => {}
    }
    out
}

/// UTF-16 단위 하나로 된 글자. 짝 없는 서로게이트면 단사 인코딩으로 든다
fn unit_text(unit: u16) -> String {
    match char::from_u32(u32::from(unit)) {
        Some(c) if !(0xE000..=0xE01F).contains(&unit) => c.to_string(),
        Some(c) => jangseung_guard::js::encode_reserved_char(c),
        None => jangseung_guard::js::encode_lone_unit(u32::from(unit)),
    }
}

/// 샌드박스가 없는 세션의 화면 상태(`archivedSnapshot`). 읽은 스냅샷 위에 덮는다: `status: 'stopped'`, `running: false`, 취소 중·확인 선언 변경 허용(ADR-215)·사용량은 지우고,
/// `error`를 두고(없으면 지운다), 서비스는 멈춘 상태로 바꾸고 주소를 지운다. 그 밖의 필드(모르는 필드 포함)는 그대로다.
/// 확인 선언 변경 허용(`allowCheckChangesNext`)은 읽어 온 세션에 이어지지 않는다: 옛 파일에 실려 있어도 읽을 수 있고, 여기서 뺀다.
///
/// `services`가 배열이 아니면 Node의 `data.snapshot.services.map`이 던진다(`undefined.map`·`"글자".map`): 그 오류를 돌려준다
pub fn archived_snapshot(snapshot: &JsValue, error: Option<&str>) -> Result<JsValue, ArchiveError> {
    let JsValue::Obj(object) = snapshot else { return Err(ArchiveError("스냅샷이 객체가 아닙니다".to_owned())) };
    let services = match object.get("services") {
        Some(JsValue::Arr(items)) => items,
        None => return Err(ArchiveError("services가 없어 map을 읽지 못했습니다".to_owned())),
        Some(_) => return Err(ArchiveError("services가 배열이 아니라 map을 부르지 못했습니다".to_owned())),
    };
    let stopped: Vec<JsValue> = services
        .iter()
        .map(|service| {
            let mut next = spread(service);
            next.set("state", JsValue::str("stopped"));
            for key in ["url", "previewUrl", "detail"] {
                next.remove(key);
            }
            JsValue::Obj(next)
        })
        .collect();
    let mut next = object.clone();
    next.set("status", JsValue::str("stopped"));
    next.set("running", JsValue::Bool(false));
    for key in ["cancelling", "allowCheckChangesNext", "usage"] {
        next.remove(key);
    }
    match error {
        Some(text) => next.set("error", JsValue::str(text)),
        None => next.remove("error"),
    }
    next.set("services", JsValue::Arr(stopped));
    Ok(JsValue::Obj(next))
}

#[cfg(test)]
mod tests {
    use super::*;
    use jangseung_session::json_text::parse_encoded;

    fn parse(text: &str) -> JsValue {
        parse_encoded(text).ok().unwrap()
    }

    #[test]
    fn 확인_선언_변경_허용과_사용량과_취소_표시를_지우고_모르는_필드는_둔다() {
        let snapshot = parse(r#"{"id":"s1","status":"ready","running":true,"cancelling":true,"allowCheckChangesNext":true,"usage":{"n":1},"error":"old","future":{"a":[1]},"services":[{"name":"web","state":"running","url":"u","previewUrl":"p","detail":"d"}]}"#);
        let out = archived_snapshot(&snapshot, None).unwrap();
        assert_eq!(
            json_out::canonical(&out),
            r#"{"future":{"a":[1]},"id":"s1","running":false,"services":[{"name":"web","state":"stopped"}],"status":"stopped"}"#
        );
    }

    #[test]
    fn 끼어든_세션은_안내_글을_error에_둔다() {
        let snapshot = parse(r#"{"id":"s1","status":"running","services":[]}"#);
        let out = archived_snapshot(&snapshot, Some("정리하는 중")).unwrap();
        assert_eq!(SnapshotView::new(&out).unwrap().get("error"), Some(&JsValue::str("정리하는 중")));
    }

    #[test]
    fn 서비스가_배열이_아니면_node처럼_던진다() {
        assert!(archived_snapshot(&parse(r#"{"id":"s1"}"#), None).is_err());
        assert!(archived_snapshot(&parse(r#"{"id":"s1","services":"ab"}"#), None).is_err());
        assert!(archived_snapshot(&parse(r#"{"id":"s1","services":{"map":1}}"#), None).is_err());
    }

    #[test]
    fn 서비스_항목이_객체가_아니어도_스프레드처럼_읽는다() {
        let out = archived_snapshot(&parse(r#"{"id":"s1","services":[null,5,true,"ab",[7]]}"#), None).unwrap();
        assert_eq!(
            json_out::canonical(&out),
            r#"{"id":"s1","running":false,"services":[{"state":"stopped"},{"state":"stopped"},{"state":"stopped"},{"0":"a","1":"b","state":"stopped"},{"0":7,"state":"stopped"}],"status":"stopped"}"#
        );
    }

    #[test]
    fn backend가_없으면_mode를_쓴다() {
        let a = parse(r#"{"mode":"demo"}"#);
        assert_eq!(session_backend(&a), Some(&JsValue::str("demo")));
        let b = parse(r#"{"mode":"demo","backend":null}"#);
        assert_eq!(session_backend(&b), Some(&JsValue::str("demo")));
        let c = parse(r#"{"mode":"demo","backend":"claude-code"}"#);
        assert_eq!(session_backend(&c), Some(&JsValue::str("claude-code")));
        let d = parse(r#"{"mode":"demo","backend":0}"#);
        assert_eq!(session_backend(&d), Some(&JsValue::Num(0.0)));
    }
}
