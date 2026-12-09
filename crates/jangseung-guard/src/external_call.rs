//! edge 컨테이너 안에서 `edge.mjs` 뒤에 붙여 실행할 호출 대본(옛 TS: `packages/sandbox/src/docker/external-call.ts`, ADR-195 4f A4a).
//! 결과는 표준 출력의 마지막 줄 JSON이다. 감사 기록은 edge 본 프로세스의 표준 출력(`/proc/1/fd/1`)으로 보내
//! 샌드박스 서비스의 호출 기록과 한곳에 남긴다.
//!
//! 요청 값은 JSON 리터럴로만 넣으므로 코드로 해석되지 않는다. 그 JSON은 부르는 쪽이 만든다(Node는 `JSON.stringify`) —
//! 이 모듈은 받은 글자를 그대로 이어 붙일 뿐이라 따옴표·개행·NUL·`$`·역따옴표·역슬래시를 다시 해석하지 않는다.
//! 대본 본문(`CALL_BODY`)은 옛 TS 템플릿 리터럴을 풀어 쓴 것이고 바이트까지 같아야 했다(옛 TS는 #1558에서 지웠다. 지금은 아래 시험이 `edge.mjs`와 함께 `node`로 돌려 확인한다).

/// 요청 뒤에 붙는 고정 본문
const CALL_BODY: &str = r####"
const printResult = (result) => process.stdout.write('\n' + JSON.stringify(result) + '\n');
const writeAudit = (record) => {
  try {
    writeAuditLine('/proc/1/fd/1', JSON.stringify({ edge: 'api', ...record, at: new Date().toISOString() }) + '\n');
  } catch {}
};
const studioTarget = new URL(studioRequest.path, 'http://edge');
const studioMethod = studioRequest.method.toUpperCase();
const studioExternal = parseExternals(process.env.EDGE_EXTERNALS).find((item) => item.name === studioRequest.name);
const studioEntry = { caller: STUDIO_CALLER, via: studioRequest.via, target: studioRequest.name, method: studioMethod, path: studioTarget.pathname };
const refuse = (status, reason) => {
  writeAudit({ ...studioEntry, decision: 'deny', status, reason });
  printResult({ decision: 'deny', status, body: 'jangseung: ' + reason, masked: 0, reason });
};

if (!studioExternal) {
  refuse(404, '등록하지 않은 API입니다');
} else if (hasEncodedSeparator(studioTarget.pathname)) {
  refuse(403, '경로에 인코딩된 구분자나 ;가 있어 규칙을 검사할 수 없습니다');
} else if (!isAllowedCall(studioExternal.policy, STUDIO_CALLER, studioMethod, studioTarget.pathname)) {
  refuse(403, 'studio(에이전트 도구·API 탐색기)에 허용하지 않은 호출입니다');
} else {
  try {
    const body = studioRequest.body ? Buffer.from(studioRequest.body) : undefined;
    const headers = studioRequest.body ? { 'content-type': 'application/json' } : {};
    const result = await callUpstream(studioExternal, process.env, { method: studioMethod, pathname: studioTarget.pathname, search: studioTarget.search, headers, body });
    writeAudit({ ...studioEntry, decision: 'allow', status: result.status, masked: result.masked });
    printResult({ decision: 'allow', status: result.status, contentType: result.headers['content-type'], body: result.body.toString('utf8'), masked: result.masked });
  } catch (error) {
    if (error instanceof ApiPolicyError) refuse(error.status, error.message);
    else refuse(502, '사내 API에 연결하지 못했습니다 (' + (error?.code ?? error?.message ?? String(error)) + ')');
  }
}
"####;

/// `edge_script`는 `edge.mjs`의 내용, `request_json`은 `{ name, via, ...요청 }`를 JSON으로 쓴 글자(JS 리터럴로 그대로 들어간다)
pub fn external_call_script(edge_script: &str, request_json: &str) -> String {
    [
        // edge.mjs의 서버 시작 조건을 끈다. import는 끌어올려지지만 이 문장은 시작 조건 확인보다 먼저 실행된다
        "process.env.EDGE_MAIN = '0';",
        edge_script,
        "import { writeFileSync as writeAuditLine } from 'node:fs';",
        &format!("const studioRequest = {request_json};"),
        CALL_BODY,
    ]
    .join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 앞뒤_조각을_줄바꿈으로_잇는다() {
        let got = external_call_script("EDGE", r#"{"a":1}"#);
        let lines: Vec<&str> = got.splitn(5, '\n').collect();
        assert_eq!(lines[0], "process.env.EDGE_MAIN = '0';");
        assert_eq!(lines[1], "EDGE");
        assert_eq!(lines[2], "import { writeFileSync as writeAuditLine } from 'node:fs';");
        assert_eq!(lines[3], r#"const studioRequest = {"a":1};"#);
        assert!(lines[4].starts_with('\n') && lines[4].ends_with("}\n"));
    }

    #[test]
    fn 요청_글자는_해석하지_않고_그대로_넣는다() {
        let request = r#"{"body":"a'b\"c\nd\u0000$`\\${x} 😀"}"#;
        let got = external_call_script("", request);
        assert!(got.contains(&format!("const studioRequest = {request};\n")));
    }

    #[test]
    fn 본문의_개행_표기는_역슬래시_n_두_글자다() {
        // 옛 TS 템플릿의 `'\\n'`이 만든 글자. 실제 개행으로 바뀌면 출력 줄이 깨진다
        assert!(CALL_BODY.contains(r"process.stdout.write('\n' + JSON.stringify(result) + '\n')"));
        assert!(CALL_BODY.contains(r"+ '\n');"));
    }

    // 옛 TS 시험(external-call.test.ts)에서 옮긴 실행 시험. 대본의 실제 동작(정책·인증·가림·감사 줄 없이 마지막 줄 JSON)은 edge.mjs와 함께
    // node로 돌려야 확인된다. 이 시험만 `node`가 필요하다(CI와 개발 기계에는 있다). 없으면 조용히 건너뛰지 않고 실패한다
    const EDGE_MJS: &str = include_str!("../../../packages/sandbox/edge/edge.mjs");

    /// 요청을 한 번 받아 `phone`이 든 JSON을 돌려주고, 받은 Authorization 머리글을 내보내는 가짜 상위 서버
    fn spawn_upstream() -> (u16, std::sync::mpsc::Receiver<Option<String>>) {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { return };
                let mut buf = [0u8; 4096];
                let n = stream.read(&mut buf).unwrap_or(0);
                let head = String::from_utf8_lossy(&buf[..n]).to_string();
                let auth = head.lines().find_map(|l| l.to_ascii_lowercase().starts_with("authorization:").then(|| l.split_once(':').unwrap().1.trim().to_owned()));
                let _ = tx.send(auth);
                let body = r#"{"id":1,"phone":"010-1234-5678"}"#;
                let _ = write!(stream, "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}", body.len(), body);
            }
        });
        (port, rx)
    }

    /// 컨테이너에서처럼 표준 입력으로 받은 모듈을 실행하고 표준 출력의 마지막 줄 JSON을 돌려준다. 10초 안에 안 끝나면 죽이고 실패한다
    fn run_script(script: &str, env: &[(&str, String)]) -> serde_json::Value {
        use std::io::{Read, Write};
        let mut cmd = std::process::Command::new("node");
        cmd.args(["--input-type=module", "-"]).env_clear();
        if let Some(path) = std::env::var_os("PATH") {
            cmd.env("PATH", path);
        }
        for (k, v) in env {
            cmd.env(k, v);
        }
        let mut child = cmd.stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped()).spawn().expect("node를 실행하지 못했습니다");
        child.stdin.take().unwrap().write_all(script.as_bytes()).unwrap();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        let status = loop {
            if let Some(status) = child.try_wait().unwrap() {
                break status;
            }
            if std::time::Instant::now() > deadline {
                let _ = child.kill();
                panic!("대본이 10초 안에 끝나지 않았습니다");
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        };
        let (mut out, mut err) = (String::new(), String::new());
        child.stdout.take().unwrap().read_to_string(&mut out).unwrap();
        child.stderr.take().unwrap().read_to_string(&mut err).unwrap();
        assert!(status.success(), "종료 코드 {status:?}: {err}");
        serde_json::from_str(out.trim().lines().last().unwrap()).unwrap()
    }

    #[test]
    fn edge_서버를_띄우지_않고_studio_호출자로_정책_인증_가림을_적용해_마지막_줄에_결과를_낸다() {
        let (port, received) = spawn_upstream();
        let externals = serde_json::json!([{
            "name": "legacy-users",
            "baseUrl": format!("http://127.0.0.1:{port}"),
            "policy": {
                "allow": [{ "callers": ["studio"], "methods": ["GET"], "paths": ["/api/users/*"] }],
                "mask": ["phone"],
                "auth": { "header": "Authorization", "secret": "LEGACY_USERS_TOKEN", "prefix": "Bearer " }
            }
        }]);
        // edge 컨테이너 환경에는 EDGE_MAIN=1이 있다. 대본이 서버 시작을 끄지 못하면 포트를 잡고 끝나지 않는다
        let env = [("EDGE_MAIN", "1".to_owned()), ("EDGE_EXTERNALS", externals.to_string()), ("LEGACY_USERS_TOKEN", "tok_live_1234567890".to_owned())];
        let call = |via: &str, method: &str| {
            let request = serde_json::json!({ "name": "legacy-users", "via": via, "method": method, "path": "/api/users/1" });
            run_script(&external_call_script(EDGE_MJS, &request.to_string()), &env)
        };

        let allowed = call("agent", "GET");
        assert_eq!(allowed["decision"], "allow");
        assert_eq!(allowed["status"], 200);
        assert_eq!(allowed["masked"], 1);
        assert_eq!(allowed["body"], r#"{"id":1,"phone":"[가림]"}"#);
        assert_eq!(received.try_recv().unwrap().as_deref(), Some("Bearer tok_live_1234567890"));

        let denied = call("explorer", "DELETE");
        assert_eq!(denied["decision"], "deny");
        assert_eq!(denied["status"], 403);
        assert!(received.try_recv().is_err(), "거부한 호출이 상위 서버에 닿았습니다");
    }
}
