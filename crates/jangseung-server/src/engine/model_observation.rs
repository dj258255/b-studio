//! 터미널 실행의 모델 관측 기록(H6a-4a, ADR-300, #1664). `apps/studio/lib/server/sessions.ts`의 `recordTerminalObservation`·`cliModelOverride`와 `model-observations.ts`(관측 파일)를 옮겼다.
//! **어디에도 잇지 않았다**: 닫기 조립(H6a-4b)이 `record_terminal_observation`을 부른다. 지금은 시험이 직접 부른다.
//!
//! 관측 파일은 라우터(`jangseung_guard::model_router::aggregate_model_stats`)가 읽어 모델별 통과율·시간으로 모은다. 그래서 이 기록은 **다음 모델 선택의 입력**이다. 틀린 기록은 다음 선택을 틀리게 한다.
//!
//! # 막는 쪽/여는 쪽 (함수마다)
//! 관측 기록은 라우팅 표의 입력이라 **여는 쪽**이다(통과 기록을 하나 더하면 그 모델이 더 뽑힌다). 그래서 조건을 넓히지 않고, 모르는 값이면 기록하지 않는다.
//! - `observation_for`: **여는 쪽**. 세 조건이 모두 맞을 때만 기록 대상이다(게이트까지 간 실행 / `done`→통과, `failed`이고 `platformFailure` 없음→실패, 그 밖(취소·오류·샌드박스 쪽 실패)은 기록하지 않는다 / 세션에 정한 모델이 있다).
//!   텔레메트리의 모델 이름·토큰·비용은 쓰지 않는다: 세션 안의 CLI가 보내는 값이라 꾸며 보내면 모든 프로젝트가 읽는 관측에 거짓 근거가 쌓인다(커밋 보안 검토).
//! - `cli_model_override`: **여는 쪽**(모델 id를 인정하는 칸). 비었거나 `local-cli`로 시작하면 없다. 모르는 모양은 없다.
//! - `observations_path`: **여는 쪽**(쓸 곳을 정한다). 환경이 가리키는 곳을 정하지 못하면(빈 값·상대 경로·HOME 없음) 기록하지 않는다. Node는 빈 값이면 작업 폴더로, 상대 경로면 Node의 작업 폴더(`apps/studio`) 기준으로 읽는다.
//! - `read_observations`: **막는 쪽**(읽지 못한 값으로 덮어쓰지 않는다). 유효하지 않은 항목은 거르고(`valid`), 모르는 입력(정규 파일이 아님·상한 초과·읽기 오류)은 `Err`라 기록을 건너뛴다.
//! - `record_observation`: **여는 쪽**. 값이 유효할 때만 쓴다(`latencyMs`가 유한한 0 이상의 수, `costUsd`가 있으면 같은 조건).
//!
//! # 쓰기 방식 (Node와 같다)
//! 폴더를 만들고(0700) → 이전 항목을 읽어 거르고 → 새 항목을 더해 마지막 5000개만 남기고 → 임시 파일(0600)에 쓴 뒤 → 이름을 바꾼다. 글자는 `JSON.stringify(list, null, 2)`와 같다(끝 줄바꿈 없음).
//! Node와 다른 점(모두 더 좁다): ① 임시 파일을 `create_new`(O_EXCL)로 만들어 이미 있는 임시 이름(링크 포함)을 따라가지 않는다(Node는 `<파일>.<pid>.tmp`를 열어 쓴다: 그 이름이 링크면 링크 너머에 쓴다).
//! ② 관측 파일이 정규 파일이 아니거나(폴더·FIFO·장치) 상한(`MAX_READ_BYTES`)을 넘으면 읽지 않고 기록하지 않는다(Node는 통째로 읽는다: FIFO면 멈추고, 아주 큰 파일은 메모리를 쓴다. **상한은 읽기 전에 본다**).
//! ③ 환경이 가리키는 곳이 빈 값·상대 경로면 기록하지 않는다(위). ④ 한 프로세스 안의 동시 기록은 잠금으로 한 줄로 세운다(Node는 한 스레드라 같은 효과). 프로세스 사이의 동시 쓰기는 Node와 같이 막지 않는다: 읽고-쓰기 사이에 다른 프로세스가 쓰면 한쪽이 덮인다.
//!
//! # 링크를 만났을 때 무엇을 덮나
//! - 관측 파일 자리가 **링크**: 읽기는 링크를 따라간다(Node와 같다. 같은 파일을 읽는 라우터가 같은 값을 보아야 한다). 쓰기는 임시 파일을 같은 폴더에 새로 만들어 **그 자리를 바꾼다**(`rename`은 링크 자체를 갈아 끼운다) —
//!   링크 너머의 파일은 덮이지 않고 링크가 정규 파일로 바뀐다(Node와 같다). 시험의 링크 decoy가 이것을 본다.
//! - 폴더가 링크: 폴더 만들기·임시 파일 만들기가 링크를 따라가 그 너머 폴더 안에 쓴다(Node와 같다. 환경이 가리킨 경로의 한 갈래라 더 좁히지 않았다).
//!
//! # 끝내 쓰지 못하면
//! 던지지 않고 `eprintln!`로 남긴다(Node의 `console.error`). 이미 닫힌 실행의 결과를 바꾸지 않는다. 조용히 삼키지 않는다.
//! 파일 IO가 동기라 비동기 실행기 안에서는 `spawn_blocking`으로 부른다(부르는 쪽, H6a-4b).

use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};

use jangseung_guard::js;
use jangseung_guard::js_json::{self, object, JsValue};
use jangseung_guard::node_path;
use jangseung_session::json_text::parse_encoded;
use jangseung_session::store::{write_file_atomic, TempName};

use super::json_out::write_str;
use crate::auth::{home_dir, Env};

/// 파일에 남기는 항목 수의 상한(`LIMIT`)
pub const LIMIT: usize = 5_000;
/// 읽기 전에 보는 파일 크기의 상한. 5000개 항목은 수백 KB다. 이보다 크면 모르는 파일이라 읽지도 쓰지도 않는다
pub const MAX_READ_BYTES: u64 = 8 * 1024 * 1024;
/// 환경에서 파일 위치를 정하는 이름(`JANGSEUNG_MODEL_OBSERVATIONS_FILE`)
pub const ENV_FILE: &str = "JANGSEUNG_MODEL_OBSERVATIONS_FILE";

/// 한 번의 실측(`ModelObservation`). `costUsd`는 터미널 실행이 채우지 않는다(CLI가 보낸 값은 쓰지 않는다)
#[derive(Clone, Debug, PartialEq)]
pub struct Observation {
    pub model_id: String,
    pub passed: bool,
    pub latency_ms: f64,
    pub cost_usd: Option<f64>,
}

/// 프로세스 안의 차례. 읽고-쓰기가 겹쳐 항목을 잃지 않게 한다
fn in_process() -> std::sync::MutexGuard<'static, ()> {
    static LOCK: Mutex<()> = Mutex::new(());
    LOCK.lock().unwrap_or_else(PoisonError::into_inner)
}

/// `cliModelOverride(modelId)`: CLI 러너에 넘길 모델. 레인 세션은 고른 모델을 `snapshot.modelId`에 담는다. 앞뒤를 자르고, 비었거나 `local-cli`로 시작하면(계획의 기록용 id) 없다
pub fn cli_model_override(model_id: Option<&str>) -> Option<String> {
    let value = js::trim(model_id?);
    (!value.is_empty() && !value.starts_with("local-cli")).then(|| value.to_owned())
}

/// 닫힌 실행이 관측에 남길 값. `recordTerminalObservation`의 조건 셋을 그대로 옮겼다
/// - `gate_reached`: 게이트까지 간 실행만(`run.terminal.gate !== undefined`). 답만 한 턴과 읽기만 요청은 품질을 말하지 않는다
/// - `status`: `done`은 통과, `failed`는 `platform_failure`가 없을 때만 실패. 그 밖(`cancelled`·`error`·`awaiting_input`)과 샌드박스 쪽 실패는 모델 품질과 무관해 남기지 않는다. `platform_failure`는 **빈 글도 없는 것**(Node의 참/거짓)
/// - `model_id`: 세션에 정한 모델(`snapshot.modelId`)을 `cli_model_override`로 걸러서
pub fn observation_for(gate_reached: bool, status: &str, platform_failure: Option<&str>, model_id: Option<&str>, latency_ms: f64) -> Option<Observation> {
    if !gate_reached {
        return None;
    }
    let passed = match status {
        "done" => true,
        "failed" if platform_failure.is_none_or(str::is_empty) => false,
        _ => return None,
    };
    let model_id = cli_model_override(model_id)?;
    Some(Observation { model_id, passed, latency_ms, cost_usd: None })
}

/// 관측 파일의 위치(`filePath()`): `JANGSEUNG_MODEL_OBSERVATIONS_FILE` 또는 `$HOME/.cache/{jangseung|b-studio}/model-observations.json`(자리 고르기는 `jangseung_guard::data_dir`). 빈 값·상대 경로·HOME 없음은 정하지 못한 것이라 `Err`다(위)
pub fn observations_path(env: &Env) -> Result<PathBuf, String> {
    let raw = match env.get(ENV_FILE) {
        Some(file) => file.to_owned(),
        None => {
            let home = home_dir(env).ok_or_else(|| "모델 실측 파일의 위치를 정하지 못했습니다(HOME을 읽지 못했습니다)".to_owned())?;
            jangseung_guard::data_dir::pick_cache(&home, "model-observations.json")
        }
    };
    if raw.is_empty() || !node_path::is_absolute(&raw) {
        return Err(format!("모델 실측 파일이 절대 경로가 아니어서 정하지 못했습니다: {raw}"));
    }
    Ok(PathBuf::from(node_path::resolve("/", &[&raw])))
}

fn finite_non_negative(value: Option<&JsValue>) -> bool {
    matches!(value, Some(JsValue::Num(number)) if number.is_finite() && *number >= 0.0)
}

/// `valid(value)`: 객체이고 `modelId`가 글, `passed`가 참/거짓, `latencyMs`가 유한한 0 이상의 수, `costUsd`는 없거나 같은 조건(`null`은 없는 것이 아니라 틀린 값이다)
fn valid(value: &JsValue) -> bool {
    let JsValue::Obj(_) = value else { return false };
    matches!(value.prop("modelId"), Some(JsValue::Str(_)))
        && matches!(value.prop("passed"), Some(JsValue::Bool(_)))
        && finite_non_negative(value.prop("latencyMs"))
        && value.prop("costUsd").is_none_or(|cost| finite_non_negative(Some(cost)))
}

/// 파일을 읽어 유효한 항목만 마지막 `LIMIT`개(`observations()`). 없는 파일은 비어 있다. JSON이 아니거나 배열이 아니면 Node처럼 비어 있다(로그를 남긴다).
/// 정규 파일이 아니거나 상한을 넘거나 읽지 못하면 `Err`다: 읽지 못한 값 위에 새로 쓰면 이전 기록이 사라진다
pub fn read_observations(path: &Path) -> Result<Vec<JsValue>, String> {
    // 상한과 종류는 열기 전에 본다(FIFO를 열면 멈춘다). 링크는 따라간다(Node와 같다)
    let before = match fs::metadata(path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(format!("모델 실측 파일을 읽지 못했습니다({}): {error}", path.display())),
    };
    if !before.is_file() {
        return Err(format!("모델 실측 파일이 정규 파일이 아닙니다({})", path.display()));
    }
    if before.len() > MAX_READ_BYTES {
        return Err(format!("모델 실측 파일이 읽는 상한({MAX_READ_BYTES}바이트)보다 큽니다({}바이트): {}", before.len(), path.display()));
    }
    let file = File::open(path).map_err(|error| format!("모델 실측 파일을 열지 못했습니다({}): {error}", path.display()))?;
    // 연 뒤에 한 번 더 본다(그 사이 바뀐 것을 거른다). 읽는 양은 상한 + 1까지만이다
    let opened = file.metadata().map_err(|error| format!("모델 실측 파일을 확인하지 못했습니다({}): {error}", path.display()))?;
    if !opened.is_file() || opened.len() > MAX_READ_BYTES {
        return Err(format!("모델 실측 파일이 바뀌었거나 상한을 넘었습니다({})", path.display()));
    }
    let mut bytes = Vec::new();
    file.take(MAX_READ_BYTES + 1).read_to_end(&mut bytes).map_err(|error| format!("모델 실측 파일을 읽지 못했습니다({}): {error}", path.display()))?;
    if bytes.len() as u64 > MAX_READ_BYTES {
        return Err(format!("모델 실측 파일이 읽는 상한({MAX_READ_BYTES}바이트)보다 큽니다: {}", path.display()));
    }
    let text = String::from_utf8_lossy(&bytes);
    let parsed = match parse_encoded(&text) {
        Ok(value) => value,
        Err(error) => {
            let reason = match error {
                jangseung_session::json_text::ReadFail::Invalid => "JSON이 아닙니다",
                jangseung_session::json_text::ReadFail::TooDeep => "너무 깊습니다",
            };
            eprintln!("[b-studio] 모델 실측 기록을 읽지 못했습니다({}): {reason}", path.display());
            return Ok(Vec::new());
        }
    };
    let JsValue::Arr(items) = parsed else { return Ok(Vec::new()) };
    let mut kept: Vec<JsValue> = items.into_iter().filter(valid).collect();
    if kept.len() > LIMIT {
        kept.drain(..kept.len() - LIMIT);
    }
    Ok(kept)
}

fn to_value(observation: &Observation) -> JsValue {
    object(vec![
        ("modelId", Some(JsValue::str(&observation.model_id))),
        ("passed", Some(JsValue::Bool(observation.passed))),
        ("latencyMs", Some(JsValue::Num(observation.latency_ms))),
        ("costUsd", observation.cost_usd.map(JsValue::Num)),
    ])
}

/// 폴더를 0700으로 만든다(이미 있으면 그대로)
fn ensure_dir(dir: &Path) -> Result<(), String> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(dir).map_err(|error| format!("모델 실측 폴더를 만들지 못했습니다({}): {error}", dir.display()))
}

/// `recordObservation(observation)`: 값이 유효하면 이전 항목에 더해 마지막 `LIMIT`개를 임시 파일(0600) → 이름 바꾸기로 쓴다. 유효하지 않으면 쓰지 않고 `Err`
pub fn record_observation(path: &Path, observation: &Observation) -> Result<(), String> {
    let value = to_value(observation);
    if !valid(&value) {
        return Err("모델 실측값이 올바르지 않습니다".to_owned());
    }
    if let Some(dir) = path.parent() {
        ensure_dir(dir)?;
    }
    let _turn = in_process();
    let mut list = read_observations(path)?;
    list.push(value);
    if list.len() > LIMIT {
        list.drain(..list.len() - LIMIT);
    }
    let text = js_json::stringify_indent(&JsValue::Arr(list), 2, &|text: &str| {
        let mut out = String::new();
        write_str(text, &mut out);
        out
    });
    write_file_atomic(path, text.as_bytes(), Some(0o600), TempName::Random)
}

/// 닫힌 터미널 실행의 관측을 남긴다(`recordTerminalObservation`). 남겼으면 `true`. 기록 대상이 아니거나(`observation_for`) 쓰지 못했으면 `false`다.
/// 쓰지 못한 이유는 `eprintln!`로 남기고 던지지 않는다: 관측 파일 오류 때문에 이미 닫힌 실행의 결과를 바꾸지 않는다
pub fn record_terminal_observation(env: &Env, gate_reached: bool, status: &str, platform_failure: Option<&str>, model_id: Option<&str>, latency_ms: f64) -> bool {
    let Some(observation) = observation_for(gate_reached, status, platform_failure, model_id, latency_ms) else { return false };
    match observations_path(env).and_then(|path| record_observation(&path, &observation)) {
        Ok(()) => true,
        Err(error) => {
            eprintln!("[b-studio] 모델 실측 기록을 남기지 못했습니다: {error}");
            false
        }
    }
}

#[cfg(test)]
#[path = "model_observation_tests.rs"]
mod tests;
