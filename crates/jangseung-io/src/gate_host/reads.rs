//! 게이트 호스트의 판정 읽기 콜백 다섯(H6c-1b, ADR-311): `reviewDeclared`·`requirementRecords`·`reviewChecks`·`missingStages`·`filesToVerify`.
//! 옛 TS는 `packages/agent/src/gate.ts`의 `#reviewDeclaredChecks`·`#requirementRecordChecks`·`reviewChecks`·`missingStages`·`#filesToVerify`다.
//!
//! 통과를 정하는 코드(`gate_check` 등)와 판정 부품(`declared_checks`·`workflow`·`requirement_integrity`·`services`)은 고치지 않는다. 여기는 부품에 **입력을 만들어 주는** 접착이다.
//! 호출부별 막는 쪽/여는 쪽(모르는 모양·읽지 못한 값·상한을 넘은 값은 모두 오류(모름)로 닫는다. 빈 값으로 접지 않는다):
//! - `reviewDeclared`: 막는 쪽(선언을 약하게 바꾼 것을 잡는다). 읽지 못하거나 견주지 못하면 통과가 아니라 실패 검사를 낸다(TS와 같다).
//! - `requirementRecords`: 막는 쪽(검증 기록 위조를 잡는다). 요구사항 id를 끝까지 확인하지 못하면 빈 id로 접지 않고 오류다(여는 쪽으로 틀리는 자리: id가 줄면 지운 기록을 놓친다).
//! - `reviewChecks`: 막는 쪽. 시험 변경을 읽지 못하면 비움이 아니라 `incomplete`로 닫는다. 읽는 곳이 없어도 같다(TS는 읽는 곳이 없으면 검사를 건너뛴다. 이 엔진은 건너뛰지 않는다).
//! - `missingStages`: 막는 쪽. 필수 단계 모양을 모르면 오류다.
//! - `filesToVerify`: 넓히는 쪽에 가깝다(남의 서비스 파일도 확인할 뿐). 모르는 모양은 오류다.
//!
//! 읽는 값: 프로젝트는 **부를 때의 `Gate` 상태**(`reviewDeclared`가 갈아 끼운 값)에서 읽는다. `cwd`는 호스트 옵션 한 곳의 값을 `reviewChecks`·`filesToVerify`가 함께 쓴다.
//! 바뀐 파일 목록은 모두 `Workspace`의 같은 표에서 읽는다(체크포인트가 커밋할 파일은 git이 읽는 별개의 근거다. 둘 사이는 이 모듈이 아니라 턴 끝의 동기화가 맞춘다).

use std::sync::{Arc, Mutex, PoisonError};

use jangseung_guard::declared_checks::{describe_declared_check_change, diff_declared_checks, has_declared_check_change, weakened_declarations, with_declared_checks};
use jangseung_guard::js;
use jangseung_guard::js_json::{self, JsObject, JsValue};
use jangseung_guard::requirements::REQUIREMENTS_FILE;
use jangseung_guard::requirements_markdown::{merge_stored, parse_body};
use jangseung_guard::review_input::parse_checked;
use jangseung_guard::services::{services_for_files, ManagedService};
use jangseung_guard::spec_load::SPEC_FILE;
use jangseung_guard::test_weakening::Change;
use jangseung_guard::workflow::{decode_display, missing_verification_stages, protected_paths_for, review_changes_json, workflow_stages};

use super::{hook_error, ok, Core, GateRunError};
use crate::checkpoint_remote::Hook;
use crate::gate_workflow::{latest_workflow, requirement_record_checks, LatestWorkflow};
use crate::workspace_state::SnapshotRead;

/// 확인 선언이 바뀐 사실을 리뷰 단계에 남기는 검사 이름(TS `DECLARED_CHECKS_CHECK`)
const DECLARED_CHECKS_CHECK: &str = "declared-checks";
/// 선언을 약하게 바꾼 것을 알리는 검사 이름
const WEAKENED_CHECK: &str = "weakened-declarations";
/// TS 사본: `@jangseung/spec`의 `AUTO_PAGE_MAX`. 생성기가 TS 값과 같은지 확인한다
pub const AUTO_PAGE_MAX: f64 = 10.0;

type Res<T> = Result<T, GateRunError>;

fn review_check(name: &str, ok: bool, detail: String) -> JsValue {
    js_json::object(vec![
        ("stage", Some(JsValue::str("review"))),
        ("name", Some(JsValue::str(name))),
        ("ok", Some(JsValue::Bool(ok))),
        ("attempts", Some(JsValue::Num(1.0))),
        ("detail", Some(JsValue::Str(detail))),
    ])
}

fn workflow_of(project: &JsValue) -> Option<&JsValue> {
    project.prop("spec").and_then(|spec| spec.prop("workflow"))
}

/// 짝 없는 서로게이트를 거르고 읽는다(napi 경계 `review_json`과 같다)
fn declared_value(workflow: Option<&JsValue>, what: &str) -> Result<JsValue, String> {
    parse_checked(&js_json::to_native(workflow.unwrap_or(&JsValue::Null)), what)
}

impl Core {
    /// 이번 검증에 쓸 확인 선언을 정한다(TS `#reviewDeclaredChecks`). 응답 `{checks, unadoptedChange}`
    pub(super) async fn review_declared(&self) -> Res<JsValue> {
        let gate = &self.gate;
        let started = gate.options().project.clone();
        let allowed = gate.options().allow_check_changes;
        // 부를 때마다 시작 값으로 되돌리고 허용 안 된 변경 기억을 비운다(TS는 입구에서 `#project = started; #unadoptedChange = undefined`)
        gate.with_state(|state| {
            state.project = started.clone();
            state.unadopted_change = None;
        });
        let checks = self.review_declared_checks(&started, allowed).await?;
        let unadopted = gate.with_state(|state| state.unadopted_change.clone());
        Ok(ok(vec![("checks", JsValue::Arr(checks)), ("unadoptedChange", unadopted.map_or(JsValue::Null, JsValue::Str))]))
    }

    async fn review_declared_checks(&self, started: &JsValue, allowed: bool) -> Res<Vec<JsValue>> {
        let gate = &self.gate;
        let redact = |text: &str| self.effects.redact(text);
        let Some(root) = started.prop("root").and_then(JsValue::as_str) else { return Err(hook_error("프로젝트 root를 읽을 수 없습니다")) };
        // 읽을 까닭이 없으면(이번 실행에서 바뀌지 않았고 허용도 없으면) 견줄 것이 없다
        if !allowed && !gate.workspace().changed_files().iter().any(|file| file == SPEC_FILE) {
            return Ok(Vec::new());
        }
        let latest = match latest_workflow(root).await {
            LatestWorkflow::Missing => Err("(파일 없음)".to_owned()),
            LatestWorkflow::Irregular(reason) => Err(format!("({reason})")),
            LatestWorkflow::SpecError(failure) => {
                let message = if failure.issues.is_empty() { failure.message.clone() } else { format!("{}\n{}", failure.message, failure.issues.iter().map(|issue| format!("  - {issue}")).collect::<Vec<_>>().join("\n")) };
                let mut parts = vec![message];
                parts.extend(failure.issues.iter().cloned());
                Err(format!(": {}", redact(&parts.join(" / "))))
            }
            LatestWorkflow::Workflow(workflow) => Ok(workflow),
        };
        let latest = match latest {
            Ok(workflow) => workflow,
            Err(error) => {
                // 이번 실행에서 studio.yaml을 읽을 수 없게 바꿨으면 그대로 두지 않는다
                return Ok(if allowed {
                    vec![review_check(DECLARED_CHECKS_CHECK, false, format!("{SPEC_FILE}을(를) 다시 읽지 못해 바뀐 확인 선언으로 검증하지 못했습니다{error}"))]
                } else {
                    vec![review_check(WEAKENED_CHECK, false, redact(&format!("{SPEC_FILE}을(를) 읽을 수 없게 바꿨습니다{error}. 되돌리세요.")))]
                });
            }
        };
        // 견주는 판정에서 던지면 견주지 못한 것 자체를 실패로 남긴다(모르면 통과가 아니다)
        let compared = (|| -> Result<_, String> {
            let baseline = declared_value(workflow_of(started), "시작할 때의 선언")?;
            let latest_value = declared_value(latest.as_ref(), "지금의 선언")?;
            let change = diff_declared_checks(Some(&baseline), Some(&latest_value))?;
            let weakened = weakened_declarations(Some(&baseline), Some(&latest_value))?;
            let changed = has_declared_check_change(&change);
            if !changed && weakened.is_empty() {
                return Ok(None);
            }
            let summary = redact(&describe_declared_check_change(&change));
            let merged = if allowed { Some(with_declared_checks(Some(&baseline), Some(&latest_value))?) } else { None };
            Ok(Some((change, weakened, changed, summary, merged)))
        })();
        let (change, weakened, changed, summary, merged) = match compared {
            Ok(None) => return Ok(Vec::new()),
            Ok(Some(found)) => found,
            Err(reason) => {
                let detail = redact(&format!("{SPEC_FILE}의 확인 선언을 시작할 때의 선언과 견주지 못했습니다({reason}). 견줄 수 없는 선언으로는 검증을 통과시키지 않습니다 — 되돌리세요."));
                return Ok(vec![review_check(if allowed { DECLARED_CHECKS_CHECK } else { WEAKENED_CHECK }, false, detail)]);
            }
        };
        if !allowed {
            // 확인 선언이 바뀐 사실은 실패 안내에 싣는다. 약하게 바꾼 것은 그 자체로 이번 검증을 통과시키지 않는다
            if changed {
                gate.with_state(|state| state.unadopted_change = Some(summary.clone()));
            }
            if !weakened.is_empty() {
                let detail = redact(&format!(
                    "{SPEC_FILE}의 확인·보호 선언을 약하게 바꿨습니다: {}. 되돌리세요. 바꾸는 것이 사용자의 요청이면 사용자에게 직접 물어 '확인 선언 변경 허용'을 켜고 다시 요청해 달라고 알리세요.",
                    weakened.join(" · ")
                ));
                return Ok(vec![review_check(WEAKENED_CHECK, false, detail)]);
            }
            return Ok(Vec::new());
        }
        // 허용했으면 확인 선언만 지금 파일의 것으로 바꾼 프로젝트로 이어 간다
        let merged = merged.unwrap_or(None);
        let replaced = replace_workflow(started, merged).map_err(hook_error)?;
        gate.with_state(|state| state.project = replaced);
        let declared: Vec<String> = change.removed.iter().map(|name| format!("삭제: {name}")).chain(change.changed.iter().map(|name| format!("변경: {name}"))).collect();
        let policy: Vec<&String> = weakened.iter().filter(|item| !declared.contains(item)).collect();
        let mut parts: Vec<String> = Vec::new();
        if changed {
            parts.push(format!("사용자가 허용해 바뀐 확인 선언으로 검증했습니다 — {summary}"));
        }
        if !policy.is_empty() {
            let label = if changed { "약하게 바꾼 실행 정책" } else { "사용자가 허용해 약하게 바뀐 실행 정책을 받아들였습니다" };
            parts.push(format!("{label}: {}", policy.iter().map(|item| item.as_str()).collect::<Vec<_>>().join(" · ")));
        }
        Ok(vec![review_check(DECLARED_CHECKS_CHECK, true, redact(&parts.join(" · ")))])
    }

    /// 실행 전 요구사항 문서와 지금 문서를 견준다(TS `#requirementRecordChecks`). 응답 `{checks}`
    pub(super) async fn requirement_records(&self) -> Res<JsValue> {
        let workspace = self.gate.workspace();
        let before = match workspace.snapshot_read(REQUIREMENTS_FILE).map_err(|error| hook_error(error.to_string()))? {
            SnapshotRead::Text(text) => Some(text),
            SnapshotRead::Missing | SnapshotRead::Irregular(_) => None,
        };
        let root = workspace.root().to_string_lossy().into_owned();
        // 요구사항 id는 문서를 읽는 쪽이 계산해 판정에 넘긴다. 끝까지 확인하지 못하면 이유를 남기고 응답하지 않는다(빈 id로 접지 않는다)
        let reason: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
        let hook: Hook = {
            let reason = reason.clone();
            Arc::new(move |request: String| {
                let reason = reason.clone();
                Box::pin(async move {
                    match ids_reply(&request) {
                        Ok(reply) => Some(reply),
                        Err(why) => {
                            *reason.lock().unwrap_or_else(PoisonError::into_inner) = Some(why);
                            None
                        }
                    }
                })
            })
        };
        let text = requirement_record_checks(&root, before, &hook).await.map_err(|error| {
            let why = reason.lock().unwrap_or_else(PoisonError::into_inner).clone();
            hook_error(why.map_or(error.clone(), |why| format!("{error}: {why}")))
        })?;
        let parsed = js_json::parse_native(&text).map_err(|_| hook_error("요구사항 기록 판정 결과를 읽지 못했습니다"))?;
        let JsValue::Arr(checks) = parsed else { return Err(hook_error("요구사항 기록 판정 결과가 목록이 아닙니다")) };
        // 판정이 낸 글은 짝 없는 서로게이트 인코딩 꼴이다. 표시용으로 푼다(TS `decodeLoneSurrogates`)
        let checks = checks
            .into_iter()
            .map(|check| match (&check, check.prop("detail")) {
                (JsValue::Obj(object), Some(JsValue::Str(detail))) => {
                    let mut copy: JsObject = object.clone();
                    copy.set("detail", JsValue::Str(decode_display(detail)));
                    JsValue::Obj(copy)
                }
                _ => check,
            })
            .collect();
        Ok(ok(vec![("checks", JsValue::Arr(checks))]))
    }

    /// review 단계의 플랫폼 검토(TS 게이트의 `reviewChecks` → `reviewChanges`). 응답 `{checks}`
    pub(super) async fn review_checks(&self) -> Res<JsValue> {
        let gate = &self.gate;
        let options = gate.options();
        let workspace = gate.workspace();
        // 쓰기 직전 고정값과 바이트까지 같은 보호 경로 파일은 "쓰고 되돌린 것"이라 보호 경로 확인에서 뺀다. 다시 확인(recheck)은 바뀐 파일도 시험 변경도 보지 않는다
        let changed = if options.recheck { Vec::new() } else { workspace.changed_files() };
        let test_changes = if options.recheck { None } else { Some(self.test_changes_input().await) };
        let restored = workspace.restored_protected_files(&changed);
        let positions: Vec<JsValue> = restored.iter().filter_map(|file| changed.iter().position(|candidate| candidate == file)).map(|position| JsValue::Num(position as f64)).collect();
        let project = gate.with_state(|state| state.project.clone());
        let input = review_input(&project, &changed, positions, test_changes, &self.options.cwd)?;
        let output = review_changes_json(&js_json::to_native(&input)).map_err(hook_error)?;
        let checks = js_json::parse_native(&output).map_err(|_| hook_error("리뷰 판정 결과를 읽지 못했습니다"))?;
        if !matches!(checks, JsValue::Arr(_)) {
            return Err(hook_error("리뷰 판정 결과가 목록이 아닙니다"));
        }
        Ok(ok(vec![("checks", checks)]))
    }

    /// 시험 약화 검사의 입력. 읽지 못하면 비움이 아니라 사유를 담아 끝까지 읽지 못했다고 알린다(조용히 건너뛰지 않는다)
    async fn test_changes_input(&self) -> JsValue {
        let allowed = self.gate.options().allow_check_changes;
        match self.effects.test_changes().await {
            Ok(entries) => js_json::object(vec![("entries", Some(JsValue::Arr(entries.iter().map(change_value).collect()))), ("allowed", Some(JsValue::Bool(allowed))), ("incomplete", Some(JsValue::Null))]),
            Err(reason) => js_json::object(vec![("entries", Some(JsValue::Arr(Vec::new()))), ("allowed", Some(JsValue::Bool(allowed))), ("incomplete", Some(JsValue::Str(self.effects.redact(&reason))))]),
        }
    }

    /// 필수 단계 가운데 통과하지 않은 것. 응답 `{missing}`
    pub(super) fn missing_stages(&self, request: &JsValue) -> Res<JsValue> {
        let Some(JsValue::Arr(items)) = request.prop("passed") else { return Err(hook_error("missingStages의 passed가 목록이 아닙니다")) };
        let passed = items.iter().map(|item| item.as_str().map(str::to_owned).ok_or_else(|| hook_error("missingStages의 passed에 글이 아닌 항목이 있습니다"))).collect::<Res<Vec<_>>>()?;
        let project = self.gate.with_state(|state| state.project.clone());
        let stages = stages_of(&project)?;
        let missing: Vec<JsValue> = missing_verification_stages(&stages, &passed).into_iter().map(|position| stages.get(position).map(JsValue::str).ok_or_else(|| hook_error("필수 단계 위치가 범위를 벗어났습니다"))).collect::<Res<_>>()?;
        Ok(ok(vec![("missing", JsValue::Arr(missing))]))
    }

    /// 지난 검증 이후 바뀐 파일 + 지난번에 준비에 실패한 서비스의 파일. 응답 `{files}`
    pub(super) fn files_to_verify(&self) -> Res<JsValue> {
        let gate = &self.gate;
        let workspace = gate.workspace();
        let (project, since, failed) = gate.with_state(|state| (state.project.clone(), state.verified_version, state.failed_services.clone()));
        let mut files: Vec<String> = Vec::new();
        for file in workspace.changed_since(since) {
            if !files.contains(&file) {
                files.push(file);
            }
        }
        if !failed.is_empty() {
            let managed = managed_of(&project)?;
            let (root, compose_path) = (text_or_empty(&project, "root")?, text_or_empty(&project, "composePath")?);
            for file in workspace.changed_files() {
                // studio.yaml·compose는 모든 서비스에 속하므로 첫 서비스만 보지 않고 전부 본다
                let mapping = services_for_files(&managed, root, compose_path, &self.options.cwd, std::slice::from_ref(&file));
                let owners: Option<Vec<&str>> = mapping.services.iter().map(|index| managed.get(*index).map(|service| service.name.as_str())).collect();
                let Some(owners) = owners else { return Err(hook_error("서비스 몫 계산의 위치가 범위를 벗어났습니다")) };
                if owners.iter().any(|owner| failed.iter().any(|name| name == owner)) && !files.contains(&file) {
                    files.push(file);
                }
            }
        }
        // JS 기본 정렬: UTF-16 코드 단위 순서
        files.sort_by(|a, b| js::cmp_utf16(a, b));
        Ok(ok(vec![("files", JsValue::Arr(files.into_iter().map(JsValue::Str).collect()))]))
    }
}

/// `{...started, spec: {...started.spec, workflow: merged}}`. 합친 결과가 없으면 workflow 키를 지운다
fn replace_workflow(started: &JsValue, merged: Option<JsValue>) -> Result<JsValue, String> {
    let (JsValue::Obj(project), Some(JsValue::Obj(spec))) = (started, started.prop("spec")) else { return Err("프로젝트의 studio.yaml 값 모양을 알 수 없습니다".to_owned()) };
    let mut spec = spec.clone();
    match merged {
        Some(workflow) => spec.set("workflow", workflow),
        None => spec.remove("workflow"),
    }
    let mut project = project.clone();
    project.set("spec", JsValue::Obj(spec));
    Ok(JsValue::Obj(project))
}

pub(super) fn text_or_empty<'a>(project: &'a JsValue, key: &str) -> Res<&'a str> {
    match project.prop(key) {
        None | Some(JsValue::Null) => Ok(""),
        Some(JsValue::Str(text)) => Ok(text),
        Some(_) => Err(hook_error(format!("프로젝트 값의 {key}가 글이 아닙니다"))),
    }
}

/// 서비스 몫 거름이 읽는 것(이름·path·includes). 모양을 읽지 못하면 오류다(몫이 없는 것으로 읽지 않는다)
pub(super) fn managed_of(project: &JsValue) -> Res<Vec<ManagedService>> {
    let Some(JsValue::Arr(entries)) = project.prop("managed") else { return Err(hook_error("프로젝트 값의 managed를 읽지 못했습니다")) };
    entries
        .iter()
        .map(|entry| {
            let JsValue::Arr(pair) = entry else { return Err(hook_error("managed 항목이 [이름, 서비스] 꼴이 아닙니다")) };
            let (Some(JsValue::Str(name)), Some(spec @ JsValue::Obj(_))) = (pair.first(), pair.get(1)) else { return Err(hook_error("managed 항목이 [이름, 서비스] 꼴이 아닙니다")) };
            let Some(JsValue::Str(path)) = spec.prop("path") else { return Err(hook_error(format!("서비스 {name}의 path를 읽지 못했습니다"))) };
            Ok(ManagedService { name: name.clone(), path: path.clone(), includes: includes_of(spec, name)? })
        })
        .collect()
}

fn includes_of(spec: &JsValue, name: &str) -> Res<Vec<String>> {
    match spec.prop("includes") {
        None | Some(JsValue::Null) => Ok(Vec::new()),
        Some(JsValue::Arr(items)) => items.iter().map(|item| item.as_str().map(str::to_owned)).collect::<Option<Vec<_>>>().ok_or_else(|| hook_error(format!("서비스 {name}의 includes 항목이 글이 아닙니다"))),
        Some(_) => Err(hook_error(format!("서비스 {name}의 includes가 배열이 아닙니다"))),
    }
}

/// 개수 필드(`pageChecks` 등)의 길이. 없거나 `null`이면 0, 배열이면 길이, 그 밖의 모양은 오류다
fn count_of(workflow: Option<&JsValue>, key: &str) -> Res<usize> {
    match workflow.and_then(|workflow| workflow.prop(key)) {
        None | Some(JsValue::Null) => Ok(0),
        Some(JsValue::Arr(items)) => Ok(items.len()),
        Some(_) => Err(hook_error(format!("workflow.{key}의 모양을 알 수 없습니다"))),
    }
}

/// `workflow.required ?? workflowStages(project)`
fn stages_of(project: &JsValue) -> Res<Vec<String>> {
    let workflow = match workflow_of(project) {
        None | Some(JsValue::Null) => None,
        Some(workflow @ JsValue::Obj(_)) => Some(workflow),
        Some(_) => return Err(hook_error("workflow 선언의 모양을 알 수 없습니다")),
    };
    let required = match workflow.and_then(|workflow| workflow.prop("required")) {
        None | Some(JsValue::Null) => None,
        Some(JsValue::Arr(items)) => Some(items.iter().map(|item| item.as_str().map(str::to_owned)).collect::<Option<Vec<_>>>().ok_or_else(|| hook_error("workflow.required에 글이 아닌 항목이 있습니다"))?),
        Some(_) => return Err(hook_error("workflow.required의 모양을 알 수 없습니다")),
    };
    Ok(workflow_stages(required.as_deref(), count_of(workflow, "pageChecks")?, count_of(workflow, "tests")?, count_of(workflow, "concurrencyChecks")?, count_of(workflow, "loadChecks")?))
}

fn string_list(value: Option<&JsValue>, what: &str) -> Res<Vec<String>> {
    match value {
        None | Some(JsValue::Null) => Ok(Vec::new()),
        Some(JsValue::Arr(items)) => items.iter().map(|item| item.as_str().map(str::to_owned).ok_or_else(|| hook_error(format!("{what}에 글이 아닌 항목이 있습니다")))).collect(),
        Some(_) => Err(hook_error(format!("{what}의 모양을 알 수 없습니다"))),
    }
}

fn enc_list(items: &[String]) -> JsValue {
    JsValue::Arr(items.iter().map(|item| JsValue::Str(jangseung_guard::checkpoint_git::encode_reserved(item))).collect())
}

fn enc(text: &str) -> JsValue {
    JsValue::Str(jangseung_guard::checkpoint_git::encode_reserved(text))
}

fn strings(items: &[String]) -> JsValue {
    JsValue::Arr(items.iter().map(JsValue::str).collect())
}

/// `reviewChanges`가 Rust 판정에 넘기는 입력(TS `reviewChanges`·`coverageInput`)
fn review_input(project: &JsValue, changed: &[String], restored_positions: Vec<JsValue>, test_changes: Option<JsValue>, cwd: &str) -> Res<JsValue> {
    let workflow = match workflow_of(project) {
        None | Some(JsValue::Null) => None,
        Some(workflow @ JsValue::Obj(_)) => Some(workflow),
        Some(_) => return Err(hook_error("workflow 선언의 모양을 알 수 없습니다")),
    };
    let Some(JsValue::Arr(entries)) = project.prop("managed") else { return Err(hook_error("프로젝트 값의 managed를 읽지 못했습니다")) };
    let mut managed = Vec::with_capacity(entries.len());
    for entry in entries {
        let JsValue::Arr(pair) = entry else { return Err(hook_error("managed 항목이 [이름, 서비스] 꼴이 아닙니다")) };
        let (Some(JsValue::Str(name)), Some(spec @ JsValue::Obj(_))) = (pair.first(), pair.get(1)) else { return Err(hook_error("managed 항목이 [이름, 서비스] 꼴이 아닙니다")) };
        let Some(JsValue::Str(path)) = spec.prop("path") else { return Err(hook_error(format!("서비스 {name}의 path를 읽지 못했습니다"))) };
        let includes = includes_of(spec, name)?;
        // `template`은 판정이 글을 요구한다. 없으면 판정이 오류로 닫는다(빈 값으로 채우지 않는다)
        managed.push(js_json::object(vec![("name", Some(enc(name))), ("path", Some(enc(path))), ("includes", Some(enc_list(&includes))), ("template", spec.prop("template").cloned())]));
    }
    let tests = match workflow.and_then(|workflow| workflow.prop("tests")) {
        None | Some(JsValue::Null) => Vec::new(),
        Some(JsValue::Arr(items)) => items.iter().map(|test| test.prop("service").and_then(JsValue::as_str).map(enc).ok_or_else(|| hook_error("workflow.tests의 service를 읽지 못했습니다"))).collect::<Res<Vec<_>>>()?,
        Some(_) => return Err(hook_error("workflow.tests의 모양을 알 수 없습니다")),
    };
    let auto_service = match workflow.and_then(|workflow| workflow.prop("autoPageChecks")) {
        None | Some(JsValue::Null) => None,
        Some(auto @ JsValue::Obj(_)) => match auto.prop("service") {
            None => None,
            Some(JsValue::Str(service)) => Some(enc(service)),
            Some(_) => return Err(hook_error("workflow.autoPageChecks.service가 글이 아닙니다")),
        },
        Some(_) => return Err(hook_error("workflow.autoPageChecks의 모양을 알 수 없습니다")),
    };
    let page_checks = match workflow.and_then(|workflow| workflow.prop("pageChecks")) {
        None | Some(JsValue::Null) => Vec::new(),
        Some(JsValue::Arr(items)) => items
            .iter()
            .map(|check| match (check.prop("service"), check.prop("path")) {
                (Some(JsValue::Str(service)), Some(JsValue::Str(path))) => Ok(js_json::object(vec![("service", Some(enc(service))), ("path", Some(enc(path)))])),
                _ => Err(hook_error("workflow.pageChecks의 service·path를 읽지 못했습니다")),
            })
            .collect::<Res<Vec<_>>>()?,
        Some(_) => return Err(hook_error("workflow.pageChecks의 모양을 알 수 없습니다")),
    };
    // 보호 경로는 거부 목록이라 원래 글자를 보낸다
    let protected = string_list(workflow.and_then(|workflow| workflow.prop("protectedPaths")), "workflow.protectedPaths")?;
    let assets = string_list(workflow.and_then(|workflow| workflow.prop("evaluationAssets")), "workflow.evaluationAssets")?;
    let root = text_or_empty(project, "root")?;
    let compose_path = text_or_empty(project, "composePath")?;
    Ok(js_json::object(vec![
        ("managed", Some(JsValue::Arr(managed))),
        ("root", Some(enc(root))),
        ("composePath", Some(enc(compose_path))),
        ("cwd", Some(enc(cwd))),
        ("filesEnc", Some(enc_list(changed))),
        ("testedServices", Some(JsValue::Arr(tests))),
        ("autoPageService", auto_service),
        ("pageChecks", Some(JsValue::Arr(page_checks))),
        ("autoPageMax", Some(JsValue::Num(AUTO_PAGE_MAX))),
        ("files", Some(strings(changed))),
        ("restoredPositions", Some(JsValue::Arr(restored_positions))),
        ("protectedPaths", Some(strings(&protected_paths_for(&protected, &assets)))),
        ("backslashSep", Some(JsValue::Bool(false))),
        ("maxChangedFiles", workflow.and_then(|workflow| workflow.prop("maxChangedFiles")).cloned()),
        ("testChanges", test_changes),
    ]))
}

/// 시험 변경 한 줄을 판정 입력의 꼴로(TS `TestChangeEntry`)
fn change_value(change: &Change) -> JsValue {
    let numbers = |items: &[usize]| JsValue::Arr(items.iter().map(|n| JsValue::Num(*n as f64)).collect());
    js_json::object(vec![
        ("status", Some(JsValue::Str(change.status.to_string()))),
        ("path", Some(JsValue::str(&change.path))),
        ("from", change.from.as_ref().map(JsValue::str)),
        ("added", change.added.as_ref().map(|lines| strings(lines))),
        ("addedAt", change.added_at.as_ref().map(|at| numbers(at))),
        ("after", change.after.as_ref().map(JsValue::str)),
        ("before", change.before.as_ref().map(JsValue::str)),
        ("assertions", change.assertions.map(|(added, removed)| js_json::object(vec![("added", Some(JsValue::Num(added as f64))), ("removed", Some(JsValue::Num(removed as f64)))]))),
    ])
}

// ── 요구사항 id ──────────────────────────────────────────────────────────

/// 훅 요청 `{before, after}`(글 또는 null)에서 판정에 넘길 id 세 목록을 만든다(TS `requirementRecordIdsForGate`)
fn ids_reply(request: &str) -> Result<String, String> {
    let value = js_json::parse(request).map_err(|error| format!("요구사항 id 요청을 읽지 못했습니다: {error}"))?;
    let text = |key: &str| -> Result<Option<String>, String> {
        match value.prop(key) {
            None | Some(JsValue::Null) => Ok(None),
            Some(JsValue::Str(text)) => Ok(Some(text.clone())),
            Some(_) => Err(format!("요구사항 id 요청의 {key}가 글이 아닙니다")),
        }
    };
    let (before, after) = (text("before")?, text("after")?);
    let before_effective = match &before {
        Some(raw) => read_ids(raw)?.0,
        None => Vec::new(),
    };
    let (after_effective, after_ids) = match &after {
        Some(raw) => read_ids(raw)?,
        None => (Vec::new(), Vec::new()),
    };
    Ok(js_json::stringify(&js_json::object(vec![
        ("beforeEffective", Some(strings(&before_effective))),
        ("afterEffective", Some(strings(&after_effective))),
        ("afterIds", Some(strings(&after_ids))),
    ])))
}

fn push_unique(list: &mut Vec<String>, id: &str) {
    if !list.iter().any(|known| known == id) {
        list.push(id.to_owned());
    }
}

/// 문서에서 `parseRequirementsMarkdown`이 읽은 요구사항의 (사람 확인이 있는 것의 id, 모든 id). 읽은 순서·중복 없이.
/// zod 스키마 검증을 옮기지 않았으므로 **스키마를 통과했다고 확인한 값만** 쓴다. 확인하지 못한 모양(초안이나 JSON 블록이 스키마에 맞지 않는 경우 포함)은 오류다
/// (TS는 그때 JSON 블록으로 되돌아가거나 빈 목록으로 접는다. 여기서는 접지 않는다: id가 줄면 지운 기록을 놓친다)
fn read_ids(raw: &str) -> Result<(Vec<String>, Vec<String>), String> {
    let body = parse_body(raw).to_value();
    let Some(JsValue::Arr(drafts)) = body.prop("drafts") else { return Err("요구사항 초안을 읽지 못했습니다".to_owned()) };
    let block = match body.prop("jsonBlock") {
        Some(JsValue::Str(text)) => Some(text.as_str()),
        _ => None,
    };
    let requirements: Vec<JsValue> = if !drafts.is_empty() {
        if !drafts.iter().all(valid_requirement) {
            return Err("요구사항 문서의 항목이 스키마 확인을 통과하지 못해 요구사항 id를 확인하지 못했습니다".to_owned());
        }
        match block {
            None => drafts.clone(),
            Some(text) => {
                let json = js_json::parse(text).map_err(|_| "요구사항 JSON 블록을 읽지 못해 요구사항 id를 확인하지 못했습니다".to_owned())?;
                let stored = match shaped_requirements(&json) {
                    Some(requirements) => requirements,
                    None => return Err("요구사항 JSON 블록이 스키마 확인을 통과하지 못해 요구사항 id를 확인하지 못했습니다".to_owned()),
                };
                if stored.is_empty() {
                    drafts.clone()
                } else {
                    match merge_stored(&JsValue::Arr(drafts.clone()), &JsValue::Arr(stored))? {
                        JsValue::Arr(merged) => merged,
                        _ => return Err("요구사항 합치기 결과가 목록이 아닙니다".to_owned()),
                    }
                }
            }
        }
    } else {
        match block {
            None => Vec::new(),
            Some(text) => {
                let json = js_json::parse(text).map_err(|_| "요구사항 JSON 블록을 읽지 못해 요구사항 id를 확인하지 못했습니다".to_owned())?;
                match shaped_requirements(&json).or_else(|| legacy_requirements(&json)) {
                    Some(requirements) => requirements,
                    None => return Err("요구사항 JSON 블록이 스키마 확인을 통과하지 못해 요구사항 id를 확인하지 못했습니다".to_owned()),
                }
            }
        }
    };
    let (mut effective, mut all) = (Vec::new(), Vec::new());
    for requirement in &requirements {
        let Some(id) = requirement.prop("id").and_then(JsValue::as_str) else { return Err("요구사항에 id가 없습니다".to_owned()) };
        push_unique(&mut all, id);
        if requirement.prop("manualVerification").is_some_and(JsValue::truthy) {
            push_unique(&mut effective, id);
        }
    }
    Ok((effective, all))
}

/// `JSON_BLOCK_SHAPE`: `{requirements: Requirement[], assumptions?: string[], manualSteps?: string[]}`
fn shaped_requirements(json: &JsValue) -> Option<Vec<JsValue>> {
    let JsValue::Obj(object) = json else { return None };
    let Some(JsValue::Arr(requirements)) = object.get("requirements") else { return None };
    if !requirements.iter().all(valid_requirement) {
        return None;
    }
    for key in ["assumptions", "manualSteps"] {
        match object.get(key) {
            None => {}
            Some(JsValue::Arr(items)) if items.iter().all(|item| text_between(Some(item), 1, 300)) => {}
            Some(_) => return None,
        }
    }
    Some(requirements.clone())
}

/// `LEGACY_JSON_BLOCK`: `Requirement[]`
fn legacy_requirements(json: &JsValue) -> Option<Vec<JsValue>> {
    match json {
        JsValue::Arr(items) if items.iter().all(valid_requirement) => Some(items.clone()),
        _ => None,
    }
}

fn text_between(value: Option<&JsValue>, min: usize, max: usize) -> bool {
    matches!(value, Some(JsValue::Str(text)) if (min..=max).contains(&js::utf16_len(text)))
}

fn safe_int(value: &JsValue, min: f64) -> bool {
    matches!(value, JsValue::Num(n) if n.is_finite() && n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0 && *n >= min)
}

fn is_requirement_id(text: &str) -> bool {
    let Some(digits) = text.strip_prefix('R') else { return false };
    digits.chars().next().is_some_and(|c| ('1'..='9').contains(&c)) && digits.chars().all(|c| c.is_ascii_digit())
}

fn is_scenario_id(text: &str) -> bool {
    match text.split_once('.') {
        Some((requirement, number)) => is_requirement_id(requirement) && number.chars().next().is_some_and(|c| ('1'..='9').contains(&c)) && number.chars().all(|c| c.is_ascii_digit()),
        None => false,
    }
}

fn one_of(value: Option<&JsValue>, allowed: &[&str]) -> bool {
    matches!(value, Some(JsValue::Str(text)) if allowed.contains(&text.as_str()))
}

/// `RequirementSchema`(zod)와 **같거나 더 엄격한** 확인. 키가 있는데 `null`이면 거절이다(zod `optional`은 `undefined`만 받는다). 모르는 키는 무시한다(zod가 떼어 낸다)
fn valid_requirement(value: &JsValue) -> bool {
    let JsValue::Obj(object) = value else { return false };
    let id = match object.get("id") {
        Some(JsValue::Str(id)) if is_requirement_id(id) => id.as_str(),
        _ => return false,
    };
    let required = text_between(object.get("title"), 1, 200)
        && one_of(object.get("kind"), &["api", "ui", "data", "nonfunctional", "docs"])
        && one_of(object.get("priority"), &["must", "should", "could"])
        && matches!(object.get("acceptance"), Some(JsValue::Arr(items)) if (1..=20).contains(&items.len()) && items.iter().all(|item| text_between(Some(item), 1, 500)));
    if !required {
        return false;
    }
    if object.get("rev").is_some_and(|rev| !safe_int(rev, 1.0)) {
        return false;
    }
    if let Some(ears) = object.get("ears") {
        if !(matches!(ears, JsValue::Obj(_)) && one_of(ears.prop("pattern"), &["ubiquitous", "event", "state", "unwanted", "optional"]) && text_between(ears.prop("statement"), 1, 500)) {
            return false;
        }
    }
    if let Some(scenarios) = object.get("scenarios") {
        let JsValue::Arr(items) = scenarios else { return false };
        let prefix = format!("{id}.");
        let good = items.len() <= 20
            && items.iter().all(|scenario| {
                matches!(scenario, JsValue::Obj(_))
                    && matches!(scenario.prop("id"), Some(JsValue::Str(sid)) if is_scenario_id(sid) && sid.starts_with(&prefix))
                    && ["given", "when", "then"].iter().all(|key| text_between(scenario.prop(key), 1, 500))
            });
        if !good {
            return false;
        }
    }
    if let Some(nfr) = object.get("nfr") {
        if !(matches!(nfr, JsValue::Obj(_)) && text_between(nfr.prop("metric"), 1, 200) && text_between(nfr.prop("threshold"), 1, 200) && text_between(nfr.prop("condition"), 1, 300) && text_between(nfr.prop("method"), 1, 300)) {
            return false;
        }
    }
    if let Some(trace) = object.get("trace") {
        if !matches!(trace, JsValue::Obj(_)) {
            return false;
        }
        if trace.prop("issue").is_some_and(|issue| !safe_int(issue, 1.0)) {
            return false;
        }
        match trace.prop("dependsOn") {
            None => {}
            Some(JsValue::Arr(items)) if items.len() <= 20 && items.iter().all(|item| matches!(item, JsValue::Str(text) if is_requirement_id(text))) => {}
            Some(_) => return false,
        }
        if trace.prop("supersedes").is_some_and(|supersedes| !matches!(supersedes, JsValue::Str(text) if is_requirement_id(text))) {
            return false;
        }
    }
    for key in ["hash", "revisedAt"] {
        if object.get(key).is_some_and(|text| !matches!(text, JsValue::Str(_))) {
            return false;
        }
    }
    if let Some(manual) = object.get("manualVerification") {
        let date_ok = matches!(manual.prop("at"), Some(JsValue::Str(at)) if at.as_bytes().len() >= 10 && at.as_bytes()[..10].iter().enumerate().all(|(i, b)| if i == 4 || i == 7 { *b == b'-' } else { b.is_ascii_digit() }));
        if !(matches!(manual, JsValue::Obj(_)) && text_between(manual.prop("by"), 1, 100) && date_ok && text_between(manual.prop("sha"), 4, 40) && text_between(manual.prop("note"), 1, 500)) {
            return false;
        }
    }
    true
}
