//! 체크포인트 저장소의 훅 세트(`checkpoint_remote::Hook`, H6a-1, ADR-297). 옛 TS `CheckpointStore`가 받는 콜백(`excludedFiles`·`backupIdentity`·`findSecrets`·`redact`·`onCommitted`)의 Rust 쪽이다.
//! 되돌리기(`discard`·`restore`·`restoreRememberedHead`)와 체크포인트 저장(`commit`·`commitPaths`)이 같은 세트를 쓴다(H6a·H6d). 어디에도 잇지 않았다.
//!
//! 막는 쪽/여는 쪽: 모르는 `op`는 답하지 않는다(`None` = 콜백 실패 = 그 뒤 단계를 하지 않는다, 막는 쪽). 시크릿 훅(`findSecrets`·`redact`)은 **시크릿을 쥐지 않는 세션에서만** 빈 답을 낸다:
//! 이 엔진의 켜기 거름이 시크릿 선언 프로젝트와 시크릿 값을 넣어 만든 샌드박스를 거절하므로(`screen_project`·`LiveBoot::screen`) 이 엔진의 세션에는 가릴 값이 없다.
//! 그래도 값을 넣어 만든 세션이면 "없다"고 답하지 않고 답하지 않는다(빈 목록으로 읽으면 시크릿이 체크포인트에 들어간다).
//! 백업 id(`backupId`): `<ISO 시각에서 콜론과 점을 하이픈으로 바꾼 글자>-<순번 36진수 4자리>`. 순번은 세션마다 하나씩 늘고, 사전순이 생성 순서와 같다(같은 밀리초에 둘을 만들어도 겹치지 않는다).
//! 시계가 거꾸로 가도 앞 id보다 앞서지 않게 앞 시각 아래로는 내려가지 않는다. 순번이 4자리를 넘으면(36^4개) 사전순이 깨지므로 id를 만들지 않고 실패한다.

use std::sync::{Arc, Mutex, PoisonError};

use jangseung_io::checkpoint_remote::Hook;
use serde_json::{json, Value};

use super::cleanup::iso_now;
use super::workdir::excluded_hook;

/// 커밋이 만들어진 직후 부르는 콜백(`onCommitted(sha)`). 실패하면(`Err`) 그 뒤 단계를 하지 않는다
pub type OnCommitted = Arc<dyn Fn(&str) -> Result<(), String> + Send + Sync>;

const SEQUENCE_LIMIT: u64 = 36 * 36 * 36 * 36;

/// 시계: ISO 시각 글자(`YYYY-MM-DDTHH:MM:SS.mmmZ`)를 돌려준다. 시험이 갈아 끼운다
type Clock = Arc<dyn Fn() -> String + Send + Sync>;

/// 백업 id와 만든 시각을 정한다(`backupSequence`·`backupId`·`new Date().toISOString()`)
pub struct BackupIds {
    clock: Clock,
    /// (마지막으로 쓴 시각, 순번). 시각 읽기와 순번 올리기를 한 잠금에서 해 두 호출의 순서가 id의 순서와 같다
    last: Mutex<(String, u64)>,
}

impl BackupIds {
    pub fn new() -> Self {
        Self::with_clock(Arc::new(iso_now))
    }

    pub fn with_clock(clock: Clock) -> Self {
        BackupIds { clock, last: Mutex::new((String::new(), 0)) }
    }

    /// (id, 만든 시각)
    pub fn next(&self) -> Result<(String, String), String> {
        let mut last = self.last.lock().unwrap_or_else(PoisonError::into_inner);
        let now = (self.clock)();
        let stamp = if now.as_str() < last.0.as_str() { last.0.clone() } else { now };
        let sequence = last.1 + 1;
        if sequence >= SEQUENCE_LIMIT {
            return Err("백업 id의 순번이 4자리를 넘어 사전순을 보장할 수 없습니다".to_owned());
        }
        *last = (stamp.clone(), sequence);
        Ok((format!("{}-{}", stamp.replace([':', '.'], "-"), base36_padded(sequence)), stamp))
    }
}

impl Default for BackupIds {
    fn default() -> Self {
        Self::new()
    }
}

fn base36_padded(mut value: u64) -> String {
    const DIGITS: &[u8; 36] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut out = Vec::new();
    while value > 0 {
        out.push(DIGITS[usize::try_from(value % 36).unwrap_or(0)]);
        value /= 36;
    }
    while out.len() < 4 {
        out.push(b'0');
    }
    out.reverse();
    String::from_utf8(out).unwrap_or_default()
}

/// 시크릿 찾기의 규칙: 시크릿을 쥐지 않는 세션만 "없음"(빈 목록)으로 답한다. 쥔 세션이면 모른다(`None`). 훅 세트와 게이트 효과(`gate_effects`)가 **같은 규칙**을 쓴다
pub(super) fn find_secrets_rule(has_secrets: bool) -> Option<Vec<String>> {
    (!has_secrets).then(Vec::new)
}

/// 가림의 규칙: 시크릿을 쥐지 않는 세션만 원문 그대로 돌려준다(가릴 값이 없다). 쥔 세션이면 모른다(`None`)
pub(super) fn redact_rule(has_secrets: bool, text: &str) -> Option<String> {
    (!has_secrets).then(|| text.to_owned())
}

/// 훅 세트. `has_secrets`가 참이면 시크릿 훅은 답하지 않는다
pub fn checkpoint_hook(ids: Arc<BackupIds>, has_secrets: bool, on_committed: Option<OnCommitted>) -> Hook {
    let excluded = excluded_hook();
    Arc::new(move |request: String| {
        let (ids, excluded, on_committed) = (ids.clone(), excluded.clone(), on_committed.clone());
        Box::pin(async move {
            let parsed: Value = serde_json::from_str(&request).ok()?;
            match parsed.get("op").and_then(Value::as_str)? {
                "excludedFiles" => excluded(request).await,
                "backupIdentity" => {
                    let (id, created_at) = ids.next().ok()?;
                    Some(json!({ "ok": true, "id": id, "createdAt": created_at }).to_string())
                }
                // 이 세션은 시크릿을 쥐지 않는다. 쥔 세션이면 모른다
                "findSecrets" => {
                    let secrets = find_secrets_rule(has_secrets)?;
                    Some(json!({ "ok": true, "secrets": secrets }).to_string())
                }
                "redact" => {
                    let text = parsed.get("text").and_then(Value::as_str)?;
                    let text = redact_rule(has_secrets, text)?;
                    Some(json!({ "ok": true, "text": text }).to_string())
                }
                "onCommitted" => {
                    let sha = parsed.get("sha").and_then(Value::as_str)?;
                    let callback = on_committed.as_ref()?;
                    callback(sha).ok()?;
                    Some(json!({ "ok": true }).to_string())
                }
                _ => None,
            }
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixed(stamps: &[&str]) -> BackupIds {
        let list: Vec<String> = stamps.iter().map(|text| (*text).to_owned()).collect();
        let at = std::sync::atomic::AtomicUsize::new(0);
        BackupIds::with_clock(Arc::new(move || list[at.fetch_add(1, std::sync::atomic::Ordering::SeqCst).min(list.len() - 1)].clone()))
    }

    async fn ask(hook: &Hook, request: Value) -> Option<Value> {
        hook(request.to_string()).await.map(|text| serde_json::from_str(&text).unwrap())
    }

    #[test]
    fn 백업_id는_시각과_36진수_순번_네_자리이고_created_at은_같은_시각이다() {
        let ids = fixed(&["2026-12-05T01:02:03.456Z"]);
        assert_eq!(ids.next().unwrap(), ("2026-12-05T01-02-03-456Z-0001".to_owned(), "2026-12-05T01:02:03.456Z".to_owned()));
        assert_eq!(base36_padded(35), "000z");
        assert_eq!(base36_padded(36), "0010");
        assert_eq!(base36_padded(36 * 36 * 36 * 36 - 1), "zzzz");
    }

    #[test]
    fn 같은_밀리초에_만들어도_겹치지_않고_사전순이_생성_순서다() {
        let ids = fixed(&["2026-12-05T01:02:03.456Z"]);
        let made: Vec<String> = (0..80).map(|_| ids.next().unwrap().0).collect();
        let mut sorted = made.clone();
        sorted.sort();
        sorted.dedup();
        assert_eq!(sorted, made, "겹치거나 사전순이 생성 순서와 다르다");
    }

    #[test]
    fn 시계가_거꾸로_가도_앞_id보다_앞서지_않는다() {
        let ids = fixed(&["2026-12-05T01:02:03.456Z", "2026-12-05T01:02:03.400Z", "2026-12-05T01:02:04.000Z"]);
        let made: Vec<String> = (0..3).map(|_| ids.next().unwrap().0).collect();
        assert!(made.windows(2).all(|pair| pair[0] < pair[1]), "{made:?}");
        assert!(made[1].starts_with("2026-12-05T01-02-03-456Z"), "{made:?}");
    }

    #[test]
    fn 순번이_네_자리를_넘으면_id를_만들지_않는다() {
        let ids = fixed(&["2026-12-05T01:02:03.456Z"]);
        ids.last.lock().unwrap().1 = SEQUENCE_LIMIT - 2;
        assert!(ids.next().is_ok());
        assert!(ids.next().is_err());
    }

    #[tokio::test]
    async fn 훅_세트는_백업_id와_시크릿_없음과_원문_그대로의_가림과_커밋_콜백에_답한다() {
        let committed: Arc<Mutex<Vec<String>>> = Arc::default();
        let sink = committed.clone();
        let on: OnCommitted = Arc::new(move |sha| {
            sink.lock().unwrap().push(sha.to_owned());
            Ok(())
        });
        let hook = checkpoint_hook(Arc::new(fixed(&["2026-12-05T01:02:03.456Z"])), false, Some(on));
        assert_eq!(ask(&hook, json!({ "op": "backupIdentity" })).await.unwrap(), json!({ "ok": true, "id": "2026-12-05T01-02-03-456Z-0001", "createdAt": "2026-12-05T01:02:03.456Z" }));
        assert_eq!(ask(&hook, json!({ "op": "findSecrets", "text": "아무 글" })).await.unwrap(), json!({ "ok": true, "secrets": [] }));
        assert_eq!(ask(&hook, json!({ "op": "redact", "text": "diff 본문" })).await.unwrap(), json!({ "ok": true, "text": "diff 본문" }));
        assert_eq!(ask(&hook, json!({ "op": "onCommitted", "sha": "abc" })).await.unwrap(), json!({ "ok": true }));
        assert_eq!(*committed.lock().unwrap(), vec!["abc".to_owned()]);
    }

    #[tokio::test]
    async fn 모르는_요청과_모양이_틀린_요청에는_답하지_않는다() {
        let hook = checkpoint_hook(Arc::new(BackupIds::new()), false, None);
        for request in [json!({ "op": "nope" }), json!({}), json!({ "op": "redact" }), json!({ "op": "onCommitted", "sha": "abc" }), json!({ "op": "onCommitted" })] {
            assert!(ask(&hook, request.clone()).await.is_none(), "{request}");
        }
        assert!(hook("not json".to_owned()).await.is_none());
    }

    #[tokio::test]
    async fn 커밋_콜백이_실패하면_답하지_않는다() {
        let on: OnCommitted = Arc::new(|_| Err("저장 못 함".to_owned()));
        let hook = checkpoint_hook(Arc::new(BackupIds::new()), false, Some(on));
        assert!(ask(&hook, json!({ "op": "onCommitted", "sha": "abc" })).await.is_none());
    }

    /// 시크릿 값을 쥔 세션이면 "시크릿 없음"으로 읽히지 않게 답하지 않는다
    #[tokio::test]
    async fn 시크릿을_쥔_세션이면_시크릿_훅은_답하지_않는다() {
        let hook = checkpoint_hook(Arc::new(BackupIds::new()), true, None);
        assert!(ask(&hook, json!({ "op": "findSecrets", "text": "x" })).await.is_none());
        assert!(ask(&hook, json!({ "op": "redact", "text": "x" })).await.is_none());
        assert!(ask(&hook, json!({ "op": "backupIdentity" })).await.is_some());
    }

    #[tokio::test]
    async fn 생성_파일_목록은_기존_제공자가_답한다() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("studio.yaml"), "version: 1\n").unwrap();
        let hook = checkpoint_hook(Arc::new(BackupIds::new()), false, None);
        let answer = ask(&hook, json!({ "op": "excludedFiles", "projectRoot": dir.path().to_str().unwrap() })).await.unwrap();
        assert_eq!(answer["ok"], true);
        assert!(answer["files"].is_array());
    }
}
