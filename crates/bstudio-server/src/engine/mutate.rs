//! 보관 세션을 바꾸는 라우트(ADR-257, #1520): 이름 바꾸기(`PATCH /api/sessions/:id`), 멈추기(`DELETE /api/sessions/:id`), 지우기(`POST /api/sessions/:id/delete`).
//!
//! 복구로 올린 보관 세션은 이름 바꾸기와 멈추기에 Node도 409(보관 세션) 또는 404(없는 세션)만 답한다: 성공 길(200)이 없다. 지우기만 디스크를 바꾼다.
//! **이 프로세스가 만든 살아 있는 세션**(`POST /api/sessions`, ADR-263)의 이름 바꾸기·멈추기·지우기는 Node가 200(또는 지우기의 409)을 답하는데 이 엔진은 옮기지 않았다:
//! 권한(403)과 이름 바꾸기의 본문 검사(400)까지는 Node와 같고, 그 뒤 **아무것도 바꾸지 않고 501**로 답한다(켜기·멈추기·지우기는 뒤 조각이 옮긴다). 순서와 글은 Node(`app/api/sessions/[id]/**/route.ts`, `lib/server/{access,sessions}.ts`)와 같다.
//!
//! 막는 검사다. 판정마다 "막는 쪽인지 여는 쪽인지"를 적는다.
//! - 권한(`authorize`, `auth::can_manage`): **여는 쪽(허용 목록)**. 사용자 이름이 만든 사람과 정확히 같거나 관리자일 때만, 또는 인증을 끈 모드에서만 연다. 설정을 읽지 못하면 닫는다(501).
//!   이름은 접지 않는다(대소문자·정규화를 가리지 않는다). 글자가 아닌 `owner`는 사용자 이름과 같을 수 없다.
//! - 지우기 판정(`delete_check`)과 지우기(`remove_session_home`): **막는 쪽**. 세션 저장소 바로 아래의 이 세션 폴더(링크·파일이 아님)만 지운다. 지우기 직전에 `remove_session_home`이 다시 확인한다.
//!   저장 파일에서 온 값이 글자가 아니거나(Node의 napi 호출이 던지는 입력) 경로가 UTF-8이 아니면 지우지 않고 501로 답한다. 이 모듈은 `remove_dir_all`을 직접 부르지 않는다.
//! - 신뢰 기록 확인(`trust::check`): **막는 쪽**. 걸리거나 모르면 표에서 빼기 전에 501.
//!
//! 지우기의 순서: 403 → 404 → `delete_check`(409·500) → **신뢰 기록 확인(501)** → 표에서 뺌 → `remove_session_home`(500) → 200 `{"ok":true}`.
//! 표에서 빼는 것이 폴더 지우기보다 앞이라(Node와 같다) 폴더 지우기가 500이면 세션은 표에서 사라지고 폴더는 남는다.
//! 표 전체의 잠금은 파일 작업 동안 들지 않는다. 세션별 잠금(`Entry::session_lock`)은 표에서 빼기부터 폴더 지우기까지 든다: 정리의 늦은 저장(`cleanup::record_sandbox_outcome`)이 지운 폴더를 되살리지 못한다.
use std::path::Path;

use axum::http::header::{HeaderMap, CONTENT_LENGTH};
use axum::response::Response;
use bstudio_guard::js_json::{self, JsValue, LoneParseError};
use bstudio_session::lifecycle::{delete_check, remove_session_home, DeleteInput};
use hyper::body::Bytes;

use super::serve::{error_json, json_body, locked, not_implemented, Shared, NOT_FOUND};
use super::table::{Engine, Entry};
use super::trust::{self, Trust};
use crate::auth::{self, Env, ManagePolicy};

/// 본문 상한 10MB(`DEFAULT_MAX_BODY_BYTES`, `server/app.ts`)
pub const MAX_BODY_BYTES: usize = 10 * 1024 * 1024;

/// 이름 바꾸기(PATCH) 본문을 **파싱하는** 상한: 64KiB. `label`은 1000글자 이하여야 하고, 모두 `\uXXXX`(6바이트)로 적어도 6,000바이트,
/// 서로게이트 쌍으로 적은 이모지(12바이트)여도 12,000바이트다. 글자·키·공백 여유를 두어도 64KiB면 넉넉하다. 이보다 큰 본문은 정상 요청이 아니다.
/// 파서의 `JsObject::set`이 키마다 선형으로 훑어 서로 다른 키가 수십만 개인 본문에서 O(n²)이 되므로(보안 검토 #1521), 넘으면 파싱하지 않고 모른다(501)로 닫는다.
/// 10MB 상한의 413(`MAX_BODY_BYTES`)은 이보다 앞이다
pub const MAX_LABEL_BODY_BYTES: usize = 64 * 1024;

const STOPPED: &str = "중지된 세션입니다. 이어서 작업하면 새 샌드박스를 띄웁니다";
const LABEL_NOT_STRING: &str = "label은 문자열이어야 합니다";

/// 요청 본문 상한을 넘었을 때의 응답(`server/app.ts`)
fn too_large() -> Response {
    error_json(413, "요청 본문이 너무 큽니다")
}

/// `Number(content-length) > limit`: 선언한 길이가 상한을 넘으면 읽지 않는다. 숫자가 아닌 값은 HTTP 계층이 이미 거절했으므로 여기서는 숫자(너무 길어 넘치는 것 포함)만 본다
fn declared_too_large(headers: &HeaderMap) -> bool {
    headers.get_all(CONTENT_LENGTH).iter().any(|value| {
        let digits = value.as_bytes();
        !digits.is_empty() && digits.iter().all(u8::is_ascii_digit) && std::str::from_utf8(digits).ok().and_then(|text| text.parse::<u128>().ok()).is_none_or(|length| length > MAX_BODY_BYTES as u128)
    })
}

/// 본문을 상한까지 읽는다. 선언한 길이는 **읽기 전에** 보고, 읽는 중에도 넘으면 멈춘다(`readBody`, `server/http.ts`). 본문을 쓰지 않는 요청도 Node는 상한까지 읽는다
pub async fn read_body(headers: &HeaderMap, mut body: axum::body::Body) -> Result<Bytes, Response> {
    use http_body_util::BodyExt;
    if declared_too_large(headers) {
        return Err(too_large());
    }
    let mut out: Vec<u8> = Vec::new();
    while let Some(frame) = body.frame().await {
        let frame = frame.map_err(|error| error_json(400, &format!("요청 본문을 읽지 못했습니다: {error}")))?;
        if let Ok(data) = frame.into_data() {
            if out.len() + data.len() > MAX_BODY_BYTES {
                return Err(too_large());
            }
            out.extend_from_slice(&data);
        }
    }
    Ok(Bytes::from(out))
}

/// 세션을 바꾸는 권한(`authorizeSession`): 없는 세션은 그냥 지난다(각 동작이 404로 알린다)
fn authorize(engine: &Engine, id: &str, user: &str, policy: &ManagePolicy) -> Result<(), Response> {
    let Some(entry) = engine.get(id) else { return Ok(()) };
    let owner = entry.view().and_then(|view| view.owner());
    if auth::can_manage(user, owner.and_then(JsValue::as_str), policy) {
        return Ok(());
    }
    let message = match owner {
        // `snapshot.owner ? ... : ...`: 빈 글자·null·없음은 "기록되지 않음"
        Some(value) if value.truthy() => match value.as_str() {
            Some(name) => format!("이 세션은 {name}님이 만들었습니다. 만든 사람이나 관리자만 바꿀 수 있습니다"),
            // 글자가 아닌 만든 사람: JS가 글자로 바꾼 값을 확신할 수 없다
            None => return Err(not_implemented("만든 사람이 글자가 아닌 세션이라 Node와 같은 답을 확신할 수 없어 답하지 않습니다")),
        },
        _ => "만든 사람이 기록되지 않은 세션이라 관리자만 바꿀 수 있습니다".to_owned(),
    };
    Err(error_json(403, &message))
}

/// 이 프로세스가 만든 살아 있는 세션을 바꾸는 요청의 501 글(아무것도 바꾸지 않았다)
const LIVE_NOT_MOVED: &str = "이 프로세스가 만든 세션의 이름 바꾸기·멈추기·지우기는 이 엔진이 아직 옮기지 않아 아무것도 바꾸지 않았습니다";

/// `requireSession(id)`가 던지는 오류: 보관 세션은 409, 없으면 404. 이 프로세스가 만든 살아 있는 세션은 Node가 성공(200)하는 자리라 501이다(바꾸지 않는다)
fn require_session_error(engine: &Engine, id: &str) -> Response {
    match engine.get(id) {
        Some(entry) if entry.is_created_here() => not_implemented(LIVE_NOT_MOVED),
        Some(_) => error_json(409, STOPPED),
        None => error_json(404, NOT_FOUND),
    }
}

/// `DELETE /api/sessions/:id`(`stopSession`)
pub fn stop(shared: &Shared, id: &str, user: &str, policy: &ManagePolicy) -> Response {
    let engine = locked(shared);
    if let Err(response) = authorize(&engine, id, user, policy) {
        return response;
    }
    require_session_error(&engine, id)
}

/// `PATCH /api/sessions/:id`(`patchSchema` → `setSessionLabel`): 권한 → 본문 → 세션. **본문 검사가 세션 찾기보다 앞이다**(없는 id라도 본문이 틀리면 400).
/// 표 전체의 잠금은 권한 판정과 마지막 세션 확인에서만 짧게 든다: 본문 파싱은 잠금 밖의 `spawn_blocking`에서 한다(큰 본문이 표를 막지 않게)
pub async fn rename(shared: &Shared, id: &str, user: &str, policy: &ManagePolicy, body: Bytes) -> Response {
    {
        let engine = locked(shared);
        if let Err(response) = authorize(&engine, id, user, policy) {
            return response;
        }
    }
    let checked = if body.len() > MAX_LABEL_BODY_BYTES {
        Label::Unknown
    } else {
        tokio::task::spawn_blocking(move || label_body(&body)).await.unwrap_or(Label::Unknown)
    };
    match checked {
        Label::Ok => {}
        Label::Bad => return error_json(400, LABEL_NOT_STRING),
        Label::Unknown => return not_implemented("요청 본문을 Node와 같게 읽는다고 확신할 수 없어 답하지 않습니다"),
    }
    // 보관 세션은 길이 검사(`sessionLabelProblem`)보다 먼저 409다(`requireSession`이 앞이다). 본문을 읽는 사이 세션이 지워졌을 수 있어 다시 본다
    require_session_error(&locked(shared), id)
}

enum Label {
    Ok,
    Bad,
    /// 이 읽기와 JS의 읽기가 갈릴 수 있는 본문
    Unknown,
}

/// `z.object({ label: z.string().max(1_000) }).safeParse(await request.json().catch(() => undefined))`.
/// `request.json()`은 UTF-8 BOM을 떼고 잘못된 UTF-8은 U+FFFD로 읽는다. 객체(배열 아님)이고 `label`이 1000글자(코드 포인트) 이하의 글자여야 한다. 그 밖(깨진 JSON·빈 본문 포함)은 모두 같은 400이다
fn label_body(body: &[u8]) -> Label {
    let body = body.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(body);
    let text = String::from_utf8_lossy(body);
    let value = match js_json::parse(&text) {
        Ok(value) => value,
        Err(_) => {
            return match js_json::parse_lone_encoded(&text) {
                Err(LoneParseError::Invalid) => Label::Bad,
                // 이 읽기의 깊이 상한을 넘었거나, 이 읽기는 못 읽지만 JS는 읽는 글(NUL로 시작하는 키): 모른다
                Err(LoneParseError::TooDeep) | Ok(_) => Label::Unknown,
            };
        }
    };
    match value.prop("label") {
        // zod 4의 `max`는 UTF-16 단위가 아니라 유니코드 글자(코드 포인트) 수로 센다(실측: 이모지 1000개 통과, 1001개 거절). 짝 없는 서로게이트는 U+FFFD 하나이고 JS도 하나로 센다
        Some(JsValue::Str(label)) if label.chars().count() <= 1_000 => Label::Ok,
        _ => Label::Bad,
    }
}

/// 지우기 판정에 쓰는 값(표에서 꺼내 둔다: 파일 작업은 표 잠금 밖에서 한다)
struct Plan {
    home: std::path::PathBuf,
    status: String,
    workspace: Option<String>,
    work_dir: String,
    state_dir: Option<String>,
    local: bool,
    /// `snapshot.accountId`가 참(truthy)인가
    has_account: bool,
}

/// `string | null | undefined`만 받는다. 그 밖은 Node의 napi 호출이 던지는 입력이라 모른다
fn optional_text(value: Option<&JsValue>) -> Result<Option<String>, ()> {
    match value {
        None | Some(JsValue::Null) => Ok(None),
        Some(JsValue::Str(text)) => Ok(Some(text.clone())),
        Some(_) => Err(()),
    }
}

fn plan(entry: &Entry) -> Result<Plan, Response> {
    let unknown = || not_implemented("저장된 세션의 상태·경로 값이 글자가 아니어서 Node와 같은 답을 확신할 수 없어 지우지 않았습니다");
    let view = entry.view().ok_or_else(unknown)?;
    let home = entry.home().ok_or_else(unknown)?.to_path_buf();
    let workspace = optional_text(view.workspace()).map_err(|()| unknown())?;
    let state_dir = optional_text(view.get("stateDir")).map_err(|()| unknown())?;
    let work_dir = match view.get("workDir") {
        Some(JsValue::Str(text)) => text.clone(),
        _ => return Err(unknown()),
    };
    let local = workspace.as_deref() == Some("local");
    // `String(snapshot.status)`로 바꿔 읽으면 `["stopped"]`도 "stopped"가 되어 멈춤 검사를 지난다(JS의 `!==`는 지나지 않는다). 글자일 때만 받는다
    let status = match view.status() {
        Some(JsValue::Str(text)) => text.clone(),
        _ => return Err(unknown()),
    };
    Ok(Plan { home, status, workspace, work_dir, state_dir, local, has_account: view.account_id().is_some_and(JsValue::truthy) })
}

/// `POST /api/sessions/:id/delete`(`deleteSession`)
pub async fn delete(shared: &Shared, env: &Env, root: &Path, id: &str, user: &str, policy: &ManagePolicy) -> Response {
    let session_lock = {
        let engine = locked(shared);
        if let Err(response) = authorize(&engine, id, user, policy) {
            return response;
        }
        match engine.get(id) {
            // 살아 있는 세션을 지우거나 멈추는 일은 옮기지 않았다(Node는 멈춰야 지우므로 409로 답할 수 있는 자리라 어느 쪽이든 모른다)
            Some(entry) if entry.is_created_here() => return not_implemented(LIVE_NOT_MOVED),
            Some(entry) => entry.session_lock(),
            None => return error_json(404, NOT_FOUND),
        }
    };
    // 이 세션에 대한 저장(정리의 늦은 저장)과 다른 지우기를 막는다. 표 전체의 잠금이 아니다
    let _session = session_lock.lock_owned().await;
    // 잠금을 기다리는 사이 다른 지우기가 끝났을 수 있다
    let plan = {
        let engine = locked(shared);
        match engine.get(id) {
            Some(entry) => match plan(entry) {
                Ok(plan) => plan,
                Err(response) => return response,
            },
            None => return error_json(404, NOT_FOUND),
        }
    };
    let (Some(root_text), Some(home_text)) = (root.to_str(), plan.home.to_str()) else {
        return not_implemented("세션 폴더 경로가 UTF-8이 아니어서 지우지 않았습니다");
    };
    let (root_text, home_text) = (root_text.to_owned(), home_text.to_owned());

    // 판정과 신뢰 기록 확인은 디스크를 읽는다: 실행 스레드를 막지 않게 따로 돌리고, 표 잠금은 들지 않는다
    let checked = {
        let (env, root, id) = (env.clone(), root_text.clone(), id.to_owned());
        let (home, status, workspace, work_dir, state_dir) = (plan.home.clone(), plan.status.clone(), plan.workspace.clone(), plan.work_dir.clone(), plan.state_dir.clone());
        let (home_text, local, has_account) = (home_text.clone(), plan.local, plan.has_account);
        tokio::task::spawn_blocking(move || {
            let input = DeleteInput { status: &status, workspace: workspace.as_deref(), root: &root, home: &home_text, session_id: &id, work_dir: &work_dir, state_dir: state_dir.as_deref() };
            if let Err(fail) = delete_check(&input) {
                return Err(error_json(fail.status, &fail.message));
            }
            // 신뢰 기록은 폴더가 있을 때 확인해야 실제 경로로 맞출 수 있다(Node도 폴더보다 먼저 한다)
            match trust::check(&env, Path::new(&root), &home, local, has_account) {
                Trust::Clear => Ok(()),
                Trust::Blocked { public, log } => {
                    // 서버의 절대 경로는 응답에 싣지 않고 로그에만 남긴다
                    eprintln!("[b-studio] 세션 {id}를 지우지 않았습니다(claude 설정 파일의 신뢰 기록을 Node와 같게 지울 수 없음): {log}");
                    Err(not_implemented(&format!("claude 설정 파일의 신뢰 기록을 Node와 같게 지울 수 없어 이 세션을 지우지 않았습니다: {public}")))
                }
            }
        })
        .await
    };
    match checked {
        Ok(Ok(())) => {}
        Ok(Err(response)) => return response,
        Err(_) => return not_implemented("세션을 지우기 전 확인 중 오류가 나서 지우지 않았습니다"),
    }

    // 표에서 뺀다(폴더 지우기보다 앞이다: Node와 같다). 세션 잠금을 들고 있어 정리의 늦은 저장이 이 사이에 폴더를 다시 만들지 못한다
    if locked(shared).remove(id).is_none() {
        return error_json(404, NOT_FOUND);
    }
    let user_dir = plan.local.then_some(plan.work_dir.clone());
    let id_owned = id.to_owned();
    let removed = tokio::task::spawn_blocking(move || remove_session_home(&root_text, &home_text, &id_owned, user_dir.as_deref())).await;
    match removed {
        Ok(Ok(())) => json_body(200, "{\"ok\":true}".to_owned()),
        Ok(Err(fail)) => error_json(fail.status, &fail.message),
        Err(_) => error_json(500, "세션 폴더를 지우는 중 오류가 났습니다"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn label(text: &str) -> &'static str {
        match label_body(text.as_bytes()) {
            Label::Ok => "ok",
            Label::Bad => "bad",
            Label::Unknown => "unknown",
        }
    }

    #[test]
    fn 본문은_객체의_label이_천_글자_이하의_글자일_때만_맞다() {
        assert_eq!(label(r#"{"label":"이름"}"#), "ok");
        assert_eq!(label(r#"{"label":""}"#), "ok");
        assert_eq!(label(r#"{"label":"a","extra":1}"#), "ok");
        for bad in ["", "   ", "{", "null", "[]", r#"["label"]"#, r#""label""#, "7", "{}", r#"{"label":1}"#, r#"{"label":null}"#, r#"{"label":["a"]}"#, r#"{"Label":"a"}"#] {
            assert_eq!(label(bad), "bad", "{bad}");
        }
        // 길이는 코드 포인트 수다(zod 4): 이모지도 하나
        let body = |n: usize, unit: &str| format!(r#"{{"label":"{}"}}"#, unit.repeat(n));
        assert_eq!(label(&body(1000, "a")), "ok");
        assert_eq!(label(&body(1001, "a")), "bad");
        assert_eq!(label(&body(1000, "😀")), "ok");
        assert_eq!(label(&body(1001, "😀")), "bad");
        // 결합 문자도 따로 센다
        assert_eq!(label(&body(501, "a\u{301}")), "bad");
        // 같은 키가 두 번이면 마지막 값이다
        assert_eq!(label(r#"{"label":1,"label":"a"}"#), "ok");
        assert_eq!(label(r#"{"label":"a","label":1}"#), "bad");
    }

    #[test]
    fn 본문의_bom은_떼고_잘못된_utf8은_바꿔_읽는다() {
        let mut with_bom = vec![0xEF, 0xBB, 0xBF];
        with_bom.extend_from_slice(br#"{"label":"a"}"#);
        assert!(matches!(label_body(&with_bom), Label::Ok));
        let mut bad_utf8 = br#"{"label":"a"#.to_vec();
        bad_utf8.extend_from_slice(&[0xFF, b'"', b'}']);
        assert!(matches!(label_body(&bad_utf8), Label::Ok));
        // 깊어서 이 읽기가 못 읽는 글은 모른다
        let deep = format!(r#"{{"label":"a","x":{}{}}}"#, "[".repeat(2100), "]".repeat(2100));
        assert!(matches!(label_body(deep.as_bytes()), Label::Unknown));
    }

    #[test]
    fn 선언한_길이가_상한을_넘으면_읽기_전에_걸린다() {
        let headers = |values: &[&str]| {
            let mut map = HeaderMap::new();
            for value in values {
                map.append(CONTENT_LENGTH, value.parse().unwrap());
            }
            map
        };
        assert!(!declared_too_large(&headers(&[])));
        assert!(!declared_too_large(&headers(&["0"])));
        assert!(!declared_too_large(&headers(&["10485760"])));
        assert!(declared_too_large(&headers(&["10485761"])));
        assert!(declared_too_large(&headers(&["99999999999999999999999999999999999999999999"])));
    }

    /// 저장된 `status`가 글자가 아니면(`["stopped"]` 같은 배열) JS의 `!==`는 멈춤 검사를 지나지 않는다. 글자로 바꿔 읽어 지나지 않게 닫는다
    #[test]
    fn 글자가_아닌_status는_지우기_판정에_넣지_않고_닫는다() {
        let entry = |status: &str| {
            let snapshot = js_json::parse(&format!(r#"{{"id":"a","status":{status},"workDir":"/s/p-a","services":[],"checkpoints":[]}}"#)).unwrap();
            Entry::archived("a".to_owned(), std::path::PathBuf::from("/s/p-a"), snapshot, js_json::parse("{}").unwrap(), None, bstudio_session::SessionRecord::new(false))
        };
        assert!(plan(&entry(r#""stopped""#)).is_ok());
        for odd in [r#"["stopped"]"#, "null", "7", "true", r#"{"a":1}"#] {
            let refused = plan(&entry(odd)).err().unwrap_or_else(|| panic!("{odd}는 닫아야 한다"));
            assert_eq!(refused.status().as_u16(), 501, "{odd}");
        }
    }
}
