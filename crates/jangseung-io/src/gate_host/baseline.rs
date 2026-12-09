//! 변경 전 기준 라벨(`declaredBaseline`, H6c-2b, ADR-315). 옛 TS는 `packages/agent/src/test-baseline.ts`의 `runAtBaseline`과 `gate-check.ts`의 `baselineLabel`이다.
//!
//! **이 라벨은 피드백 글에만 쓴다.** 통과·실패 판정, 재시도 횟수, 게이트 결과는 이 값을 읽지 않는다(`gate_declared::run_baseline`이 글 한 줄로만 바꾼다).
//! 그래도 열린 쪽으로 틀리지 않게 쓴다: `before`("변경 전에도 실패")는 아래 셋을 **모두** 만족할 때뿐이고, 나머지는 모두 `unknown`이다.
//! 1. 표준 출력이 정확히 `BASELINE_READY_MARK\n`로 시작한다(스크립트가 변경 전 나무를 다 만들고 시험을 시작하기 직전에 찍는다. 없으면 시험이 돈 것이 아니다)
//! 2. 종료 코드가 수이고 0이 아니다(0이면 `now`, 코드가 없으면 `unknown`)
//! 3. 종료 코드가 126·127이 아니다(셸이 명령을 찾지 못했거나 실행하지 못한 것: 변경 전에 그 시험 파일이 없었을 수 있다)
//!
//! 호출부별 막는 쪽/여는 쪽:
//! - 재료(`baseline_snapshot`)를 못 읽음·취소·상한 초과·모르는 사유: **여는 쪽에서 막는다** — 전부 `unknown`이다(`before`로 추정하는 길이 없다). 재료의 상한(파일 200·256KiB)은 재료를 만든 쪽이 이미 보지만 여기서 한 번 더 본다.
//! - 컨테이너 안 실행(`exec_with_input`): 효과 오류 `platform`, 시간 초과 `timeout`, 취소 `aborted`, 표시 없음·126·127·종료 코드 없음 `setup-failed`. 모두 `unknown`이다.
//! - 효과를 꽂지 않음: 재료 `no-baseline`(TS가 기준 출처가 없을 때와 같다), 실행 `platform`. 판정이 아니라 글이라 `check()`를 닫지 않는다(모두 `unknown`).
//!
//! 입력 꼴과 셸 스크립트는 TS와 바이트까지 같아야 한다(차등 벡터가 TS 상수를 기록해 견준다).

use std::time::Duration;

use base64::Engine as _;

use crate::checkpoint_changes::{BaselineFile, BaselineReason, BaselineSnapshot, MAX_BASELINE_BYTES, MAX_BASELINE_FILES};

use super::{lock, Core, HookRun};

/// 스크립트가 변경 전 나무를 다 만들고 시험을 시작하기 직전에 찍는 표시. 이 표시가 없으면 시험이 돈 것이 아니다
pub const BASELINE_READY_MARK: &str = "__B_STUDIO_BASELINE_READY__";

/// 이 종료 코드는 셸이 명령을 찾지 못했거나 실행하지 못한 것이다. 변경 전에 그 명령(시험 파일)이 없었을 수 있어 "변경 전에도 실패"로 읽지 않는다
const NOT_RUNNABLE_CODES: [i32; 2] = [126, 127];

/// 컨테이너 안에서 도는 셸 스크립트(`sh -c`의 인자, 시험 명령은 그 뒤 인자 배열로 넘기고 셸 문자열에 잇지 않는다). TS `BASELINE_SCRIPT`와 **바이트까지 같다**.
/// 표준 입력은 줄마다 `W|D <x|-> <경로 base64> <내용 base64>`다. 작업 폴더(`pwd`)를 `mktemp -d` 폴더로 복사하고(`cp -a`), 바뀐 파일만 복사본에서 기준의 내용으로 되돌린 뒤 거기서 시험 명령을 돈다.
/// 복사본 밖을 쓰지 못하게 닫는 자리: 경로가 절대 경로·`..`·빈 값이면 중단, 경로의 상위 폴더 중 링크가 있으면 중단, 쓰기 전에 그 이름을 먼저 지운다(`rm -f`). 정리는 `mktemp`가 만든 폴더 하나만 `rm -rf`한다
pub const BASELINE_SCRIPT: &str = r##"set -u
W=$(pwd -P) || exit 70
B=$(mktemp -d "${TMPDIR:-/tmp}/b-studio-baseline.XXXXXX") || exit 70
[ -n "$B" ] && [ -d "$B" ] || exit 70
trap 'rm -rf "$B"' EXIT
trap 'exit 143' HUP INT TERM
case "$B/" in "$W"/*) exit 72;; esac
cp -a "$W/." "$B/" || exit 71
cd "$B" || exit 70
while IFS=" " read -r op mode p c; do
  [ -n "$op" ] || continue
  rel=$(printf %s "$p" | base64 -d) || exit 73
  case "$rel" in ""|/*|..|../*|*/..|*/../*) exit 73;; esac
  d=$(dirname "./$rel")
  while [ "$d" != "." ] && [ "$d" != "/" ]; do
    [ -L "$d" ] && exit 74
    d=$(dirname "$d")
  done
  f="./$rel"
  [ -d "$f" ] && [ ! -L "$f" ] && exit 75
  rm -f "$f" || exit 75
  if [ "$op" = W ]; then
    mkdir -p "$(dirname "$f")" || exit 75
    printf %s "$c" | base64 -d > "$f" || exit 75
    if [ "$mode" = x ]; then chmod 755 "$f" || exit 75; else chmod 644 "$f" || exit 75; fi
  fi
done
printf '%s\n' __B_STUDIO_BASELINE_READY__
"$@"
rc=$?
exit "$rc""##;

/// 표준 입력으로 보낼 글. 파일마다 한 줄: 기준에 없던 파일은 `D - <경로 base64> `(끝의 공백까지), 있던 파일은 `W <x|-> <경로 base64> <내용 base64>`다(TS `baselineInput`)
pub fn baseline_input(files: &[BaselineFile]) -> String {
    let b64 = |bytes: &[u8]| base64::engine::general_purpose::STANDARD.encode(bytes);
    files
        .iter()
        .map(|file| match &file.content {
            None => format!("D - {} \n", b64(file.path.as_bytes())),
            Some(content) => format!("W {} {} {}\n", if file.executable { 'x' } else { '-' }, b64(file.path.as_bytes()), b64(content)),
        })
        .collect()
}

/// 변경 전 기준 라벨 하나. `Before`·`Now`만 이 검사 안에서 기억한다(`unknown`은 다음에 다시 해 본다)
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum BaselineLabel {
    Before,
    Now,
    Unknown(BaselineReason),
}

/// 시험이 실제로 돈 뒤의 결과를 라벨로 읽는다. 표시·종료 코드의 조건은 모듈 머리말과 같다
fn label_of_run(stdout: &str, exit_code: Option<i32>) -> BaselineLabel {
    // 시험이 돌기 전에 멈췄으면(복사·되돌리기 실패, 셸·base64 없음 등) 표시가 없다. 그 종료 코드는 시험의 것이 아니다
    let marked = stdout.strip_prefix(BASELINE_READY_MARK).is_some_and(|rest| rest.starts_with('\n'));
    match exit_code {
        _ if !marked => BaselineLabel::Unknown(BaselineReason::SetupFailed),
        Some(0) => BaselineLabel::Now,
        Some(code) if !NOT_RUNNABLE_CODES.contains(&code) => BaselineLabel::Before,
        _ => BaselineLabel::Unknown(BaselineReason::SetupFailed),
    }
}

/// 재료의 상한을 다시 본다(재료를 만든 쪽이 이미 본 값이지만 효과가 다른 규칙으로 읽어 왔을 수 있다). 넘으면 변경 전 나무를 만들지 않는다
fn within_limits(files: &[BaselineFile]) -> bool {
    files.len() <= MAX_BASELINE_FILES && files.iter().try_fold(0usize, |bytes, file| bytes.checked_add(file.content.as_ref().map_or(0, Vec::len))).is_some_and(|bytes| bytes <= MAX_BASELINE_BYTES)
}

impl HookRun {
    /// 같은 검사 안에서 같은 시험은 한 번만 돌린다(재시도마다 다시 돌리지 않는다). `unknown`은 담지 않는다 — 다음 시도에 다시 해 본다
    pub(super) async fn baseline_label_cached(&self, service: &str, command: &[String]) -> BaselineLabel {
        let key = (service.to_owned(), command.to_vec());
        if let Some(found) = lock(&self.baselines).get(&key) {
            return *found;
        }
        let found = self.core.baseline_label(service, command).await;
        if !matches!(found, BaselineLabel::Unknown(_)) {
            lock(&self.baselines).insert(key, found);
        }
        found
    }
}

impl BaselineLabel {
    /// 콜백 응답의 `label`·`reason` 쌍(TS `BaselineLabel`)
    pub(super) fn answer(self) -> Vec<(&'static str, jangseung_guard::js_json::JsValue)> {
        use jangseung_guard::js_json::JsValue;
        match self {
            BaselineLabel::Before => vec![("label", JsValue::str("before"))],
            BaselineLabel::Now => vec![("label", JsValue::str("now"))],
            BaselineLabel::Unknown(reason) => vec![("label", JsValue::str("unknown")), ("reason", JsValue::str(reason.as_str()))],
        }
    }
}

impl Core {
    /// 선언한 시험 하나의 변경 전 기준 라벨. 던지지 않고(`Err` 없음) 어떤 실패도 `Unknown`이다
    pub(super) async fn baseline_label(&self, service: &str, command: &[String]) -> BaselineLabel {
        if command.is_empty() {
            return BaselineLabel::Unknown(BaselineReason::SetupFailed);
        }
        let snapshot = match self.guarded(|| self.effects.baseline_snapshot()).await {
            Err(_) => return BaselineLabel::Unknown(BaselineReason::Aborted),
            Ok(Err(failure)) if failure.missing => return BaselineLabel::Unknown(BaselineReason::NoBaseline),
            Ok(Err(_)) => return BaselineLabel::Unknown(BaselineReason::SetupFailed),
            Ok(Ok(snapshot)) => snapshot,
        };
        let files = match snapshot {
            BaselineSnapshot::Unknown(reason) => return BaselineLabel::Unknown(reason),
            BaselineSnapshot::Ok(files) => files,
        };
        if !within_limits(&files) {
            return BaselineLabel::Unknown(BaselineReason::TooLarge);
        }
        let ms = self.options.test_timeout_ms;
        if !ms.is_finite() || ms <= 0.0 {
            return BaselineLabel::Unknown(BaselineReason::SetupFailed);
        }
        let limit = Duration::from_secs_f64(ms / 1000.0);
        let mut argv = vec!["sh".to_owned(), "-c".to_owned(), BASELINE_SCRIPT.to_owned(), "sh".to_owned()];
        argv.extend(command.iter().cloned());
        let input = baseline_input(&files);
        match self.guarded(|| tokio::time::timeout(limit, self.effects.exec_with_input(service.to_owned(), argv, input))).await {
            Err(_) => BaselineLabel::Unknown(BaselineReason::Aborted),
            Ok(Err(_elapsed)) => BaselineLabel::Unknown(BaselineReason::Timeout),
            Ok(Ok(Err(_failure))) => BaselineLabel::Unknown(BaselineReason::Platform),
            Ok(Ok(Ok(done))) => label_of_run(&done.stdout, done.exit_code),
        }
    }
}
