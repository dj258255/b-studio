//! 게이트 호스트의 선언한 시험 콜백(H6c-2a, ADR-313): `declaredBegin`(tests만 있는 계획)·`declaredExec`·`declaredClearReports`·`declaredStats`·`declaredRestart`·
//! `declaredRedact`·`declaredPageData`·`declaredThrowGraphError`·`declaredBaseline`. 옛 TS는 `packages/agent/src/gate-check.ts`의 같은 이름 처리기다.
//!
//! 통과를 정하는 코드(`gate_declared`)는 고치지 않는다. 여기는 그 코드가 부르는 콜백에 답한다. 컨테이너 안 명령·사용량·재시작은 효과 trait(`GateEffects`)에 맡긴다.
//!
//! 호출부별 막는 쪽/여는 쪽(끝까지 확인하지 못한 것은 통과가 아니라 실패나 모름이다):
//! - `declaredBegin`: **여는 쪽**(틀리면 선언한 검사가 조용히 빠진다). `tests`·`concurrencyChecks`(H6c-2c)·`pageChecks`(H6c-3a)·`autoPageChecks`(H6c-3b, `auto.rs`)만 있을 때 계획을 답한다. `loadChecks`가
//!   하나라도 있거나, 계약을 선언한 서비스가 있거나, 모르는 모양이 있으면 fatal이다(빈 계획으로 접지 않는다). 동시 요청 확인은 TS가 담는 모양 그대로 계획에 담는다(판정이 읽는다).
//! - `declaredEndpoint`·`declaredResolveUrl`·`declaredRequest`: 동시 요청 확인 전용. `service_http.rs`가 답한다.
//! - `declaredExec`: **여는 쪽**(`exitCode 0`이 통과가 된다). 요청의 서비스·명령은 **부를 때의 게이트 상태의 선언**에 있는 시험과 같을 때만 효과로 간다(아니면 fatal, 효과는 부르지 않는다).
//!   효과 오류·시간 초과·취소는 `ok:false`(시험 실패)이고, 종료 코드를 읽지 못하면 `exitCode`를 담지 않는다(0이 아니다). 효과를 꽂지 않았으면 fatal이다.
//!   출력은 **가린 뒤** 글자 수 상한으로 자른다(`EXEC_OUTPUT_CAP`, 끝부분을 남긴다). 시험의 시간 상한은 호스트 옵션의 `test_timeout_ms`이고 세 신호와 함께 효과 Future를 버린다.
//! - `declaredClearReports`: 지우지 못해도 시험은 돌린다(TS와 같다, `ok:false`). 서비스는 선언한 시험의 서비스여야 한다(아니면 fatal). managed에 없는 서비스는 아무것도 하지 않는다.
//! - `declaredStats`·`declaredRestart`: OOM 되살리기 전용이다. 실패는 값(`ok:false`)이고 `gate_declared`가 삼킨다(TS와 같다). 재시작 대상은 선언한 시험의 서비스여야 한다.
//! - `declaredRedact`·`declaredPageData`·`declaredThrowGraphError`: 순수 계산이다. 모르는 모양은 fatal이다.
//! - `declaredBaseline`: 변경 전 기준 라벨(H6c-2b, ADR-315, `baseline.rs`). 요청의 서비스·명령은 선언한 시험과 같아야 한다(아니면 fatal, 효과는 부르지 않는다).
//!   `before`는 표시를 받고 0이 아닌 코드(126·127 제외)로 끝났을 때뿐이고 그 밖의 모든 실패·시간 초과·취소·재료 모름은 `unknown`이다. 판정·재시도 횟수는 이 값을 읽지 않고 피드백 글만 달라진다.

use std::time::Duration;

use jangseung_guard::js_json::JsValue;
use jangseung_guard::test_run::{clear_test_reports_command, report_roots_for_includes, CONTAINER_PROJECT_ROOT};

use super::page::page_services;
use super::reads::managed_of;
use super::verify::{failed, strings};
use super::{hook_error, lock, ok, Core, ExecOutput, GateRunError, HookRun};

type Res<T> = Result<T, GateRunError>;

/// 시험 출력(stdout·stderr 각각)에서 남기는 글자 수의 상한
pub(super) const EXEC_OUTPUT_CAP: usize = 256 * 1024;

/// 선언한 시험 하나
struct DeclaredTest {
    name: String,
    service: String,
    command: Vec<String>,
    max_attempts: Option<f64>,
}

fn text_of(value: Option<&JsValue>, what: &str) -> Res<String> {
    value.and_then(JsValue::as_str).map(str::to_owned).ok_or_else(|| hook_error(format!("{what}가 글이 아닙니다")))
}

fn command_of(value: Option<&JsValue>, what: &str) -> Res<Vec<String>> {
    match value {
        Some(JsValue::Arr(items)) if !items.is_empty() => items.iter().map(|item| item.as_str().map(str::to_owned).ok_or_else(|| hook_error(format!("{what}에 글이 아닌 항목이 있습니다")))).collect(),
        _ => Err(hook_error(format!("{what}가 비어 있지 않은 글 목록이 아닙니다"))),
    }
}

/// 읽은 선언: 시험·동시 요청 확인·화면 확인(판정이 읽는 선언 전체)
struct Declared {
    tests: Vec<DeclaredTest>,
    concurrency: Vec<JsValue>,
    pages: Vec<JsValue>,
    /// 자동 화면 확인 선언(`workflow.autoPageChecks`, 객체일 때만)
    auto: Option<JsValue>,
}

/// 선언한 동시 요청 확인 항목: 객체이고 `name`·`service`가 글이어야 한다(아니면 모르는 모양이다)
fn concurrency_service(item: &JsValue) -> Res<String> {
    let JsValue::Obj(_) = item else { return Err(hook_error("workflow.concurrencyChecks 항목이 객체가 아닙니다")) };
    text_of(item.prop("name"), "workflow.concurrencyChecks의 name")?;
    text_of(item.prop("service"), "workflow.concurrencyChecks의 service")
}

/// 선언한 검사를 읽는다. **tests·concurrencyChecks만** 허용하고, 다른 선언·계약·모르는 모양은 오류다(여는 쪽: 틀리면 선언한 검사가 조용히 빠진다)
fn declared_checks(project: &JsValue) -> Res<Declared> {
    let Some(spec @ JsValue::Obj(_)) = project.prop("spec") else { return Err(hook_error("프로젝트의 studio.yaml 값 모양을 알 수 없어 선언한 검사를 읽지 못했습니다")) };
    match project.prop("managed") {
        Some(JsValue::Arr(entries)) => {
            for entry in entries {
                match entry {
                    // 계약 선언 서비스는 만들기가 거절한다(F1). 속성 시험 입력이 거기서 나오므로 여기서도 닫는다
                    JsValue::Arr(pair) if pair.len() == 2 && matches!(pair[1], JsValue::Obj(_)) => {
                        if pair[1].prop("contract").is_some_and(JsValue::truthy) {
                            return Err(hook_error("계약을 선언한 서비스가 있어 선언한 검사를 읽지 못했습니다"));
                        }
                    }
                    _ => return Err(hook_error("managed 항목의 모양을 알 수 없어 선언한 검사를 읽지 못했습니다")),
                }
            }
        }
        _ => return Err(hook_error("managed 서비스 목록의 모양을 알 수 없어 선언한 검사를 읽지 못했습니다")),
    }
    let workflow = match spec.prop("workflow") {
        None | Some(JsValue::Null) => return Ok(Declared { tests: Vec::new(), concurrency: Vec::new(), pages: Vec::new(), auto: None }),
        Some(workflow @ JsValue::Obj(_)) => workflow,
        Some(_) => return Err(hook_error("workflow 선언의 모양을 알 수 없어 선언한 검사를 읽지 못했습니다")),
    };
    let concurrency = match workflow.prop("concurrencyChecks") {
        None | Some(JsValue::Null) => Vec::new(),
        Some(JsValue::Arr(items)) => {
            for item in items {
                concurrency_service(item)?;
            }
            items.clone()
        }
        Some(_) => return Err(hook_error("workflow.concurrencyChecks의 모양을 알 수 없어 선언한 검사를 읽지 못했습니다")),
    };
    let pages = match workflow.prop("pageChecks") {
        None | Some(JsValue::Null) => Vec::new(),
        Some(JsValue::Arr(items)) => {
            for item in items {
                let JsValue::Obj(_) = item else { return Err(hook_error("workflow.pageChecks 항목이 객체가 아닙니다")) };
                text_of(item.prop("path"), "workflow.pageChecks의 path")?;
                if item.prop("steps").is_some_and(|steps| !matches!(steps, JsValue::Null | JsValue::Arr(_))) {
                    return Err(hook_error("workflow.pageChecks의 steps가 목록이 아닙니다"));
                }
            }
            // 주소를 물어도 되는 서비스를 읽는다(모양이 틀리면 여기서 오류다)
            page_services(items)?;
            items.clone()
        }
        Some(_) => return Err(hook_error("workflow.pageChecks의 모양을 알 수 없어 선언한 검사를 읽지 못했습니다")),
    };
    match workflow.prop("loadChecks") {
        None | Some(JsValue::Null) => {}
        Some(JsValue::Arr(items)) if items.is_empty() => {}
        Some(JsValue::Arr(_)) => return Err(hook_error("선언한 검사(loadChecks)는 아직 이 엔진에서 돌리지 않습니다(c-3c)")),
        Some(_) => return Err(hook_error("workflow.loadChecks의 모양을 알 수 없어 선언한 검사를 읽지 못했습니다")),
    }
    let auto = match workflow.prop("autoPageChecks") {
        None | Some(JsValue::Null) => None,
        Some(auto @ JsValue::Obj(_)) => Some(auto.clone()),
        Some(_) => return Err(hook_error("workflow.autoPageChecks의 모양을 알 수 없어 선언한 검사를 읽지 못했습니다")),
    };
    let tests = match workflow.prop("tests") {
        None | Some(JsValue::Null) => Ok(Vec::new()),
        Some(JsValue::Arr(items)) => items
            .iter()
            .map(|item| {
                let JsValue::Obj(_) = item else { return Err(hook_error("workflow.tests 항목이 객체가 아닙니다")) };
                let max_attempts = match item.prop("maxAttempts") {
                    None | Some(JsValue::Null) => None,
                    Some(JsValue::Num(n)) => Some(*n),
                    Some(_) => return Err(hook_error("workflow.tests의 maxAttempts가 수가 아닙니다")),
                };
                Ok(DeclaredTest { name: text_of(item.prop("name"), "workflow.tests의 name")?, service: text_of(item.prop("service"), "workflow.tests의 service")?, command: command_of(item.prop("command"), "workflow.tests의 command")?, max_attempts })
            })
            .collect(),
        Some(_) => Err(hook_error("workflow.tests의 모양을 알 수 없어 선언한 검사를 읽지 못했습니다")),
    }?;
    Ok(Declared { tests, concurrency, pages, auto })
}

fn is_declared(tests: &[DeclaredTest], service: &str, command: &[String]) -> bool {
    tests.iter().any(|test| test.service == service && test.command == command)
}

/// 글의 끝 `cap`글자만 남긴다
fn tail_chars(text: String, cap: usize) -> String {
    let count = text.chars().count();
    if count <= cap {
        return text;
    }
    match text.char_indices().nth(count - cap) {
        Some((at, _)) => text[at..].to_owned(),
        None => text,
    }
}

impl Core {
    /// 선언한 시험 콜백. 부를 때의 게이트 상태에서 선언을 읽는다
    pub(super) async fn declared_op(&self, run: &HookRun, op: &str, request: &JsValue) -> Res<JsValue> {
        let (declared, managed) = self.gate.with_state(|state| declared_checks(&state.project).map(|declared| (declared, state.project.clone())))?;
        let Declared { tests, concurrency, pages, auto } = declared;
        match op {
            "declaredEndpoint" | "declaredResolveUrl" | "declaredRequest" => {
                // 주소를 물어도 되는 서비스: 동시 요청 확인의 서비스와 화면 확인이 쓰는 서비스
                let mut services = concurrency.iter().map(concurrency_service).collect::<Res<Vec<_>>>()?;
                services.extend(page_services(&pages)?);
                // 자동 화면 확인이 주소를 묻는 서비스(설정의 서비스·`sampleIdFrom`의 서비스·고른 화면의 서비스, H6c-3b)
                if let Some(auto) = lock(&run.auto).as_ref() {
                    services.extend(auto.services());
                }
                self.service_http_op(run, op, request, &services).await
            }
            "declaredPageFetch" | "declaredServiceUrl" | "declaredBrowserRun" | "declaredWarn" => {
                let auto_pages = lock(&run.auto).as_ref().map(|auto| auto.pages()).unwrap_or_default();
                self.page_op(run, op, request, &pages, &auto_pages).await
            }
            "declaredBegin" => {
                let items = tests
                    .iter()
                    .map(|test| {
                        let mut pairs = vec![("name", Some(JsValue::str(&test.name))), ("service", Some(JsValue::str(&test.service))), ("command", Some(strings(&test.command)))];
                        pairs.push(("maxAttempts", test.max_attempts.map(JsValue::Num)));
                        jangseung_guard::js_json::object(pairs)
                    })
                    .collect();
                let empty = || JsValue::Arr(Vec::new());
                // 자동 화면 선언이 있으면 입력을 싣고, 이번 `check()`의 자동 화면 상태를 새로 만든다(없으면 지운다: 앞 시도의 것이 남지 않게)
                let auto_input = match &auto {
                    Some(auto) => {
                        let (input, auto_run) = super::auto::auto_input(auto, &managed, self.gate.workspace().version())?;
                        *lock(&run.auto) = Some(auto_run);
                        input
                    }
                    None => {
                        *lock(&run.auto) = None;
                        JsValue::Null
                    }
                };
                // 선언이 있으면 이름별 부산물을 비운다(TS와 같다). 이미 `check()`마다 새로 만들지만 한 번 더 비워 앞 시도의 것이 남지 않게 한다
                if !(pages.is_empty() && tests.is_empty() && concurrency.is_empty()) {
                    lock(&run.pages).clear();
                }
                let summaries = pages
                    .iter()
                    .map(|page| {
                        let step_count = match page.prop("steps") {
                            Some(JsValue::Arr(steps)) => steps.len() as f64,
                            _ => 0.0,
                        };
                        Ok(jangseung_guard::js_json::object(vec![
                            ("service", page.prop("service").cloned()),
                            ("path", page.prop("path").cloned()),
                            ("mode", page.prop("mode").cloned()),
                            ("viewport", Some(page.prop("viewport").filter(|value| !matches!(value, JsValue::Null)).cloned().unwrap_or(JsValue::Null))),
                            ("stepCount", Some(JsValue::Num(step_count))),
                        ]))
                    })
                    .collect::<Res<Vec<_>>>()?;
                Ok(ok(vec![("pages", JsValue::Arr(summaries)), ("pageChecks", JsValue::Arr(pages)), ("auto", auto_input), ("tests", JsValue::Arr(items)), ("concurrency", JsValue::Arr(concurrency)), ("loads", empty()), ("property", empty())]))
            }
            "declaredExec" => {
                let service = text_of(request.prop("service"), "declaredExec의 service")?;
                let command = command_of(request.prop("command"), "declaredExec의 command")?;
                if !is_declared(&tests, &service, &command) {
                    return Err(hook_error("선언하지 않은 시험을 돌리라는 요청입니다"));
                }
                match self.run_exec(&service, command).await? {
                    Err(response) => Ok(response),
                    Ok(done) => {
                        // 가린 뒤 자른다(자른 뒤에 가리면 잘린 값이 가림 대상과 일치하지 않아 남는다)
                        let (stdout, stderr) = (tail_chars(self.redacted(&done.stdout), EXEC_OUTPUT_CAP), tail_chars(self.redacted(&done.stderr), EXEC_OUTPUT_CAP));
                        let mut pairs = Vec::new();
                        if let Some(code) = done.exit_code {
                            pairs.push(("exitCode", JsValue::Num(f64::from(code))));
                        }
                        pairs.push(("stdout", JsValue::Str(stdout)));
                        pairs.push(("stderr", JsValue::Str(stderr)));
                        Ok(ok(pairs))
                    }
                }
            }
            "declaredClearReports" => {
                let service = text_of(request.prop("service"), "declaredClearReports의 service")?;
                if !tests.iter().any(|test| test.service == service) {
                    return Err(hook_error("선언하지 않은 서비스의 보고서를 비우라는 요청입니다"));
                }
                let Some(entry) = managed_of(&managed)?.into_iter().find(|candidate| candidate.name == service) else { return Ok(ok(vec![])) };
                let command = clear_test_reports_command(&report_roots_for_includes(&entry.includes, CONTAINER_PROJECT_ROOT));
                match self.run_exec(&service, command).await? {
                    Err(response) => Ok(response),
                    // 종료 코드는 보지 않는다(TS `exec`는 0이 아니어도 던지지 않고, 이 콜백은 돌려주지 않는다)
                    Ok(_) => Ok(ok(vec![])),
                }
            }
            "declaredStats" => match self.guarded(|| self.effects.stats()).await {
                Err(_) => Ok(failed("취소돼 서비스 사용량을 읽지 않았습니다".to_owned(), false, false, vec![])),
                Ok(Err(failure)) => {
                    let failure = self.sandbox_failure(failure)?;
                    Ok(failed(failure.message, failure.platform, false, vec![]))
                }
                Ok(Ok(usages)) => {
                    let mut items = Vec::new();
                    for usage in &usages {
                        if usage.memory_limit_bytes.is_some_and(|bytes| !bytes.is_finite()) {
                            return Err(hook_error("메모리 한도가 유한한 수가 아닙니다"));
                        }
                        items.push(jangseung_guard::js_json::object(vec![
                            ("service", Some(JsValue::str(&usage.service))),
                            ("oomKilled", Some(JsValue::Bool(usage.oom_killed))),
                            ("memoryLimitBytes", usage.memory_limit_bytes.map(JsValue::Num)),
                        ]));
                    }
                    Ok(ok(vec![("usage", JsValue::Arr(items))]))
                }
            },
            "declaredRestart" => {
                let service = text_of(request.prop("service"), "declaredRestart의 service")?;
                if !tests.iter().any(|test| test.service == service) {
                    return Err(hook_error("선언하지 않은 서비스를 다시 띄우라는 요청입니다"));
                }
                match self.guarded(|| self.effects.restart(service)).await {
                    Err(_) => Ok(failed("취소돼 서비스를 다시 띄우지 않았습니다".to_owned(), false, false, vec![])),
                    Ok(Ok(())) => Ok(ok(vec![])),
                    Ok(Err(failure)) => {
                        let failure = self.sandbox_failure(failure)?;
                        Ok(failed(failure.message, failure.platform, false, vec![]))
                    }
                }
            }
            "declaredRedact" => {
                let text = text_of(request.prop("text"), "declaredRedact의 text")?;
                Ok(ok(vec![("text", JsValue::Str(self.redacted(&text)))]))
            }
            "declaredPageData" => {
                let Some(JsValue::Arr(names)) = request.prop("names") else { return Err(hook_error("declaredPageData의 names가 목록이 아닙니다")) };
                if names.iter().any(|name| name.as_str().is_none()) {
                    return Err(hook_error("declaredPageData의 names에 글이 아닌 항목이 있습니다"));
                }
                // 화면별 부산물(H6c-3a): 이번 `check()`가 모은 단계·로드 시간·막은 요청·경고
                let maps = lock(&run.pages);
                let items = names.iter().filter_map(JsValue::as_str).map(|name| maps.item(name)).collect();
                Ok(ok(vec![("items", JsValue::Arr(items))]))
            }
            "declaredThrowGraphError" => Err(hook_error(text_of(request.prop("message"), "declaredThrowGraphError의 message")?)),
            "declaredBaseline" => {
                let service = text_of(request.prop("service"), "declaredBaseline의 service")?;
                let command = command_of(request.prop("command"), "declaredBaseline의 command")?;
                if !is_declared(&tests, &service, &command) {
                    return Err(hook_error("선언하지 않은 시험의 기준 라벨을 묻는 요청입니다"));
                }
                Ok(ok(run.baseline_label_cached(&service, &command).await.answer()))
            }
            other => Err(hook_error(format!("이 엔진이 아직 구현하지 않은 게이트 콜백입니다: {other}"))),
        }
    }

    /// 컨테이너 안 명령 한 번. 끝났으면 `Ok(Ok(출력))`, 실패·취소·시간 초과는 `Ok(Err(ok:false 응답))`, 효과를 꽂지 않았으면 `Err`(fatal)다.
    /// 효과를 시작하기 전에 신호가 섰으면 시작하지 않고, 기다리는 동안 세 신호·시간 상한과 겨룬다(이기면 효과 Future는 버려진다)
    async fn run_exec(&self, service: &str, command: Vec<String>) -> Res<Result<ExecOutput, JsValue>> {
        let ms = self.options.test_timeout_ms;
        if !ms.is_finite() || ms <= 0.0 {
            return Err(hook_error("시험 시간 상한이 0보다 큰 유한한 수가 아닙니다"));
        }
        let limit = Duration::from_secs_f64(ms / 1000.0);
        match self.guarded(|| tokio::time::timeout(limit, self.effects.exec(service.to_owned(), command))).await {
            Err(_) => Ok(Err(failed("취소돼 컨테이너 안 명령을 끝까지 돌리지 않았습니다".to_owned(), false, false, vec![]))),
            Ok(Err(_elapsed)) => Ok(Err(failed(format!("명령이 {} 안에 끝나지 않아 중단했습니다", if ms >= 1000.0 { format!("{}초", (ms / 1000.0).round()) } else { format!("{}밀리초", ms.round()) }), false, false, vec![]))),
            Ok(Ok(Err(failure))) => {
                let failure = self.sandbox_failure(failure)?;
                Ok(Err(failed(failure.message, failure.platform, false, vec![])))
            }
            Ok(Ok(Ok(done))) => Ok(Ok(done)),
        }
    }
}
