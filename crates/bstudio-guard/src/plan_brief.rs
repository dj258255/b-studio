//! 레인 계약의 프롬프트 글자(ADR-191 3단계 3m). 옛 `lane-contracts.ts`의 `buildContractSystem`·`buildContractUser`.
//! 계획 요약(`plan-brief.ts`)의 판정·프롬프트는 채팅 경로와 함께 지웠다.
//!
//! 모델 호출·zod 스키마·상수(계약 수 상한)는 TS에 남고, 상수는 인자로 받아 프롬프트에 그대로 쓴다(두 곳에서 따로 정하지 않는다).
//! `LoadedProject`·`TaskLane`은 통째로 받지 않고 읽는 필드만 JSON으로 받는다. 값이 없는 필드(undefined)는 템플릿 글자처럼 `undefined`로 적는다.
//!
//! 의도한 차이: 짝 없는 서로게이트는 napi 경계에서 U+FFFD가 된다(다른 조각과 같다).

use crate::js;
use crate::js_json::JsValue;

/// 템플릿 글자 `${value}`: 없으면 `undefined`
fn show(value: Option<&JsValue>) -> String {
    value.map_or_else(|| "undefined".to_owned(), JsValue::to_js_string)
}

/// `project.managed.map(([name, service]) => `- ${name}: ${service.template}, 폴더 ${service.path}`).join('\n')`
fn services_text(project: &JsValue) -> Result<String, String> {
    let managed = match project.prop("managed") {
        Some(JsValue::Arr(items)) => items,
        _ => return Err("managed가 배열이 아닙니다".into()),
    };
    let mut lines = Vec::with_capacity(managed.len());
    for entry in managed {
        let (name, service) = match entry {
            JsValue::Arr(pair) if pair.len() >= 2 => (&pair[0], &pair[1]),
            _ => return Err("managed 항목이 [이름, 서비스] 쌍이 아닙니다".into()),
        };
        if !matches!(service, JsValue::Obj(_)) {
            return Err("managed 서비스가 객체가 아닙니다".into());
        }
        lines.push(format!("- {}: {}, 폴더 {}", name.to_js_string(), show(service.prop("template")), show(service.prop("path"))));
    }
    Ok(lines.join("\n"))
}

/// 레인 계약 시스템 프롬프트. `project` = `{ name, managed: [[이름, { template, path }]] }`
pub fn build_contract_system(project: &JsValue, max_contracts: f64) -> Result<String, String> {
    let services = services_text(project)?;
    let name = show(project.prop("name"));
    let max_text = js::number_to_string(max_contracts);
    let mut out = String::new();
    out.push_str(r#"You write the interface contracts between parallel coding agents for project ""#);
    out.push_str(&name);
    out.push_str(r#"".
Services:
"#);
    out.push_str(&services);
    out.push_str(r#"

The agents run at the same time in separate workspaces and cannot see each other's code. Write down ONLY the interfaces where two agents must agree: an endpoint one agent serves and another calls, the shape of that response, a field name both sides use.
Reply with ONLY a JSON object: {"contracts":[{"body":"...","refs":["..."]}]}
Rules:
- Each body is one interface, in exactly this shape: "GET /api/books/{id} → 200 JSON, 404 if missing. Fields: id(number), title(string), authors(array of {name(string)}), note(string|null)"
- Name every field exactly, with its type (string, number, boolean, array, object, null) and say whether a value is a list or a map (for example "countsByGenre(object map: genre→count)").
- Include the request (method, path, query or body fields) and the response status codes.
- Do not write anything only one agent uses: private helpers, internal state, styling, refactors.
- refs are the paths this interface belongs to (the api path, or a file both sides touch).
- If no two agents share an interface, reply {"contracts":[]}.
- At most "#);
    out.push_str(&max_text);
    out.push_str(r#" contracts. Do not invent interfaces the request does not imply."#);
    Ok(out)
}

/// 레인별 작업 요청과 쓰기 경로 요약. `lanes` = `[{ id, paths: [..], tasks: [{ id, title, request }] }]`
pub fn build_contract_user(request: &str, lanes: &JsValue) -> Result<String, String> {
    let lanes = match lanes {
        JsValue::Arr(items) => items,
        _ => return Err("레인 목록이 배열이 아닙니다".into()),
    };
    let mut lane_lines = Vec::with_capacity(lanes.len());
    for lane in lanes {
        let tasks = match lane.prop("tasks") {
            Some(JsValue::Arr(items)) => items,
            _ => return Err("레인의 tasks가 배열이 아닙니다".into()),
        };
        let paths = match lane.prop("paths") {
            Some(JsValue::Arr(items)) => items.iter().map(|p| if matches!(p, JsValue::Null) { String::new() } else { p.to_js_string() }).collect::<Vec<_>>().join(", "),
            _ => return Err("레인의 paths가 배열이 아닙니다".into()),
        };
        let task_lines: Vec<String> = tasks
            .iter()
            .map(|task| format!("  · {} ({}): {}", show(task.prop("id")), show(task.prop("title")), show(task.prop("request"))))
            .collect();
        lane_lines.push(format!("- {} · 쓰기 경로: {}\n{}", show(lane.prop("id")), paths, task_lines.join("\n")));
    }
    Ok(format!("전체 요청: {request}\n\n레인 (동시에 실행되고 서로의 코드를 보지 못합니다):\n{}", lane_lines.join("\n")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::js_json;

    fn parse(text: &str) -> JsValue {
        js_json::parse(text).unwrap()
    }

    #[test]
    fn 값이_없는_필드는_undefined로_적는다() {
        let project = parse(r#"{"name":"p","managed":[["web",{"path":"web"}]]}"#);
        let out = build_contract_system(&project, 6.0).unwrap();
        assert!(out.contains("- web: undefined, 폴더 web"));
        assert!(out.contains("At most 6 contracts."));
        assert!(build_contract_system(&parse(r#"{"name":"p"}"#), 6.0).is_err());
    }

    #[test]
    fn 레인_요약은_경로와_작업을_줄로_적는다() {
        let lanes = parse(r#"[{"id":"api","paths":["a",null,"b"],"tasks":[{"id":"t1","title":"T","request":"R"}]}]"#);
        let out = build_contract_user("요청", &lanes).unwrap();
        assert!(out.ends_with("- api · 쓰기 경로: a, , b\n  · t1 (T): R"));
        assert!(build_contract_user("요청", &parse("[]")).unwrap().ends_with("보지 못합니다):\n"));
    }
}
