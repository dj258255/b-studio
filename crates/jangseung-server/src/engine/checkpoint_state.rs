//! 체크포인트 저장이 쓰는 상태 부품(H6d-1, ADR-320, #1764). `apps/studio/lib/server/sessions.ts`의 `saveCheckpoint`(2141~2200)가 세션에 적는 것 가운데 **커밋 호출이 아닌 것**을 옮겼다:
//! `checkpoint` 이벤트 기록(`snapshot.checkpoints` 앞에 더하기 + `emit`), 게이트를 거친 체크포인트 목록(`gatedCheckpoints`)과 그 저장 파일 본문, 마지막 게이트 검사(`lastGateChecks`),
//! 증거 기준 체크포인트 고르기(`evidenceBaseCheckpoint`·`isEvidenceNeutralCheckpoint`). 저장 중 실행(`savingTerminalRun`)은 `RunSlot::saving_run`이다(`terminal_run.rs`).
//! **어디에도 잇지 않았다.** 시험만 부른다. 커밋을 부르는 저장 본체는 H6d-2, 연결은 H6e다.
//!
//! # 함수를 부르는 자리마다 막는 쪽인가 여는 쪽인가
//! - `gates_checkpoint`(트레일러 조건)·`record_checkpoint`의 게이트 기록: **여는 쪽**. 게이트 기록에 든 체크포인트는 PR 초안이 "게이트를 거쳤다"고 보여 준다. 그래서 Node와 같은 조건(`Workflow-Passed:`로 시작하는
//!   트레일러가 있다)에 **40자리 소문자 16진수 sha일 때만** 적는다(더 좁다. 모양 확인은 `LiveBoot::add_gated_checkpoint` 한 곳이다). 모르는 모양은 적지 않는다.
//! - `read_gated_checkpoints`(저장 파일 읽기): **여는 쪽**. 배열이 아니거나 글자가 아닌 항목, sha 모양이 아닌 글자는 버린다(Node는 글자면 남긴다). 읽지 못하면 빈 목록이다(게이트를 거치지 않은 것으로 본다).
//! - `is_evidence_neutral_checkpoint`·`evidence_base_checkpoint`: **근거를 닫는 쪽과 여는 쪽 사이**. 중립으로 보면 그 체크포인트를 건너뛰어 앞의 테스트 근거를 그대로 쓴다(여는 쪽). 그래서 모르는 모양
//!   (파일 목록이 배열이 아님, 글자가 아닌 항목, 폴더 밖 변경 수가 숫자 0이 아님)은 중립이 아니다(Node는 `files.every`가 던지거나 거절한다). 이름은 **정확히 같은 글자**만 맞춘다(넓게 맞추지 않는다).
//!
//! # Node와 다르게 한 점
//! 1. 게이트 기록에 적는 sha와 저장 파일에서 읽는 sha는 40자리 소문자 16진수여야 한다(Node는 글자면 무엇이든). 어느 체크포인트와도 맞지 않는 글자를 남기지 않는다.
//! 2. `record_checkpoint`는 sha가 없는 체크포인트를 거절하고 아무것도 바꾸지 않는다(Node는 타입이 막는다). 이벤트를 먼저 내고 목록을 바꾼다(같은 표 잠금 아래라 밖에서는 구분되지 않는다): 이벤트를 못 내면 상태가 그대로다.
//! 3. 목록 갱신과 Git 기억 갱신은 `record_checkpoint_with_memory`가 한 표 잠금 안에서 함께 한다(결정 D3, H6d-2b). `record_checkpoint`는 기억을 건드리지 않는 얇은 껍데기다.
//!
//! # 끊기면 무엇이 남나
//! 동기 함수다. 표 잠금 안에서 검증을 끝낸 뒤에만 바꾸므로 어떤 `Err`도 상태를 바꾸지 않는다. 잠금을 쥔 채 기다리지 않는다. 저장 예약은 잠금을 놓은 뒤에 한다(예약이 빠지면 다음 저장이 같은 상태를 쓴다).

use std::sync::Arc;

use jangseung_guard::js_json::{object, JsValue};
use jangseung_guard::requirements::REQUIREMENTS_FILE;
use jangseung_guard::workflow::WORKFLOW_TRAILER;
use jangseung_session::json_text::parse_encoded;
use serde_json::Value;

use super::boot_run::LiveBoot;
use super::cleanup::iso_now;
use super::serve::{locked, Shared};
use super::session_effects::schedule_persist;

/// 이슈 발행 기록(`REQUIREMENT_ISSUES_FILE`, `requirement-issues.ts`). 요구사항 문서와 함께 테스트 근거에 영향을 주지 않는 기록이다
pub const REQUIREMENT_ISSUES_FILE: &str = "docs/requirements.issues.json";

/// 세션이 메모리에 쥐는 저장 상태: 게이트를 거친 체크포인트 sha(`session.gatedCheckpoints`)와 마지막 게이트 검사(`session.lastGateChecks`). `LiveBoot`가 쥔다
#[derive(Default)]
pub(super) struct CheckpointMemory {
    pub(super) gated: Vec<String>,
    pub(super) last_gate_checks: Option<Vec<JsValue>>,
}

/// 40자리 소문자 16진수(git sha1)
pub fn is_sha(text: &str) -> bool {
    text.len() == 40 && text.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

/// `saveCheckpoint`가 `gatedCheckpoints`에 sha를 더하는 조건: `Workflow-Passed:`로 시작하는 트레일러가 하나라도 있다(`trailer.startsWith(`${WORKFLOW_TRAILER}:`)`). 같은 글자 비교다
/// (대소문자·앞 공백·전각 콜론은 맞추지 않는다)
pub fn gates_checkpoint(trailers: &[String]) -> bool {
    trailers.iter().any(|trailer| trailer.strip_prefix(WORKFLOW_TRAILER).is_some_and(|rest| rest.starts_with(':')))
}

/// 저장 파일의 `gatedCheckpoints`를 읽는다(`Array.isArray(data.gatedCheckpoints) ? filter(string) : 없음`). 없거나 배열이 아니면 빈 목록이고 40자리 소문자 16진수가 아닌 항목은 버린다(Node는 글자면 남긴다)
pub fn read_gated_checkpoints(value: Option<&JsValue>) -> Vec<String> {
    match value {
        Some(JsValue::Arr(items)) => items.iter().filter_map(JsValue::as_str).filter(|sha| is_sha(sha)).map(str::to_owned).collect(),
        _ => Vec::new(),
    }
}

/// 문서 체크포인트 표시(`verify: 'docs'`)가 있고 폴더 밖 변경이 없고 바꾼 파일이 하나 이상이며 전부 요구사항 기록인 체크포인트(`isEvidenceNeutralCheckpoint`).
/// 파일 이름은 정확히 같은 글자만 맞춘다. 모르는 모양은 중립이 아니다
pub fn is_evidence_neutral_checkpoint(checkpoint: &JsValue) -> bool {
    if checkpoint.prop("verify").and_then(JsValue::as_str) != Some("docs") {
        return false;
    }
    // `(outsideFiles ?? 0) === 0`: 없거나 null이면 0이고, 숫자 0만 같다(글자 "0"·거짓은 아니다)
    let outside_zero = match checkpoint.prop("outsideFiles") {
        None | Some(JsValue::Null) => true,
        Some(JsValue::Num(count)) => *count == 0.0,
        Some(_) => false,
    };
    if !outside_zero {
        return false;
    }
    match checkpoint.prop("files") {
        Some(JsValue::Arr(files)) => !files.is_empty() && files.iter().all(|file| matches!(file.as_str(), Some(REQUIREMENTS_FILE | REQUIREMENT_ISSUES_FILE))),
        _ => false,
    }
}

/// 세션의 근거 기준 체크포인트(`evidenceBaseCheckpoint`). 입력은 최신순이다. 중립이 아닌 첫 것, 전부 중립이면 가장 오래된 것(마지막), 빈 목록이면 없다
pub fn evidence_base_checkpoint(checkpoints: &[JsValue]) -> Option<&JsValue> {
    checkpoints.iter().find(|checkpoint| !is_evidence_neutral_checkpoint(checkpoint)).or_else(|| checkpoints.last())
}

/// 체크포인트 하나를 세션에 기록한다(`saveCheckpoint`의 `snapshot.checkpoints = [checkpoint, …]` → `gatedCheckpoints` → `emit({ type: 'checkpoint', runId, checkpoint })`). `record_docs_checkpoint`의 일반형이다.
/// `trailers`는 이 체크포인트를 만들 때 서버가 넘긴 트레일러(Node와 같이 체크포인트 값이 아니라 입력에서 읽는다)다. 저장을 예약하고 그 작업을 돌려준다(시험이 끝을 기다린다). 오류면 아무것도 바꾸지 않았다.
/// Git 기억은 건드리지 않는다. 저장 본체는 [`record_checkpoint_with_memory`]를 쓴다
pub fn record_checkpoint(boot: &Arc<LiveBoot>, shared: &Shared, id: &str, run_id: &str, checkpoint: &Value, trailers: &[String]) -> Result<Option<tokio::task::JoinHandle<()>>, String> {
    record_checkpoint_with_memory(boot, shared, id, run_id, checkpoint, trailers, None)
}

/// [`record_checkpoint`]에 **Git 기억 갱신을 한 표 잠금 안에서 함께** 한다(H6d-2b, 결정 D3). Node는 `snapshot.checkpoints =`와 `rememberGit`(그 안의 `headState` await) 사이에 두 기억이 다른 순간을 두었다.
/// 여기서는 목록·게이트 기록·Git 기억·`checkpoint` 이벤트가 같은 잠금 아래서 바뀌고, 읽는 쪽(`commit_session_checkpoint`)도 같은 잠금 아래서 둘을 함께 읽으므로 두 기억이 다른 순간이 밖에 보이지 않는다.
/// `memory`가 있으면 그 `last_checkpoint`는 기록하는 체크포인트의 sha와 **같아야 한다**(다르면 두 기억을 일부러 어긋나게 만드는 호출이라 거절하고 아무것도 바꾸지 않는다). 검증을 모두 끝낸 뒤에만 바꾼다
pub fn record_checkpoint_with_memory(
    boot: &Arc<LiveBoot>,
    shared: &Shared,
    id: &str,
    run_id: &str,
    checkpoint: &Value,
    trailers: &[String],
    memory: Option<jangseung_session::git_realign::Memory>,
) -> Result<Option<tokio::task::JoinHandle<()>>, String> {
    let sha = checkpoint.get("sha").and_then(Value::as_str).filter(|sha| !sha.is_empty()).ok_or_else(|| "체크포인트에 sha가 없습니다".to_owned())?.to_owned();
    if let Some(memory) = &memory {
        if memory.last_checkpoint != sha {
            return Err("기억할 Git의 마지막 체크포인트가 기록하는 체크포인트와 다릅니다".to_owned());
        }
    }
    let value = parse_encoded(&checkpoint.to_string()).map_err(|_| "체크포인트를 읽지 못했습니다".to_owned())?;
    let at = iso_now();
    {
        let mut table = locked(shared);
        let entry = table.entry_mut(id).ok_or_else(|| "세션이 표에 없습니다".to_owned())?;
        let mut list = vec![value.clone()];
        match entry.snapshot().prop("checkpoints") {
            Some(JsValue::Arr(old)) => list.extend(old.iter().cloned()),
            _ => return Err("세션 스냅샷의 checkpoints를 읽지 못했습니다".to_owned()),
        }
        // 검증은 끝났다. 이벤트를 먼저 낸다(못 내면 아무것도 바뀌지 않는다)
        let event = object(vec![("type", Some(JsValue::str("checkpoint"))), ("runId", Some(JsValue::str(run_id))), ("checkpoint", Some(value))]);
        entry.emit_event(&event, at)?;
        let JsValue::Obj(snapshot) = entry.snapshot_mut() else { unreachable!("스냅샷이 객체임은 위에서 읽었다") };
        snapshot.set("checkpoints", JsValue::Arr(list));
        // 게이트 기록(Workflow-Passed)을 남긴 체크포인트만 PR 초안이 게이트 기록으로 읽는다. sha 모양이 아니면 적지 않는다(여는 쪽이라 모르면 적지 않는다)
        // (`add_gated_checkpoint`가 sha 모양을 확인한다: 40자리 소문자 16진수가 아니면 적지 않는다. 확인은 그 한 곳에만 둔다)
        if gates_checkpoint(trailers) {
            boot.add_gated_checkpoint(&sha);
        }
        // 같은 잠금 안에서 Git 기억도 바꾼다(표 → 기억 순서)
        if let Some(memory) = memory {
            boot.set_git_memory(memory);
        }
    }
    Ok(schedule_persist(boot, shared, id))
}
