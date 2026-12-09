//! 세션 관문의 도구 목록(H7b-1, ADR-291, #1634). `packages/agent/src/gateway-tools.ts`의 `gatewayToolSpecs(project)`(= `buildTools(project)` 중 `SANDBOX_TOOLS`)를 옮겼다.
//! **도구는 아직 하나도 실행하지 않는다**: 목록을 내주고 호출은 모두 거절한다(실행은 H7b-2~6). 어디에도 잇지 않았다(관문을 띄우는 길은 터미널 열기의 성공 길이고 아직 501이다).
//!
//! 이 모듈은 **막는 쪽**이다. 목록에 오른 도구만 모델이 부를 수 있고, 안내 글(`terminal_gateway_note`)이 알려 주는 도구 이름도 같은 목록에서 나온다.
//! - 목록과 안내 글은 **같은 함수**(`engine_tool_specs`·`engine_tool_names`)의 결과다. 따로 만들면 목록에 없는 도구를 안내하거나, 안내하지 않은 도구가 열린다.
//! - `all_tool_specs`는 TS와 같은 목록(차등 벡터가 견준다)이고, `engine_tool_specs`는 거기서 이 엔진이 내줄 수 있는 것만 남긴다(`ToolSpec::supported`).
//!   `call_external_api`(외부 API 선언은 켜기가 거절한다, 결정 ①)와 `get_contract`(계약 선언은 켜기가 거절한다, 결정 ③)는 이 엔진이 내주지 않는다.
//! - TS와 다른 점(ADR-291): `restart_service`·`service_logs`의 `service` 열거값은 managed 서비스 이름뿐이다(부가 서비스는 거절 쪽, 결정 ②). 설명 글은 TS와 같다.
//! - 호출의 거절 글은 `gate_refusal`(목록 밖 → 시크릿 세션 → 목록을 모름, Node 순서)과 `refusal_for`(그 뒤 아직 실행하지 않는 도구)가 만든다. 판정 순서와 공통 처리는 `terminal_tool.rs`(H7b-2, ADR-292)가 하고, 본체를 옮기는 조각(H7b-3~)이 `ToolBody`를 바꾼다.
//!
//! 프로젝트 값의 모양이 Node가 읽는 모양이 아니면(Node는 거기서 던진다) 목록·안내 글을 지어 내지 않고 `Err`다.

use jangseung_guard::js_json::{self, object, JsValue};

/// 안내 글의 도구 이름 앞머리(`mcp__<서버 이름>__`). Node의 `SERVER`
pub const SERVER: &str = "b-studio";

/// 아직 실행하지 않는 도구를 부를 때의 거절 글 꼬리. 앞에 `[b-studio] <도구 이름>: `이 붙는다
pub const NOT_RUNNING_YET: &str = "이 도구는 아직 이 엔진에서 돌지 않습니다";
/// 시크릿을 쥔 세션의 도구 거절 글 꼬리(결정 ⑥). 시크릿 값이 가려지지 않은 채 도구 출력으로 나가는 길을 막는다
pub const SECRET_SESSION: &str = "시크릿이 있는 세션이라 도구를 실행하지 않습니다";
/// 목록에 없는 이름의 거절 글 꼬리(Node `runTerminalTool`의 글과 같다. H7b-2가 맞췄다)
pub const NOT_LISTED: &str = "터미널에 내주지 않는 도구입니다";
/// 목록을 만들지 못했을 때의 거절 글 꼬리(모르면 거절이다)
pub const LIST_UNKNOWN: &str = "도구 목록을 확인하지 못해 도구를 실행하지 않았습니다";

/// 목록의 도구 하나
pub struct ToolSpec {
    pub name: &'static str,
    /// 이 엔진이 내주는 도구인가(목록에 올리는가). 아니면 TS와 견주는 `all_tool_specs`에만 있다
    pub supported: bool,
    /// `{name, description, strict, input_schema}`(TS `tool()`이 만드는 값과 키 순서까지 같다)
    pub json: JsValue,
}

/// 프로젝트 값에서 목록이 읽는 것(Node `buildTools`가 읽는 `managed`·`external`)
struct Declared {
    services: Vec<String>,
    contract_services: Vec<String>,
    external_apis: Vec<String>,
}

fn read_declared(project: &JsValue) -> Result<Declared, String> {
    let Some(JsValue::Arr(managed)) = project.prop("managed") else { return Err("프로젝트 값의 managed를 읽지 못했습니다".to_owned()) };
    let (mut services, mut contract_services) = (Vec::with_capacity(managed.len()), Vec::new());
    for entry in managed {
        // `[name, service]` 꼴이어야 Node의 구조 분해와 `service.contract` 읽기가 던지지 않는다
        let JsValue::Arr(pair) = entry else { return Err("managed 항목이 [이름, 서비스] 꼴이 아닙니다".to_owned()) };
        let (Some(JsValue::Str(name)), Some(service)) = (pair.first(), pair.get(1)) else { return Err("managed 항목이 [이름, 서비스] 꼴이 아닙니다".to_owned()) };
        if matches!(service, JsValue::Null) {
            return Err("managed 항목의 서비스가 비어 있습니다".to_owned());
        }
        services.push(name.clone());
        if service.prop("contract").is_some_and(JsValue::truthy) {
            contract_services.push(name.clone());
        }
    }
    let external_apis = match project.prop("external") {
        None | Some(JsValue::Null) => Vec::new(),
        Some(JsValue::Arr(entries)) => {
            let mut names = Vec::with_capacity(entries.len());
            for entry in entries {
                let Some(JsValue::Str(name)) = (match entry {
                    JsValue::Arr(pair) => pair.first(),
                    _ => None,
                }) else {
                    return Err("external 항목이 [이름, 서비스] 꼴이 아닙니다".to_owned());
                };
                names.push(name.clone());
            }
            names
        }
        Some(_) => return Err("프로젝트 값의 external이 배열이 아닙니다".to_owned()),
    };
    Ok(Declared { services, contract_services, external_apis })
}

/// 프로젝트의 managed 서비스 이름들(안내 글이 적는다). 모양을 읽지 못하면 `Err`
pub fn service_names(project: &JsValue) -> Result<Vec<String>, String> {
    read_declared(project).map(|declared| declared.services)
}

// ───────────────────────── 목록 만들기 ─────────────────────────

fn text(value: &str) -> JsValue {
    JsValue::str(value)
}

fn fields(pairs: Vec<(&str, JsValue)>) -> JsValue {
    object(pairs.into_iter().map(|(key, value)| (key, Some(value))).collect())
}

fn texts(values: &[String]) -> JsValue {
    JsValue::Arr(values.iter().map(|value| text(value)).collect())
}

fn literals(values: &[&str]) -> JsValue {
    JsValue::Arr(values.iter().map(|value| text(value)).collect())
}

/// TS `tool(name, description, properties)`: 모든 필드가 필수이고 모르는 필드는 받지 않는다(strict)
fn tool(name: &'static str, supported: bool, description: &str, properties: Vec<(&'static str, JsValue)>) -> ToolSpec {
    let required = JsValue::Arr(properties.iter().map(|(key, _)| text(key)).collect());
    let input_schema = fields(vec![("type", text("object")), ("properties", fields(properties)), ("required", required), ("additionalProperties", JsValue::Bool(false))]);
    ToolSpec { name, supported, json: fields(vec![("name", text(name)), ("description", text(description)), ("strict", JsValue::Bool(true)), ("input_schema", input_schema)]) }
}

/// 서비스 이름 한 칸(TS의 `service`·`serviceOrAddon`). 열거값은 managed 이름뿐이다
fn service_field(description: &str, services: &[String]) -> JsValue {
    fields(vec![("type", text("string")), ("enum", texts(services)), ("description", text(description))])
}

fn string_field(description: &str) -> JsValue {
    fields(vec![("type", text("string")), ("description", text(description))])
}

const SERVICE_DESCRIPTION: &str = "Managed service name";
/// TS `serviceOrAddon`의 설명(부가 서비스를 말하지만 이 엔진은 열거값에 올리지 않는다, ADR-291)
const SERVICE_OR_ADDON_DESCRIPTION: &str =
    "Managed service name, or a supporting (addon) service declared in this project's own compose file, such as a database or a media server — never a service from another project.";

/// `gatewayToolSpecs(project)`와 같은 순서·글자의 목록(부가 서비스 열거값만 다르다). 프로젝트 값의 모양을 읽지 못하면 `Err`다
pub fn all_tool_specs(project: &JsValue) -> Result<Vec<ToolSpec>, String> {
    let declared = read_declared(project)?;
    let services = &declared.services;
    let mut specs = vec![
        tool(
            "run_in_service",
            true,
            "Run a command inside a service container (working directory is the service root). Times out after 3 minutes; do not start long-running servers.",
            vec![
                ("service", service_field(SERVICE_DESCRIPTION, services)),
                (
                    "command",
                    fields(vec![
                        ("type", text("array")),
                        ("items", fields(vec![("type", text("string"))])),
                        ("description", text("Program and arguments, e.g. [\"./gradlew\", \"test\"]. No shell expansion.")),
                    ]),
                ),
            ],
        ),
        tool(
            "restart_service",
            true,
            "Rebuild and restart a service, then wait until it is ready. Also works for this project's supporting (addon) services declared in its own compose file (for example a media server) — there is no readiness wait for those, since jangseung does not know their health-check contract. An addon database or a service the user turned off is refused; ask the user instead.",
            vec![("service", service_field(SERVICE_OR_ADDON_DESCRIPTION, services))],
        ),
        tool(
            "service_logs",
            true,
            "Show recent log lines of a service, including this project's supporting (addon) services such as a database or a media server. Use this before concluding that a failing addon container has no logs you can look at.",
            vec![
                ("service", service_field(SERVICE_OR_ADDON_DESCRIPTION, services)),
                ("lines", fields(vec![("type", text("integer")), ("description", text("Number of recent lines (1-400)."))])),
            ],
        ),
        tool(
            "service_stats",
            true,
            "Show CPU and memory usage, limits, and exit status of every container in the sandbox, including supporting services such as the database. Exit code 137 or \"memory limit exceeded\" means the container ran out of memory.",
            vec![],
        ),
        tool(
            "http_request",
            true,
            "Send an HTTP request to a running service.",
            vec![
                ("service", service_field(SERVICE_DESCRIPTION, services)),
                ("method", fields(vec![("type", text("string")), ("enum", literals(&["GET", "POST", "PUT", "PATCH", "DELETE"]))])),
                ("path", string_field("Path starting with \"/\", including any query string.")),
                ("body", string_field("JSON request body, or an empty string for none.")),
            ],
        ),
    ];
    if !declared.external_apis.is_empty() {
        specs.push(tool(
            "call_external_api",
            false,
            "Call a registered internal API through the jangseung policy proxy. The same access rules, authentication, and response masking apply as when service code calls http://<api>/.",
            vec![
                ("api", fields(vec![("type", text("string")), ("enum", texts(&declared.external_apis)), ("description", text("Registered API name"))])),
                ("method", fields(vec![("type", text("string")), ("enum", literals(&["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]))])),
                ("path", string_field("Path starting with \"/\", including any query string.")),
                ("body", string_field("JSON request body, or an empty string for none.")),
            ],
        ));
    }
    if !declared.contract_services.is_empty() {
        specs.push(tool(
            "get_contract",
            false,
            "Summarize the service's current OpenAPI contract (operations and schemas), extracted from the running server.",
            vec![("service", service_field("Service that exposes an OpenAPI contract", &declared.contract_services))],
        ));
    }
    Ok(specs)
}

/// 이 엔진이 내주는 도구의 목록. **목록 JSON과 안내 글의 도구 이름은 모두 이 함수에서 나온다**
pub fn engine_tool_specs(project: &JsValue) -> Result<Vec<ToolSpec>, String> {
    Ok(all_tool_specs(project)?.into_iter().filter(|spec| spec.supported).collect())
}

/// 이 엔진이 내주는 도구 이름(순서는 목록과 같다)
pub fn engine_tool_names(project: &JsValue) -> Result<Vec<&'static str>, String> {
    Ok(engine_tool_specs(project)?.iter().map(|spec| spec.name).collect())
}

/// `[{name, description, strict, input_schema}]`의 JSON 글(`JSON.stringify`와 같은 글자). 도구 서버(`ListTools`)가 요청마다 읽는다
pub fn specs_json(specs: &[ToolSpec]) -> String {
    js_json::stringify(&JsValue::Arr(specs.iter().map(|spec| spec.json.clone()).collect()))
}

/// 이 세션이 내주는 도구 목록의 JSON 글. 요청마다 새로 만든다
pub fn engine_tools_json(project: &JsValue) -> Result<String, String> {
    engine_tool_specs(project).map(|specs| specs_json(&specs))
}

// ───────────────────────── 거절 ─────────────────────────

/// 세션이 시크릿을 쥐고 있는가(결정 ⑥). **막는 쪽**이라 모르면 쥔 것으로 본다: `secrets`가 빈 배열이 아니거나 없거나 배열이 아니면, 원문 `spec.secrets`가 비어 있지 않으면 쥔 것이다.
/// 지금은 켜기가 시크릿 선언을 거절하므로 닿지 않는다. 그 거절이 풀리는 날 값이 가려지지 않은 채 도구 출력으로 나가는 길을 막는다
pub fn holds_secrets(project: &JsValue) -> bool {
    match project.prop("secrets") {
        Some(JsValue::Arr(items)) if items.is_empty() => {}
        _ => return true,
    }
    match project.prop("spec").and_then(|spec| spec.prop("secrets")) {
        None | Some(JsValue::Null) => false,
        Some(JsValue::Arr(items)) => !items.is_empty(),
        Some(JsValue::Obj(declared)) => !declared.entries().is_empty(),
        Some(_) => true,
    }
}

/// 목록과 시크릿으로 거절하는 글(H7b-2의 3번 칸). **목록 확인이 먼저**다(Node `runTerminalTool`의 순서: 목록에 없으면 시크릿 여부와 상관없이 "내주지 않는" 글).
/// 통과하면 `None`이다. 모르면 거절이다: 목록을 만들지 못하면 `LIST_UNKNOWN`, 시크릿 확인은 모르면 쥔 것으로 본다(`holds_secrets`)
pub fn gate_refusal(project: &JsValue, name: &str) -> Option<String> {
    let reason = match engine_tool_names(project) {
        Err(_) => LIST_UNKNOWN,
        Ok(names) if !names.contains(&name) => NOT_LISTED,
        Ok(_) if holds_secrets(project) => SECRET_SESSION,
        Ok(_) => return None,
    };
    Some(format!("[jangseung] {name}: {reason}"))
}

/// 도구를 실행하지 않는 처리기의 거절 글: `gate_refusal`을 지나도 아직 실행하지 않는다(통과시키는 갈래가 없다)
pub fn refusal_for(project: &JsValue, name: &str) -> String {
    gate_refusal(project, name).unwrap_or_else(|| format!("[jangseung] {name}: {NOT_RUNNING_YET}"))
}
