//! 읽기: 목록(`listSessions`), 스냅샷 하나(`getSnapshot`), 되감기 열(`subscribe`의 `replay`)(ADR-254).
//!
//! Node가 던지거나 Rust가 같은 답을 확신할 수 없는 자리는 답을 꾸미지 않고 `ReadError`로 돌려준다(끝까지 확인하지 못한 것은 "있다"가 아니라 "모른다"다).

use jangseung_guard::js;
use jangseung_guard::js_json::{JsObject, JsValue};
use jangseung_guard::js_locale::locale_compare;
use jangseung_session::json_text::{event_to_file, parse_encoded, value_to_file};

use super::json_out;
use super::table::{Engine, Entry};

/// 개발 화면 머리의 프로젝트 메뉴가 "최근 세션"에 쓰는 기본 개수(`app/api/sessions/route.ts`의 `DEFAULT_LIMIT`)
pub const DEFAULT_LIMIT: f64 = 20.0;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReadError {
    /// 같은 답을 확신할 수 없다(ICU 정렬을 따라 하지 못하는 글자, 읽는 깊이를 넘은 이벤트). 표에 `checkpoints`·`savedAt`의 모양이 틀린 세션은 없다
    /// (복구가 건너뛴다, #1510)고 보지만, 표에 올릴 때 확인하지 않은 길(살아 있는 세션)로 들어오면 답을 꾸미지 않고 여기로 거절한다. 예전의 `NodeThrows`(Node가 던지는 자리)를 대신한다
    Unknown(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReplayError {
    NotFound,
    Unreadable(String),
}

/// `GET /api/sessions`의 쿼리: `projectId`와 `limit`(둘 다 쿼리의 글자 그대로)
#[derive(Debug, Default, Clone, Copy)]
pub struct ListQuery<'a> {
    pub project_id: Option<&'a str>,
    pub limit: Option<&'a str>,
}

fn nullish<'a>(value: Option<&'a JsValue>) -> Option<&'a JsValue> {
    match value {
        None | Some(JsValue::Null) => None,
        some => some,
    }
}

/// `value.length`. 배열은 길이, 글자는 UTF-16 길이, `null`·없는 값은 모양이 틀린 것이라 거절하고(복구가 이런 세션을 건너뛰므로 보통 오지 않는다), 수·불리언은 `undefined`, 객체는 `length` 속성이다
fn js_length(value: Option<&JsValue>) -> Result<Option<JsValue>, ReadError> {
    Ok(match value {
        None | Some(JsValue::Null) => return Err(ReadError::Unknown("checkpoints가 없어 length를 읽지 못했습니다".to_owned())),
        Some(JsValue::Arr(items)) => Some(JsValue::Num(items.len() as f64)),
        Some(JsValue::Str(text)) => Some(JsValue::Num(json_out::js_length(text) as f64)),
        Some(JsValue::Obj(object)) => object.get("length").cloned(),
        Some(JsValue::Num(_) | JsValue::Bool(_)) => None,
    })
}

/// 기록의 마지막 요청 글(`record.lastRequest()`): 마지막 `run_started`의 `request`. 읽은 값 그대로(글자가 아닐 수 있다)
pub(super) fn last_request(entry: &Entry) -> Result<Option<JsValue>, ReadError> {
    let Some(text) = entry.record().last_run_started() else { return Ok(None) };
    let started = parse_encoded(text).map_err(|_| ReadError::Unknown("마지막 run_started 이벤트를 읽지 못했습니다".to_owned()))?;
    // 이벤트를 `decodeEvents`로 푼 뒤의 값이다: 표시 객체는 수로, NUL로 시작하는 키는 NUL 하나를 뗀다
    let Some(request) = started.prop("request") else { return Ok(None) };
    let text = value_to_file(request);
    parse_encoded(&text).map(Some).map_err(|_| ReadError::Unknown("마지막 요청을 읽지 못했습니다".to_owned()))
}

fn set(object: &mut JsObject, key: &str, value: Option<&JsValue>) {
    if let Some(value) = value {
        object.set(key, value.clone());
    }
}

/// `summarize`(`sessions.ts`): 목록의 한 줄
fn summarize(entry: &Entry) -> Result<JsValue, ReadError> {
    let Some(view) = entry.view() else { return Err(ReadError::Unknown("스냅샷이 객체가 아닙니다".to_owned())) };
    let mut out = JsObject::new();
    set(&mut out, "id", view.get("id"));
    set(&mut out, "projectId", view.project_id());
    set(&mut out, "projectName", view.project_name());
    set(&mut out, "status", view.status());
    set(&mut out, "mode", view.mode());
    set(&mut out, "backend", view.backend());
    if view.account_id().is_some_and(JsValue::truthy) {
        set(&mut out, "accountId", view.account_id());
    }
    set(&mut out, "owner", view.owner());
    out.set("workspace", nullish(view.workspace()).cloned().unwrap_or_else(|| JsValue::str("copy")));
    set(&mut out, "checkpoints", js_length(view.checkpoints())?.as_ref());
    set(&mut out, "lastRequest", last_request(entry)?.as_ref());
    if view.label().is_some_and(JsValue::truthy) {
        set(&mut out, "label", view.label());
    }
    set(&mut out, "updatedAt", entry.updated_at());
    Ok(JsValue::Obj(out))
}

/// 정렬에 쓰는 `updatedAt`. 두 개 이상을 견줄 때 `b.updatedAt.localeCompare(a.updatedAt)`가 던지지 않고 같은 답이 나온다고 확신하는 글자만 받는다:
/// 글자여야 하고(아니면 모양이 틀린 것이다. 복구가 건너뛰므로 보통 오지 않는다), 보이는 ASCII여야 한다(`locale_compare`는 그 범위만 ICU 기본 정렬과 같다)
fn sortable(value: Option<&JsValue>) -> Result<&str, ReadError> {
    match value {
        Some(JsValue::Str(text)) if text.chars().all(|c| (' '..='~').contains(&c)) => Ok(text),
        Some(JsValue::Str(_)) => Err(ReadError::Unknown("updatedAt에 보이는 ASCII가 아닌 글자가 있어 Node의 정렬(ICU)과 같은 순서를 확신할 수 없습니다".to_owned())),
        _ => Err(ReadError::Unknown("updatedAt이 글자가 아니라 정렬하지 않았습니다".to_owned())),
    }
}

impl Engine {
    /// `listSessions()`: 실행 중이거나 중지된 세션을 최근에 바뀐 것부터. 같으면 표의 순서(살아 있는 세션이 먼저, 넣은 순서)가 남는다
    pub fn list(&self) -> Result<Vec<JsValue>, ReadError> {
        let mut rows: Vec<(JsValue, Option<&JsValue>)> = Vec::new();
        for entry in self.entries() {
            rows.push((summarize(entry)?, entry.updated_at()));
        }
        // 하나뿐이면 Node의 `sort`는 비교 함수를 부르지 않는다
        if rows.len() < 2 {
            return Ok(rows.into_iter().map(|(summary, _)| summary).collect());
        }
        let mut keyed: Vec<(JsValue, String)> = Vec::with_capacity(rows.len());
        for (summary, updated_at) in rows {
            keyed.push((summary, sortable(updated_at)?.to_owned()));
        }
        // `(a, b) => b.updatedAt.localeCompare(a.updatedAt)`
        let sorted = js::stable_sort_by(keyed, &|a, b| locale_compare(&b.1, &a.1));
        Ok(sorted.into_iter().map(|(summary, _)| summary).collect())
    }

    /// `GET /api/sessions`: `projectId`가 있으면(빈 글자는 없는 것) 그 프로젝트의 세션만 앞의 `limit`개(`recentSessionsFor`).
    /// `limit`은 `Number(글자)`가 유한하고 0보다 클 때만 쓰고 아니면 20이다. 소수는 `slice`처럼 버린다
    pub fn list_recent(&self, query: ListQuery<'_>) -> Result<Vec<JsValue>, ReadError> {
        let sessions = self.list()?;
        let Some(project_id) = query.project_id.filter(|id| !id.is_empty()) else { return Ok(sessions) };
        let limit = match query.limit {
            None => DEFAULT_LIMIT,
            Some(text) => {
                let number = js::to_number(text);
                if number.is_finite() && number > 0.0 {
                    number
                } else {
                    DEFAULT_LIMIT
                }
            }
        };
        let matching = sessions.into_iter().filter(|session| session.prop("projectId").and_then(JsValue::as_str) == Some(project_id));
        Ok(matching.take(limit.trunc() as usize).collect())
    }

    /// `getSnapshot(id)`: 살아 있는 세션이 먼저, 없으면 보관 세션의 스냅샷
    pub fn snapshot(&self, id: &str) -> Option<&JsValue> {
        self.get(id).map(Entry::snapshot)
    }

    /// 되감기 열(`subscribe`의 `replay`가 새 구독자에게 보내는 이벤트들): `snapshot` → history → logs(보관 세션은 없다) → `snapshot_sync`.
    /// 이벤트마다 `JSON.stringify(event)`와 같은 글자다
    pub fn replay(&self, id: &str) -> Result<Vec<String>, ReplayError> {
        let entry = self.get(id).ok_or(ReplayError::NotFound)?;
        let unreadable = |reason: String| ReplayError::Unreadable(reason);
        let snapshot = entry.snapshot();
        let mut events = Vec::with_capacity(entry.record().history_len() + entry.record().logs_len() + 2);

        let mut first = JsObject::new();
        first.set("type", JsValue::str("snapshot"));
        first.set("snapshot", snapshot.clone());
        events.push(json_out::stringify(&JsValue::Obj(first)));

        for text in entry.record().history() {
            events.push(event_to_file(text).map_err(unreadable)?.into_owned());
        }
        // 보관 세션의 기록은 logs가 없다
        if entry.record().has_logs() {
            for text in entry.record().logs() {
                events.push(event_to_file(text).map_err(unreadable)?.into_owned());
            }
        }

        // 기록 이벤트는 그 순간 서버가 계산한 값을 담고 있어, 기록을 다 보낸 끝에 지금 스냅샷의 값으로 다시 맞춘다
        let mut sync = JsObject::new();
        sync.set("type", JsValue::str("snapshot_sync"));
        if let Some(view) = entry.view() {
            set(&mut sync, "repository", view.repository());
            set(&mut sync, "checkpoints", view.checkpoints());
            set(&mut sync, "review", view.review());
        }
        events.push(json_out::stringify(&JsValue::Obj(sync)));
        Ok(events)
    }
}

/// 요약·스냅샷의 JSON 글자(`JSON.stringify`)
pub fn to_json(values: &[JsValue]) -> String {
    json_out::stringify(&JsValue::Arr(values.to_vec()))
}

#[cfg(test)]
mod tests {
    use super::json_out::canonical_text;
    use super::*;
    use jangseung_session::SessionRecord;

    fn live(id: &str, project: &str, updated_at: &str, logs: &[&str], history: &[&str]) -> Entry {
        let snapshot = parse_encoded(&format!(r#"{{"id":"{id}","projectId":"{project}","status":"ready","mode":"demo","owner":"dev","services":[],"checkpoints":[1],"repository":{{"b":1}}}}"#)).ok().unwrap();
        let mut record = SessionRecord::new(true);
        for event in history.iter().chain(logs) {
            record.push((*event).to_owned()).unwrap();
        }
        Entry::live(snapshot, record, updated_at.to_owned()).unwrap()
    }

    #[test]
    fn 살아_있는_세션이_먼저이고_같은_시각이면_넣은_순서가_남는다() {
        let mut engine = Engine::new();
        assert!(engine.insert_live(live("a", "p", "2026-01-01", &[], &[])));
        assert!(engine.insert_live(live("b", "p", "2026-01-02", &[], &[])));
        assert!(engine.insert_live(live("c", "p", "2026-01-01", &[], &[])));
        let ids: Vec<String> = engine.list().unwrap().iter().map(|row| row.prop("id").and_then(JsValue::as_str).unwrap().to_owned()).collect();
        assert_eq!(ids, ["b", "a", "c"]);
    }

    #[test]
    fn 같은_id는_넣지_않는다() {
        let mut engine = Engine::new();
        assert!(engine.insert_live(live("a", "p", "2026-01-01", &[], &[])));
        assert!(!engine.insert_live(live("a", "p", "2026-01-02", &[], &[])));
        assert_eq!(engine.len(), 1);
    }

    #[test]
    fn 살아_있는_세션의_되감기는_기록_다음에_로그를_보내고_끝에_스냅샷을_맞춘다() {
        let mut engine = Engine::new();
        engine.insert_live(live("a", "p", "2026-01-01", &[r#"{"type":"log","text":"로그"}"#], &[r#"{"type":"notice","n":1}"#, r#"{"type":"notice","n":2}"#]));
        let events = engine.replay("a").unwrap();
        let types: Vec<String> = events.iter().map(|text| canonical_text(text).unwrap()).collect();
        assert_eq!(types.len(), 5);
        assert!(types[0].contains(r#""type":"snapshot""#));
        assert!(types[1].contains(r#""n":1"#) && types[2].contains(r#""n":2"#));
        assert!(types[3].contains(r#""type":"log""#));
        assert_eq!(types[4], r#"{"checkpoints":[1],"repository":{"b":1},"type":"snapshot_sync"}"#);
        assert_eq!(engine.replay("없다"), Err(ReplayError::NotFound));
    }

    #[test]
    fn limit은_유한하고_0보다_클_때만_쓴다() {
        let mut engine = Engine::new();
        for n in 0..25 {
            assert!(engine.insert_live(live(&format!("s{n:02}"), "p", &format!("2026-01-{:02}", n + 1), &[], &[])));
        }
        let count = |limit: Option<&str>| engine.list_recent(ListQuery { project_id: Some("p"), limit }).unwrap().len();
        assert_eq!(count(None), 20);
        assert_eq!(count(Some("3")), 3);
        assert_eq!(count(Some("2.9")), 2);
        assert_eq!(count(Some("0")), 20);
        assert_eq!(count(Some("-1")), 20);
        assert_eq!(count(Some("abc")), 20);
        assert_eq!(count(Some("Infinity")), 20);
        assert_eq!(count(Some("1e1")), 10);
        assert_eq!(count(Some("1000")), 25);
        // 프로젝트 id가 빈 글자면 거르지 않는다
        assert_eq!(engine.list_recent(ListQuery { project_id: Some(""), limit: Some("1") }).unwrap().len(), 25);
        assert_eq!(engine.list_recent(ListQuery { project_id: Some("other"), limit: None }).unwrap().len(), 0);
    }
}
