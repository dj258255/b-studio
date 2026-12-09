//! 검증 게이트(`packages/agent/src/gate.ts`의 `VerificationGate`) 가운데 **상태 필드·접근자·`create`**(H4d, #1618, ADR-286). `--engine rust`에서는 Rust가 이 객체를 소유한다(결정 E1, #1300).
//! `check()`와 `setState` 콜백 구현은 H6의 일이라 옮기지 않았다(H6은 [`Gate::with_state`]로 필드를 쓴다). 바깥 추적기(`outsideChanges`)는 만들지 않는다 — 터미널 길은 게이트에
//! 주지 않고 조립(H4e)이 따로 만든다. **어디에도 잇지 않았다**(시험이 부른다).
//!
//! **`create`의 순서는 gate.ts의 `create`와 같다.** (1) 요구사항 문서 스냅샷(`Workspace::snapshot_read`) → (2) `watch_protected_paths(protected_paths_for(workflow))` →
//! (3) 기준 잡기(`verify_io::run("captureBaselines")`)와 평가 자산 지문(`gate_assets::fingerprint`)을 동시에. 하나라도 `Err`면 `create`가 `Err`이고 게이트를 만들지 않는다.
//! 동시에 도는 둘은 상태를 쓰지 않는다(기준은 값으로 돌려주고 지문은 읽기만 한다). 하나가 실패하면 다른 하나는 버려진다(TS `Promise.all`은 먼저 거절된 것을 올리고 나머지 결과를 버린다 — 같다).
//! 게이트는 둘의 결과를 받은 뒤에야 만들므로 버려진 쪽이 상태를 반쯤 쓰고 남기지 않는다.
//!
//! **Node와 다르게 두는 자리(사용자 결정 F1, ADR-286).**
//!  - 계약(`contract`)을 선언한 서비스가 있으면 `create`가 `Err`(`Contract`)다. TS `captureBaselines`는 그 서비스의 엔드포인트를 읽고 계약을 HTTP로 가져와 기준으로 저장하는데,
//!    이 엔진에는 그 가져오기가 없다. 만들기 거름(H4c)이 세션을 만들 때 먼저 닫지만, 프로젝트 값이 나중에 바뀌어 거름을 비켜 가도 여기서 다시 닫는다(확인하는 쪽과 쓰는 쪽을 같게).
//!    판정 조건은 TS `captureBaselines`가 기준을 잡는 조건 그대로다: `managed` 항목의 `contract`가 JS 진릿값으로 참이고 그 서비스가 `offServices`에 없다(시험이 진짜 TS가
//!    `endpoint`를 부른 사례와 하나씩 견준다). 닫는 쪽이라 이 조건을 넓게 읽어도(예: 꺼 둔 서비스까지) 더 막을 뿐이지만, Node와 어긋나지 않게 같은 조건으로 둔다.
//!    기준을 잡는 `verify_io` 입구는 그대로 부르되 콜백을 **응답하지 않는 것**으로 준다. 위 판정이 놓쳐서 가져오기 요청이 나가도 통과가 아니라 `Err`(`Baseline`)가 된다.
//!  - 평가 자산(`workflow.evaluationAssets`) 선언이 있으면 `Err`(`EvaluationAssets`)다. 지문 자체는 Node와 같은 `gate_assets::fingerprint`가 뜨지만, 이 엔진에는 지문의 앞뒤 단계가 없다
//!    (`syncEvaluationAssetsFromCheckpoint`: 체크포인트 판으로 복사본을 맞추기, 컨테이너의 읽기 전용 마운트). 맞추지 않은 복사본의 지문을 "실행 시작 때 내용"으로 고정하면
//!    Node와 다른 기준으로 통과를 정하게 되므로 선언이 있으면 닫는다. 만들기 거름(`screen_project`)이 같은 선언을 이미 닫는다.
//!  - 모르는 모양의 프로젝트(`spec`·`workflow`·`managed`·`offServices`·보호 경로·평가 자산 목록의 형)는 `Err`(`Project`)다. TS는 던지거나 빈 목록으로 읽는다.
//!
//! **막는 쪽과 여는 쪽.** 여기서 막는 쪽은 `create`의 `Err`다(기준을 못 잡으면 쓰기를 거절한다). 허용 목록으로 쓰이는 곳은 없다. 열린 쪽으로 틀릴 수 있는 입력은 둘이다.
//! `watch_protected_paths`에 준 규칙이 비면 아무것도 고정하지 않으므로, 보호 경로 선언을 읽다 놓치면 열린다 — 그래서 목록의 모양이 어긋나면 비움이 아니라 `Err`로 닫는다.
//! 둘째로 `contract` 판정이 참을 거짓으로 읽으면 기준 없이 통과한다 — 그래서 JS 진릿값(`JsValue::truthy`)을 그대로 쓰고 시험이 TS와 견준다.
//!
//! **`allow_check_changes`(결정 F4)**는 `create`에서 아무것도 바꾸지 않는다(TS도 `#reviewDeclaredChecks`·`#testChanges`가 `check()` 안에서만 읽는다). 옵션으로 받아 H6이 읽게 둔다.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use jangseung_guard::gate_assets as ga;
use jangseung_guard::js_json::{self, JsValue};
use jangseung_guard::requirements::REQUIREMENTS_FILE;
use jangseung_guard::spec_load::SPEC_FILE;
use jangseung_guard::workflow::protected_paths_for;

use crate::gate_assets;
use crate::verify_io;
use crate::workspace_state::Workspace;

/// 만들기를 거절한 갈래. 글을 갈라 읽지 않게 구조로 둔다
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GateCreateKind {
    /// 프로젝트 값의 모양을 알 수 없다
    Project,
    /// 계약을 선언한 서비스가 있다(결정 F1)
    Contract,
    /// 평가 자산 선언이 있다
    EvaluationAssets,
    /// 작업 공간이 요구사항 문서를 고정하지 못했다
    Workspace,
    /// 기준을 잡지 못했다
    Baseline,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GateCreateError {
    pub kind: GateCreateKind,
    pub message: String,
}

impl GateCreateError {
    fn new(kind: GateCreateKind, message: impl Into<String>) -> Self {
        Self { kind, message: message.into() }
    }
}

impl std::fmt::Display for GateCreateError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for GateCreateError {}

/// TS `GateOptions` 가운데 상태·`create`가 쓰는 것. 샌드박스·이벤트·취소·가져오기는 H6이 호스트로 더한다
pub struct GateOptions {
    /// `LoadedProject`(JSON). `root`·`spec.workflow`·`managed`·`offServices`를 읽는다
    pub project: JsValue,
    pub workspace: Arc<Workspace>,
    pub allow_breaking: bool,
    pub max_verify_attempts: u32,
    /// 사용자가 이 요청에서 확인 선언 변경을 허용했다(결정 F4, ADR-164). `create`는 읽지 않는다
    pub allow_check_changes: bool,
    /// 검증 범위 `light`(재시작·준비 판정·계약만)
    pub light: bool,
    /// 에이전트 없이 처음부터 다시 확인한다(`recheck: true`)
    pub recheck: bool,
}

/// 가장 최근 `check()`의 결과 갈래(TS `GateOutcome['kind']`)
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    Pass,
    Retry,
    Exhausted,
}

/// 게이트의 가변 상태. TS의 공개 필드와 `#` 필드 가운데 `check()`가 바꾸는 것이다. H6의 `setState` 콜백이 [`Gate::with_state`]로 쓴다.
/// 집합(`Set`)은 넣은 순서를 지키는 목록이다
#[derive(Debug, Clone)]
pub struct GateState {
    pub attempts: u32,
    /// 재시도 상한. 처음에는 `max_verify_attempts`이고 승격이 새 예산을 주면 커진다
    pub max_attempts: u32,
    pub platform_failure: Option<String>,
    /// 마지막 검증 보고서(`VerificationReport`, JSON)
    pub report: Option<JsValue>,
    /// 마지막 검증의 화면 확인·테스트·리뷰 결과(`WorkflowCheck[]`, JSON)
    pub checks: Vec<JsValue>,
    pub passed_stages: Vec<String>,
    pub skipped_stages: Vec<String>,
    pub verified: bool,
    pub last_outcome: Option<Outcome>,
    pub passed_at_turn_limit: bool,
    pub verified_version: u64,
    pub failed_services: Vec<String>,
    pub page_steps: HashMap<String, Vec<JsValue>>,
    pub page_blocked: HashMap<String, Vec<String>>,
    pub page_load_ms: HashMap<String, f64>,
    pub page_warnings: HashMap<String, Vec<String>>,
    /// 이번 검증에 쓰는 프로젝트(처음에는 실행을 시작할 때의 것)
    pub project: JsValue,
    pub unadopted_change: Option<String>,
}

/// 만든 직후 바깥에 보이는 필드(TS 공개 필드). `check()`가 돌지 않았으면 모두 처음 값이다
#[derive(Debug, Clone)]
pub struct GateSnapshot {
    pub attempts: u32,
    pub platform_failure: Option<String>,
    pub report: Option<JsValue>,
    pub checks: Vec<JsValue>,
    pub passed_stages: Vec<String>,
    pub skipped_stages: Vec<String>,
    pub verified: bool,
    pub last_outcome: Option<Outcome>,
    pub passed_at_turn_limit: bool,
}

pub struct Gate {
    options: GateOptions,
    /// 기준을 잡은 서비스의 이름. 계약 기준을 옮기지 않았으므로 언제나 비어 있다(결정 F1). TS의 `#baselines`
    baselines: Vec<String>,
    /// 실행을 시작할 때의 평가 자산 선언(고정한다, ADR-175). 선언이 있으면 만들지 못하므로 언제나 비어 있다
    evaluation_assets: Vec<String>,
    evaluation_asset_baseline: ga::Baseline,
    state: Mutex<GateState>,
}

/// `create`가 프로젝트 값에서 읽는 것
struct ProjectView {
    root: String,
    protected_paths: Vec<String>,
    evaluation_assets: Vec<String>,
    /// `managed`의 (이름, 계약 선언 여부). 계약 선언 여부는 JS 진릿값이다(TS `Boolean(service.contract)`)
    managed: Vec<(String, bool)>,
    /// `offServices`. `None`은 선언 없음(TS `null`)
    off_services: Option<Vec<String>>,
}

fn project_error(message: impl Into<String>) -> GateCreateError {
    GateCreateError::new(GateCreateKind::Project, message)
}

/// 목록이 없거나 `null`이면 빈 목록, 배열이면 문자열만, 그 밖의 모양은 모르는 것이다(닫는 쪽)
fn optional_strings(value: Option<&JsValue>, what: &str) -> Result<Vec<String>, GateCreateError> {
    match value {
        None | Some(JsValue::Null) => Ok(Vec::new()),
        Some(JsValue::Arr(items)) => items.iter().map(|item| item.as_str().map(str::to_owned).ok_or_else(|| project_error(format!("{what}에 문자열이 아닌 항목이 있습니다")))).collect(),
        Some(_) => Err(project_error(format!("{what}의 모양을 알 수 없습니다"))),
    }
}

fn read_project(project: &JsValue) -> Result<ProjectView, GateCreateError> {
    if !matches!(project, JsValue::Obj(_)) {
        return Err(project_error("프로젝트 값의 모양을 알 수 없습니다"));
    }
    let Some(root) = project.prop("root").and_then(JsValue::as_str) else {
        return Err(project_error("프로젝트 root를 읽을 수 없습니다"));
    };
    let spec = project.prop("spec");
    if !matches!(spec, Some(JsValue::Obj(_))) {
        return Err(project_error("studio.yaml 값의 모양을 알 수 없습니다"));
    }
    let workflow = spec.and_then(|spec| spec.prop("workflow"));
    let (protected_paths, evaluation_assets) = match workflow {
        None | Some(JsValue::Null) => (Vec::new(), Vec::new()),
        Some(workflow @ JsValue::Obj(_)) => (optional_strings(workflow.prop("protectedPaths"), "protectedPaths")?, optional_strings(workflow.prop("evaluationAssets"), "evaluationAssets")?),
        Some(_) => return Err(project_error("workflow 선언의 모양을 알 수 없습니다")),
    };
    let Some(JsValue::Arr(entries)) = project.prop("managed") else {
        return Err(project_error("managed 서비스 목록의 모양을 알 수 없습니다"));
    };
    let mut managed = Vec::with_capacity(entries.len());
    for entry in entries {
        match entry {
            JsValue::Arr(pair) if pair.len() == 2 && matches!(pair[1], JsValue::Obj(_)) => {
                let Some(name) = pair[0].as_str() else {
                    return Err(project_error("managed 서비스 이름을 읽을 수 없습니다"));
                };
                managed.push((name.to_owned(), pair[1].prop("contract").is_some_and(JsValue::truthy)));
            }
            _ => return Err(project_error("managed 항목의 모양을 알 수 없습니다")),
        }
    }
    let off_services = match project.prop("offServices") {
        None | Some(JsValue::Null) => None,
        other => Some(optional_strings(other, "offServices")?),
    };
    Ok(ProjectView { root: root.to_owned(), protected_paths, evaluation_assets, managed, off_services })
}

impl ProjectView {
    fn is_off(&self, name: &str) -> bool {
        self.off_services.as_ref().is_some_and(|off| off.iter().any(|candidate| candidate == name))
    }

    /// TS `captureBaselines`가 계약 기준을 잡는 서비스(계약 선언이 있고 꺼 두지 않았다)
    fn contract_services(&self) -> Vec<&str> {
        self.managed.iter().filter(|(name, has_contract)| *has_contract && !self.is_off(name)).map(|(name, _)| name.as_str()).collect()
    }
}

/// `verify_io`의 `captureBaselines` 입력(TS `verifyInput(sandbox, project, [])`과 같은 모양)
fn baseline_input(view: &ProjectView) -> String {
    let managed: Vec<JsValue> = view.managed.iter().map(|(name, has)| js_json::object(vec![("name", Some(JsValue::str(name.clone()))), ("hasContract", Some(JsValue::Bool(*has)))])).collect();
    let off = match &view.off_services {
        None => JsValue::Null,
        Some(off) => JsValue::Arr(off.iter().map(|name| JsValue::str(name.clone())).collect()),
    };
    js_json::to_native(&js_json::object(vec![
        ("root", Some(JsValue::str(view.root.clone()))),
        ("files", Some(JsValue::Arr(Vec::new()))),
        ("offServices", Some(off)),
        ("managed", Some(JsValue::Arr(managed))),
        ("specFile", Some(JsValue::str(SPEC_FILE))),
        ("composeChanged", Some(JsValue::Bool(false))),
        ("hasEnsureInfra", Some(JsValue::Bool(false))),
    ]))
}

/// 계약 기준을 잡는다. 이 엔진에는 가져오기 콜백이 없으므로 콜백을 응답하지 않는 것으로 준다: 가져와야 하는 서비스가 있으면 통과가 아니라 `Err`다.
/// 잡은 서비스 이름을 돌려준다(성공하면 언제나 비어 있다)
async fn capture_baselines(view: &ProjectView) -> Result<Vec<String>, GateCreateError> {
    let hook: verify_io::Hook = Arc::new(|_request| Box::pin(async { None }));
    let answer = verify_io::run("captureBaselines", &baseline_input(view), Some(hook)).await;
    let failed = |reason: &str| GateCreateError::new(GateCreateKind::Baseline, format!("기준을 잡지 못했습니다: {reason}"));
    let parsed = js_json::parse_native(&answer).map_err(|_| failed("응답을 읽을 수 없습니다"))?;
    if !matches!(parsed.prop("ok"), Some(JsValue::Bool(true))) {
        return Err(failed("계약 기준을 가져올 수 없습니다"));
    }
    match parsed.prop("value") {
        Some(JsValue::Arr(names)) if names.is_empty() => Ok(Vec::new()),
        _ => Err(failed("이 엔진은 계약 기준을 잡지 않습니다")),
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    // 상태는 한 필드씩 바뀌므로 잠금을 쥔 채 패닉해도 중간 상태가 없다. 독을 무시하고 이어 간다
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Gate {
    /// 계약 비교 기준은 모델이 파일을 바꾸기 전에 잡아야 한다(TS `VerificationGate.create`). 순서는 모듈 머리말을 본다
    pub async fn create(options: GateOptions) -> Result<Gate, GateCreateError> {
        // 모양 검사와 거절은 작업 공간을 건드리기 전에 한다: 닫는 사례가 작업 공간에 아무것도 남기지 않는다
        let view = read_project(&options.project)?;
        let contract_services = view.contract_services();
        if !contract_services.is_empty() {
            return Err(GateCreateError::new(GateCreateKind::Contract, format!("계약을 선언한 서비스가 있어 이 엔진은 검증 기준을 잡지 못합니다: {}", contract_services.join(", "))));
        }
        if !view.evaluation_assets.is_empty() {
            return Err(GateCreateError::new(GateCreateKind::EvaluationAssets, "평가 자산 선언이 있어 이 엔진은 검증 기준을 잡지 못합니다"));
        }
        // 1) 요구사항 문서의 실행 전 모습을 고정한다(러너가 이미 실행을 시작했다면 그 값이 유지된다)
        options.workspace.snapshot_read(REQUIREMENTS_FILE).map_err(|error| GateCreateError::new(GateCreateKind::Workspace, error.to_string()))?;
        // 2) 보호 경로 파일은 이 실행에서 처음 쓰기 직전에 내용을 고정한다(`pin_before_write`). 규칙이 비면 아무것도 고정하지 않는다
        options.workspace.watch_protected_paths(protected_paths_for(&view.protected_paths, &view.evaluation_assets));
        // 3) 기준과 평가 자산 지문을 동시에. 하나라도 실패하면 만들지 않는다(둘 다 상태를 쓰지 않는다)
        let assets = view.evaluation_assets.clone();
        let root = view.root.clone();
        let (baselines, evaluation_asset_baseline) = tokio::try_join!(capture_baselines(&view), async move { Ok::<_, GateCreateError>(gate_assets::fingerprint(&root, &assets).await) })?;
        let state = GateState {
            attempts: 0,
            max_attempts: options.max_verify_attempts,
            platform_failure: None,
            report: None,
            checks: Vec::new(),
            passed_stages: Vec::new(),
            skipped_stages: Vec::new(),
            verified: false,
            last_outcome: None,
            passed_at_turn_limit: false,
            verified_version: 0,
            failed_services: Vec::new(),
            page_steps: HashMap::new(),
            page_blocked: HashMap::new(),
            page_load_ms: HashMap::new(),
            page_warnings: HashMap::new(),
            project: options.project.clone(),
            unadopted_change: None,
        };
        Ok(Gate { options, baselines, evaluation_assets: view.evaluation_assets, evaluation_asset_baseline, state: Mutex::new(state) })
    }

    pub fn workspace(&self) -> &Arc<Workspace> {
        &self.options.workspace
    }

    pub fn options(&self) -> &GateOptions {
        &self.options
    }

    pub fn baselines(&self) -> &[String] {
        &self.baselines
    }

    pub fn evaluation_assets(&self) -> &[String] {
        &self.evaluation_assets
    }

    pub fn evaluation_asset_baseline(&self) -> &ga::Baseline {
        &self.evaluation_asset_baseline
    }

    pub fn attempts(&self) -> u32 {
        lock(&self.state).attempts
    }

    pub fn max_attempts(&self) -> u32 {
        lock(&self.state).max_attempts
    }

    /// 다음 시도가 가능한가(`attempts < max_attempts`, TS `grantRetryBudget(0)`의 반환값과 같다)
    pub fn can_retry(&self) -> bool {
        let state = lock(&self.state);
        state.attempts < state.max_attempts
    }

    pub fn verified(&self) -> bool {
        lock(&self.state).verified
    }

    pub fn platform_failure(&self) -> Option<String> {
        lock(&self.state).platform_failure.clone()
    }

    pub fn last_outcome(&self) -> Option<Outcome> {
        lock(&self.state).last_outcome
    }

    pub fn snapshot(&self) -> GateSnapshot {
        let state = lock(&self.state);
        GateSnapshot {
            attempts: state.attempts,
            platform_failure: state.platform_failure.clone(),
            report: state.report.clone(),
            checks: state.checks.clone(),
            passed_stages: state.passed_stages.clone(),
            skipped_stages: state.skipped_stages.clone(),
            verified: state.verified,
            last_outcome: state.last_outcome,
            passed_at_turn_limit: state.passed_at_turn_limit,
        }
    }

    /// H6의 `setState` 콜백이 상태를 쓰는 자리. 클로저 안에서 기다리거나 이 게이트의 다른 접근자를 부르지 않는다(같은 잠금이다)
    #[allow(dead_code)] // H6이 쓴다
    pub(crate) fn with_state<R>(&self, f: impl FnOnce(&mut GateState) -> R) -> R {
        f(&mut lock(&self.state))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn view(managed: Vec<(&str, bool)>, off: Option<Vec<&str>>) -> ProjectView {
        ProjectView {
            root: "/nonexistent-root".to_owned(),
            protected_paths: Vec::new(),
            evaluation_assets: Vec::new(),
            managed: managed.into_iter().map(|(name, has)| (name.to_owned(), has)).collect(),
            off_services: off.map(|off| off.into_iter().map(str::to_owned).collect()),
        }
    }

    /// 앞의 판정(`contract_services`)이 계약 선언을 놓쳐 가져오기 요청이 나가면 통과가 아니라 `Err(Baseline)`이다(응답하지 않는 콜백)
    #[tokio::test]
    async fn 계약_가져오기가_나가면_기준_잡기가_실패한다() {
        let error = capture_baselines(&view(vec![("api", true)], None)).await.unwrap_err();
        assert_eq!(error.kind, GateCreateKind::Baseline);
    }

    #[tokio::test]
    async fn 계약이_없거나_꺼_둔_서비스만_있으면_잡을_기준이_없다() {
        assert_eq!(capture_baselines(&view(vec![("web", false)], None)).await.unwrap(), Vec::<String>::new());
        assert_eq!(capture_baselines(&view(vec![("api", true)], Some(vec!["api"]))).await.unwrap(), Vec::<String>::new());
        assert_eq!(capture_baselines(&view(vec![], None)).await.unwrap(), Vec::<String>::new());
    }

    #[test]
    fn 계약_판정은_꺼_둔_서비스만_뺀다() {
        let v = view(vec![("api", true), ("web", false), ("billing", true)], Some(vec!["api"]));
        assert_eq!(v.contract_services(), vec!["billing"]);
        assert_eq!(view(vec![("api", true)], Some(vec![])).contract_services(), vec!["api"]);
    }

    /// H6의 `setState` 콜백이 쓰는 자리: 쓴 값을 접근자와 `snapshot`이 같게 본다. 처음 프로젝트 값(`options`)은 상태의 `project`가 바뀌어도 그대로다
    #[tokio::test]
    async fn with_state가_쓴_값을_접근자가_본다() {
        let tmp = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(tmp.path()).unwrap();
        let project = js_json::parse_native(&format!(r#"{{"root":{:?},"spec":{{}},"managed":[]}}"#, root.to_string_lossy())).unwrap();
        let options = GateOptions { project: project.clone(), workspace: Arc::new(Workspace::new(&root)), allow_breaking: false, max_verify_attempts: 2, allow_check_changes: true, light: false, recheck: false };
        let gate = Gate::create(options).await.unwrap();
        assert!(gate.options().allow_check_changes);
        gate.with_state(|state| {
            state.attempts = 2;
            state.verified = true;
            state.platform_failure = Some("도커".to_owned());
            state.last_outcome = Some(Outcome::Exhausted);
            state.passed_stages.push("review".to_owned());
            state.report = Some(JsValue::Bool(true));
            state.project = JsValue::Null;
        });
        assert_eq!((gate.attempts(), gate.verified(), gate.can_retry()), (2, true, false));
        assert_eq!(gate.platform_failure().as_deref(), Some("도커"));
        assert_eq!(gate.last_outcome(), Some(Outcome::Exhausted));
        let snapshot = gate.snapshot();
        assert_eq!(snapshot.passed_stages, vec!["review".to_owned()]);
        assert!(snapshot.report.is_some() && snapshot.verified);
        assert_eq!(gate.options().project, project);
    }
}
