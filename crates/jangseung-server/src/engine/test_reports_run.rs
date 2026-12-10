//! 체크포인트 뒤 시험 보고 수거의 엔진 쪽 접착(`collectGateTestReportsInBackground`·`collectGateTestReports`, H6d-4, ADR-326). 옛 TS는 `apps/studio/lib/server/sessions.ts`다.
//! 계획(서비스 고르기·수거·기록 적기·"찾지 못함" 항목·사이드카 글·이벤트)은 `jangseung_io::test_report_plan`이다. 이 모듈은 **세션 표와 이어 주고 사이드카 파일을 읽고 쓰고 기다리지 않고 돌린다**.
//!
//! **어디에도 잇지 않았다**: 체크포인트를 남긴 뒤에 부르는 자리는 저장 순서(H6d-2b의 `checkpoint_save.rs`)이고 연결은 뒤 조각이다. 시험이 [`spawn_gate_test_reports`]를 직접 부른다.
//! 수거 명령을 서비스 안에서 돌리는 진짜 효과(`ReportEffects::exec`)도 이 조각에는 없다(시험은 가짜). 서비스 폴더 읽기([`FsServiceFiles`])는 진짜다.
//!
//! # 막는 쪽인가 여는 쪽인가
//! 이 모듈이 부르는 것은 모두 **여는 쪽**(근거를 더한다)이다. 모르는 것은 근거를 더하지 않는 쪽으로 처리한다.
//! - [`spawn_gate_test_reports`]: 서비스 고르기는 **게이트가 쓴 선언(`gate_tests`)과 그 게이트의 검사(`checks`)만** 쓴다. 호출하는 쪽이 `boot.last_gate_checks()`(저장이 통과 때 적는다)와 게이트가 쓴 선언을
//!   같은 순간에 잡아 넘긴다. 지금의 프로젝트 값은 서비스의 폴더·템플릿·`includes`를 읽는 데만 쓴다(`reload_project`가 이미 에이전트가 고친 studio.yaml로 바꿨을 수 있다).
//!   그래서 선언에 없는 서비스는 프로젝트에 있어도 모으지 않는다.
//! - sha는 **저장한 체크포인트의 sha**다(호출하는 쪽이 `evidence_base_checkpoint`로 정해 넘긴다). 시작할 때와 **기록을 적는 순간(표 잠금 안)** 에 지금의 근거 기준 체크포인트가 그 sha인지 본다.
//!   더 새 근거 체크포인트가 생겼으면 읽은 보고서가 새 코드의 것일 수 있어 **버린다**(옛 TS는 옛 sha에 묶어 남겼다). 문서만 바꾼 체크포인트는 근거 기준을 바꾸지 않으므로 버리지 않는다.
//! - 사이드카 쓰기([`write_sidecar`])와 읽기([`read_sidecar`])는 링크를 따라가지 않는다.
//!
//! # Node와 다르게 한 점
//! 1. 더 새 근거 체크포인트가 생기면 수거 결과를 버린다(위). 같은 sha에 묶는 것이 아니라 새 sha의 게이트가 따로 모은다.
//! 2. 수거 실패(실행 오류·시간 초과·잘림·파서 오류)는 알림이다. 옛 TS는 실행 오류를 "찾지 못함" 항목으로 읽었다. 읽을 수 없는 글(`unreadable`)은 항목과 알림을 둘 다 남긴다. 사이드카를 쓰지 못해도 알린다.
//! 3. sha가 40자리 소문자 16진수가 아니면 모으지 않고 알린다(옛 TS는 `sha: undefined`로 항목을 남겼다).
//! 4. 사이드카는 링크이거나 일반 파일이 아니거나 [`MAX_SIDECAR_BYTES`]를 넘으면 읽지 않고(빈 기록으로 시작), 쓸 글이 그 상한을 넘으면 쓰지 않는다. 읽을 수 없는 모양의 항목은 버린다.
//! 5. 쓰기는 한 번에 하나씩 차례로 한다(옛 TS는 겹쳐 쓸 수 있어 늦게 끝난 쓰기가 더 옛 기록을 남길 수 있었다). 쓸 때마다 그 순간의 메모리 기록을 쓴다.
//!
//! # 끊기면 무엇이 남나
//! - 종료 신호: 수거 명령을 버리고 아무것도 적지 않는다(알림도 없다).
//! - 세션이 표에서 사라졌거나 다른 켜기 값으로 바뀌었다: 아무것도 적지 않는다.
//! - 기록을 적은 뒤 파일을 쓰기 전에 끊기면 메모리에만 있다(다음 쓰기가 같이 쓴다). 파일은 임시 파일 + 이름 바꾸기라 반쯤 쓴 파일이 남지 않는다.
//! - 작업이 패닉하면 알림이다(메모리·파일은 적기 전이면 그대로다).
//!
//! 잠금 순서: 세션 표 → 기록 메모리(잎). 파일 쓰기는 표 잠금을 쥐지 않는다(쓰기 잠금 → 기록 메모리 순서).

use std::fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};

use jangseung_guard::js_json::{self, JsObject, JsValue};
use jangseung_io::merge_preview_plan::plain_text;
use jangseung_io::test_report_plan::{apply_outcomes, bump_tests_revision, collect_service_reports, failure_lines, failure_notice, parse_sidecar, services_with_passed_gate_tests, sidecar_text, tests_changed_event, Collection, ReportEffects, ServiceFiles, ServiceOutcome, ServiceTarget, COLLECT_TIMEOUT_MS, MAX_PACKAGE_JSON_BYTES, MAX_SIDECAR_BYTES};
use jangseung_session::store::{write_file_atomic, TempName};

use super::boot_run::LiveBoot;
use super::checkpoint_state::{evidence_base_checkpoint, is_sha};
use super::cleanup::iso_now;
use super::serve::{locked, Shared};
use super::session_effects::{emit_notice, schedule_persist};

/// 사이드카 파일의 위치(`.git/b-studio/test-results.json`, Node와 같다)
pub fn sidecar_path(state_dir: &Path) -> PathBuf {
    state_dir.join(".git").join("b-studio").join("test-results.json")
}

// ───────────────────────── 사이드카 파일 ─────────────────────────

/// 사이드카를 읽는다. 없으면 `Ok(None)`이다. 링크이거나 일반 파일이 아니거나 [`MAX_SIDECAR_BYTES`]를 넘거나(**읽기 전에** 크기를 본다) 글이 읽을 수 없는 모양이면 `Err`다.
/// 열 때 링크를 따라가지 않는다(`O_NOFOLLOW`): 확인한 뒤 바뀐 링크는 열리지 않는다
pub fn read_sidecar(state_dir: &Path) -> Result<Option<JsObject>, String> {
    let file = sidecar_path(state_dir);
    let meta = match fs::symlink_metadata(&file) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("사이드카를 확인하지 못했습니다: {error}")),
    };
    if !meta.file_type().is_file() {
        return Err("사이드카가 일반 파일이 아니라(링크 등) 읽지 않았습니다".to_owned());
    }
    if meta.len() > MAX_SIDECAR_BYTES {
        return Err(format!("사이드카가 {MAX_SIDECAR_BYTES}바이트를 넘어 읽지 않았습니다"));
    }
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    let handle = options.open(&file).map_err(|error| format!("사이드카를 열지 못했습니다: {error}"))?;
    // 확인과 열기 사이에 바뀌었을 수 있으니 열린 파일의 크기를 다시 본다. 읽는 양도 상한까지만이다
    let mut bytes = Vec::new();
    handle.take(MAX_SIDECAR_BYTES + 1).read_to_end(&mut bytes).map_err(|error| format!("사이드카를 읽지 못했습니다: {error}"))?;
    if bytes.len() as u64 > MAX_SIDECAR_BYTES {
        return Err(format!("사이드카가 {MAX_SIDECAR_BYTES}바이트를 넘어 읽지 않았습니다"));
    }
    let text = String::from_utf8(bytes).map_err(|_| "사이드카가 글(UTF-8)이 아닙니다".to_owned())?;
    parse_sidecar(&text).map(Some)
}

/// 경로의 한 칸이 링크이면 `Err`다. 없으면 통과다(만들 자리). 링크를 따라가는 쓰기를 막는다
fn refuse_link(path: &Path) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_symlink() => Err(format!("링크라 쓰지 않았습니다: {}", path.display())),
        Ok(_) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("확인하지 못했습니다({}): {error}", path.display())),
    }
}

/// 사이드카를 쓴다. **링크를 따라가지 않는다**: `.git`·`.git/b-studio`·파일 자리 중 하나라도 링크면 거절하고, 파일 자리가 일반 파일이 아니어도 거절한다. 쓸 글이 [`MAX_SIDECAR_BYTES`]를 넘어도 거절한다
/// (다시 읽지 못하는 파일을 만들지 않는다). 임시 파일은 같은 폴더 안에 새로 만들고(`create_new`) 이름을 바꾼다.
/// 확인과 쓰기 사이에 폴더가 링크로 바뀌는 경쟁은 막지 못한다(`.git`은 컨테이너 밖에서만 쓰는 자리라는 신뢰 경계에 기댄다, ADR-326)
pub fn write_sidecar(state_dir: &Path, text: &str) -> Result<(), String> {
    if text.len() as u64 > MAX_SIDECAR_BYTES {
        return Err(format!("쓸 글이 {MAX_SIDECAR_BYTES}바이트를 넘어 쓰지 않았습니다"));
    }
    let git = state_dir.join(".git");
    let folder = git.join("b-studio");
    let file = sidecar_path(state_dir);
    refuse_link(&git)?;
    refuse_link(&folder)?;
    refuse_link(&file)?;
    if let Ok(meta) = fs::symlink_metadata(&file) {
        if !meta.file_type().is_file() {
            return Err(format!("일반 파일이 아니라 쓰지 않았습니다: {}", file.display()));
        }
    }
    write_file_atomic(&file, text.as_bytes(), None, TempName::Random)
}

// ───────────────────────── 서비스 폴더 읽기 ─────────────────────────

/// 프로젝트 루트 아래 서비스 폴더의 힌트를 진짜 파일에서 읽는다. 서비스 경로는 상대 경로여야 하고 `..`·절대 경로·링크를 거쳐 루트 밖으로 나가면 읽지 않는다(없는 것으로 답한다)
pub struct FsServiceFiles {
    root: PathBuf,
}

impl FsServiceFiles {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        FsServiceFiles { root: root.into() }
    }

    /// 루트 안의 파일 경로. 상대 경로의 모든 칸이 보통 이름이거나 `.`이어야 하고, 풀어 쓴 경로가 루트 안에 있어야 한다. 아니면 `None`이다
    fn inside(&self, service_path: &str, name: &str) -> Option<PathBuf> {
        let relative = Path::new(service_path);
        if relative.components().any(|part| !matches!(part, Component::Normal(_) | Component::CurDir)) || name.contains(['/', '\\']) {
            return None;
        }
        let root = fs::canonicalize(&self.root).ok()?;
        let resolved = fs::canonicalize(self.root.join(relative).join(name)).ok()?;
        resolved.starts_with(&root).then_some(resolved)
    }
}

impl ServiceFiles for FsServiceFiles {
    fn package_json(&self, service_path: &str) -> Option<JsValue> {
        let file = self.inside(service_path, "package.json")?;
        // 풀어 쓴 경로에는 링크가 없다. 일반 파일이고 상한 이하일 때만 읽는다(크기는 읽기 전에 본다)
        let meta = fs::symlink_metadata(&file).ok()?;
        if !meta.file_type().is_file() || meta.len() > MAX_PACKAGE_JSON_BYTES {
            return None;
        }
        let mut bytes = Vec::new();
        fs::File::open(&file).ok()?.take(MAX_PACKAGE_JSON_BYTES + 1).read_to_end(&mut bytes).ok()?;
        if bytes.len() as u64 > MAX_PACKAGE_JSON_BYTES {
            return None;
        }
        js_json::parse(&String::from_utf8(bytes).ok()?).ok()
    }

    fn has_pom_xml(&self, service_path: &str) -> bool {
        self.inside(service_path, "pom.xml").is_some_and(|file| fs::metadata(file).is_ok())
    }

    fn has_file(&self, service_path: &str, name: &str) -> bool {
        self.inside(service_path, name).is_some_and(|file| fs::metadata(file).is_ok())
    }
}

// ───────────────────────── 기록(메모리) ─────────────────────────

#[derive(Default)]
struct Memory {
    loaded: bool,
    results: JsObject,
}

/// 세션이 메모리에 쥐는 시험 결과(`session.testResults`)와 쓰기 차례. `LiveBoot`가 쥔다
#[derive(Default)]
pub struct TestReportsState {
    memory: Mutex<Memory>,
    write: Mutex<()>,
}

impl TestReportsState {
    /// 처음 한 번 사이드카에서 복원한다(`ensureTestResultsLoaded`). 읽지 못하면(깨졌거나 링크이거나 너무 큼) 빈 기록으로 시작하고 이유를 돌려준다(부르는 쪽이 로그에 남긴다)
    pub fn ensure_loaded(&self, state_dir: &Path) -> Option<String> {
        let mut memory = self.memory.lock().unwrap_or_else(PoisonError::into_inner);
        if memory.loaded {
            return None;
        }
        memory.loaded = true;
        match read_sidecar(state_dir) {
            Ok(Some(results)) => {
                memory.results = results;
                None
            }
            Ok(None) => None,
            Err(reason) => Some(reason),
        }
    }

    /// 모은 결과를 적는다(`apply_outcomes`). 바뀌었으면 `true`
    pub fn apply(&self, outcomes: &[(String, ServiceOutcome)], sha: &str, now: &str) -> bool {
        let mut memory = self.memory.lock().unwrap_or_else(PoisonError::into_inner);
        apply_outcomes(&mut memory.results, outcomes, sha, now)
    }

    /// 지금 메모리의 기록(복사)
    pub fn results(&self) -> JsObject {
        self.memory.lock().unwrap_or_else(PoisonError::into_inner).results.clone()
    }

    /// 지금의 기록을 사이드카에 쓴다. 쓰기는 한 번에 하나씩이고 쓸 때마다 그 순간의 기록을 쓴다
    pub fn persist(&self, state_dir: &Path, now: &str) -> Result<(), String> {
        let _turn = self.write.lock().unwrap_or_else(PoisonError::into_inner);
        let text = sidecar_text(&self.results(), now);
        write_sidecar(state_dir, &text)
    }
}

// ───────────────────────── 돌리기 ─────────────────────────

/// 지금 근거 기준 체크포인트의 sha(`evidenceBaseCheckpoint(session.snapshot.checkpoints)?.sha`). 목록을 읽지 못하면 없다
fn evidence_base_sha(snapshot: &JsValue) -> Option<String> {
    let JsValue::Arr(list) = snapshot.prop("checkpoints")? else { return None };
    evidence_base_checkpoint(list)?.prop("sha")?.as_str().map(str::to_owned)
}

/// 프로젝트 값의 managed 항목(`[이름, 서비스]`)을 수거 대상으로 읽는다. 모양을 읽지 못한 항목은 건너뛴다(모으지 않는 쪽). 서비스 상태는 스냅샷에서 읽는다
fn targets_of(project: &JsValue, snapshot: &JsValue) -> Vec<ServiceTarget> {
    let states: Vec<(&str, &str)> = match snapshot.prop("services") {
        Some(JsValue::Arr(services)) => services.iter().filter_map(|service| Some((service.prop("name")?.as_str()?, service.prop("state")?.as_str()?))).collect(),
        _ => Vec::new(),
    };
    let Some(JsValue::Arr(managed)) = project.prop("managed") else { return Vec::new() };
    managed
        .iter()
        .filter_map(|entry| {
            let JsValue::Arr(pair) = entry else { return None };
            let (name, spec) = (pair.first()?.as_str()?, pair.get(1)?);
            let includes = match spec.prop("includes") {
                Some(JsValue::Arr(items)) => items.iter().map(|item| item.as_str().map(str::to_owned)).collect::<Option<Vec<_>>>()?,
                None | Some(JsValue::Null) => Vec::new(),
                Some(_) => return None,
            };
            Some(ServiceTarget {
                name: name.to_owned(),
                path: spec.prop("path")?.as_str()?.to_owned(),
                template: spec.prop("template")?.as_str()?.to_owned(),
                includes,
                state: states.iter().find(|(service, _)| *service == name).map(|(_, state)| (*state).to_owned()),
            })
        })
        .collect()
}

/// 게이트가 남긴 시험 보고를 따로 띄워 모은다(`collectGateTestReportsInBackground`). 바로 돌아온다. 돌려준 작업은 시험이 끝을 기다리는 데만 쓴다.
/// `verified_sha`는 방금 저장한 체크포인트(근거 기준)의 sha, `checks`는 그 게이트의 검사(`boot.last_gate_checks()`), `gate_tests`는 게이트가 쓴 선언(`Verification::gate_tests`)이다.
/// 세 값은 같은 순간에 잡아 넘긴다. 어떤 실패도 세션에 번지지 않는다: 모으지 못했으면 알림이고 체크포인트·결과는 그대로다.
/// 이 함수를 부르는 쪽은 이미 `checkpointed`(체크포인트가 새로 남았다)를 확인했다
pub fn spawn_gate_test_reports(shared: Shared, boot: Arc<LiveBoot>, id: &str, effects: Arc<dyn ReportEffects>, verified_sha: &str, checks: Vec<JsValue>, gate_tests: JsValue) -> tokio::task::JoinHandle<()> {
    spawn_with_timeout(shared, boot, id, effects, verified_sha, checks, gate_tests, COLLECT_TIMEOUT_MS)
}

/// [`spawn_gate_test_reports`]에 수거 명령의 시간 상한(ms)을 정해 준다(시험이 짧게 줄여 쓴다)
#[allow(clippy::too_many_arguments)]
pub fn spawn_with_timeout(shared: Shared, boot: Arc<LiveBoot>, id: &str, effects: Arc<dyn ReportEffects>, verified_sha: &str, checks: Vec<JsValue>, gate_tests: JsValue, timeout_ms: u64) -> tokio::task::JoinHandle<()> {
    let (id, sha) = (id.to_owned(), verified_sha.to_owned());
    tokio::spawn(async move {
        let notify = (shared.clone(), id.clone());
        // 패닉은 가둬 알린다: 근거가 비었는데 아무 말이 없는 쪽이 더 나쁘다
        let work = tokio::spawn(run_once(shared, boot, id, effects, sha, checks, gate_tests, timeout_ms));
        if let Err(error) = work.await {
            let reason = if error.is_panic() { "수거 작업이 중단되었습니다".to_owned() } else { "수거 작업이 취소되었습니다".to_owned() };
            notice(&notify.0, &notify.1, &failure_notice(&[reason]));
        }
    })
}

fn notice(shared: &Shared, id: &str, text: &str) {
    if let Err(reason) = emit_notice(shared, id, text) {
        eprintln!("[b-studio] 세션 {id}의 알림을 기록하지 못했습니다: {reason}");
    }
}

/// 이 세션이 아직 같은 켜기 값으로 살아 있고 지금 근거 기준 체크포인트가 `sha`인가(표 잠금을 쥔 채 부른다)
fn still_current(table: &super::table::Engine, id: &str, boot: &Arc<LiveBoot>, sha: &str) -> bool {
    let Some(entry) = table.get(id) else { return false };
    entry.live_boot().is_some_and(|live| Arc::ptr_eq(&live, boot)) && !boot.is_cancelled() && evidence_base_sha(entry.snapshot()).as_deref() == Some(sha)
}

#[allow(clippy::too_many_arguments)]
async fn run_once(shared: Shared, boot: Arc<LiveBoot>, id: String, effects: Arc<dyn ReportEffects>, sha: String, checks: Vec<JsValue>, gate_tests: JsValue, timeout_ms: u64) {
    if !is_sha(&sha) {
        notice(&shared, &id, &failure_notice(&["저장한 체크포인트의 sha를 알아보지 못해 모으지 않았습니다".to_owned()]));
        return;
    }
    // 시작: 상태가 ready이고 그 체크포인트가 아직 근거 기준일 때만(`snapshot.status !== 'ready'`는 그대로 돌아간다)
    let targets = {
        let table = locked(&shared);
        if !still_current(&table, &id, &boot, &sha) {
            return;
        }
        let Some(entry) = table.get(&id) else { return };
        if entry.snapshot().prop("status").and_then(JsValue::as_str) != Some("ready") {
            return;
        }
        targets_of(&boot.project(), entry.snapshot())
    };
    let JsValue::Arr(tests) = &gate_tests else { return };
    let passed = services_with_passed_gate_tests(tests, &checks);
    if passed.is_empty() {
        return;
    }
    let state_dir = PathBuf::from(boot.state_dir());
    {
        let (boot, dir) = (boot.clone(), state_dir.clone());
        let loaded = tokio::task::spawn_blocking(move || boot.test_reports().ensure_loaded(&dir)).await;
        match loaded {
            Ok(Some(reason)) => eprintln!("[b-studio] 세션 {id}의 시험 결과 파일을 읽지 않고 빈 기록으로 시작합니다: {reason}"),
            Ok(None) => {}
            Err(error) => eprintln!("[b-studio] 세션 {id}의 시험 결과 파일 읽기가 중단되었습니다: {error}"),
        }
    }
    let Collection { outcomes, cancelled } = collect_service_reports(&targets, &passed, effects.as_ref(), boot.stop_signal(), timeout_ms).await;
    if cancelled || boot.is_cancelled() {
        return;
    }
    // 적는 순간: 표 잠금 안에서 다시 확인하고 적는다(그 사이 더 새 근거 체크포인트가 생겼으면 읽은 보고서를 버린다)
    let now = iso_now();
    let applied = {
        let table = locked(&shared);
        if !still_current(&table, &id, &boot, &sha) {
            None
        } else {
            Some(boot.test_reports().apply(&outcomes, &sha, &now))
        }
    };
    let Some(changed) = applied else {
        eprintln!("[b-studio] 세션 {id}의 시험 보고 수거 결과를 버립니다(세션이 멈췄거나 더 새 근거 체크포인트가 생겼습니다)");
        return;
    };
    let mut reasons = failure_lines(&outcomes);
    if changed {
        let (boot_for_write, dir, at) = (boot.clone(), state_dir.clone(), now.clone());
        match tokio::task::spawn_blocking(move || boot_for_write.test_reports().persist(&dir, &at)).await {
            Ok(Ok(())) => {}
            Ok(Err(reason)) => reasons.push(format!("시험 결과 파일을 쓰지 못했습니다: {}", plain_text(&reason))),
            Err(error) => reasons.push(format!("시험 결과 파일 쓰기가 중단되었습니다: {}", plain_text(&error.to_string()))),
        }
        // 이벤트: 번호를 올리고 화면에 알린다(`markTestsChanged`). 세션이 그 사이 사라졌으면 내지 않는다
        let announced = {
            let mut table = locked(&shared);
            match table.entry_mut(&id) {
                Some(entry) if entry.live_boot().is_some_and(|live| Arc::ptr_eq(&live, &boot)) => {
                    let JsValue::Obj(snapshot) = entry.snapshot_mut() else { unreachable!("스냅샷이 객체임은 표가 확인했다") };
                    let revision = bump_tests_revision(snapshot);
                    entry.emit_event(&tests_changed_event(revision), now.clone()).is_ok()
                }
                _ => false,
            }
        };
        if announced {
            let _ = schedule_persist(&boot, &shared, &id);
        }
    }
    if !reasons.is_empty() {
        notice(&shared, &id, &failure_notice(&reasons));
    }
}
