use std::path::PathBuf;
use std::time::Duration;

/// 요청을 처리하는 엔진. 기본은 Node(앞단은 요청을 넘긴다)다. `rust`는 시험용이다: Node를 띄우지 않고 앞단이 읽기 라우트를 직접 답하며 나머지는 501이다
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EngineKind {
    Node,
    Rust,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Config {
    pub engine: EngineKind,
    pub port: u16,
    pub hostname: String,
    /// 소켓을 둘 폴더(권한 0700)
    pub run_dir: PathBuf,
    /// Node가 /api/health에 200을 줄 때까지 기다리는 한도
    pub ready_timeout: Duration,
    /// 시험용: Node를 띄우지 않고 이미 듣고 있는 이 소켓에 붙는다
    pub upstream_socket: Option<PathBuf>,
    /// Node를 띄우는 명령(`--` 뒤). 앞단이 `--socket <경로>`를 덧붙인다
    pub node_command: Vec<String>,
    /// 서버가 되기 전에 커널 잠금(flock)을 잡을 파일(ADR-308). 없으면 잠금을 쓰지 않는다
    pub lock_file: Option<PathBuf>,
    /// 잠금이 비었는지만 보고 끝낸다(`jangseung launch`가 서버를 띄울지 정할 때 쓴다). `--lock-file`이 있어야 한다
    pub probe_lock: bool,
}

/// 인자 → 환경 변수(PORT·HOSTNAME) → 3000·127.0.0.1 차례다(apps/studio/server/main.ts의 serverAddress와 같다).
/// `--` 뒤는 Node를 띄우는 명령이다
pub fn parse(args: &[String], env: &dyn Fn(&str) -> Option<String>) -> Result<Config, String> {
    let (own, node_command) = match args.iter().position(|a| a == "--") {
        Some(at) => (&args[..at], args[at + 1..].to_vec()),
        None => (args, Vec::new()),
    };
    let mut port: Option<String> = None;
    let mut hostname: Option<String> = None;
    let mut run_dir: Option<PathBuf> = None;
    let mut ready_secs: Option<String> = None;
    let mut upstream_socket: Option<PathBuf> = None;
    let mut engine_name: Option<String> = None;
    let mut lock_file: Option<PathBuf> = None;
    let mut probe_lock = false;
    let mut iter = own.iter();
    while let Some(arg) = iter.next() {
        let mut value = |name: &str| iter.next().cloned().ok_or_else(|| format!("{name} 값이 없습니다"));
        match arg.as_str() {
            "--port" | "-p" => port = Some(value(arg)?),
            "--hostname" | "-H" => hostname = Some(value(arg)?),
            "--run-dir" => run_dir = Some(PathBuf::from(value(arg)?)),
            "--ready-timeout-secs" => ready_secs = Some(value(arg)?),
            "--upstream-socket" => upstream_socket = Some(PathBuf::from(value(arg)?)),
            "--engine" => engine_name = Some(value(arg)?),
            "--lock-file" => lock_file = Some(PathBuf::from(value(arg)?)),
            "--probe-lock" => probe_lock = true,
            other => return Err(format!("알 수 없는 인자입니다: {other}")),
        }
    }

    if probe_lock {
        // 잠금만 보고 끝난다. 다른 인자와 섞이면 무엇이 쓰일지 헷갈리므로 거절한다
        if lock_file.is_none() {
            return Err("--probe-lock에는 --lock-file이 있어야 합니다".to_string());
        }
        if engine_name.is_some() || !node_command.is_empty() || upstream_socket.is_some() {
            return Err("--probe-lock에는 --engine·--upstream-socket·`-- <Node 명령>`을 함께 쓸 수 없습니다".to_string());
        }
        return Ok(Config { engine: EngineKind::Node, port: 0, hostname: String::new(), run_dir: PathBuf::new(), ready_timeout: Duration::ZERO, upstream_socket: None, node_command, lock_file, probe_lock });
    }
    let engine = match engine_name.as_deref() {
        None | Some("node") => EngineKind::Node,
        Some("rust") => EngineKind::Rust,
        Some(other) => return Err(format!("알 수 없는 엔진입니다: {other} (node나 rust)")),
    };
    // rust 엔진은 Node를 띄우지도 붙이지도 않는다. 모르는 조합을 조용히 넘기지 않고 거절한다(Node 명령이나 소켓이 있는데 쓰이지 않으면 사용자는 Node가 처리한다고 믿는다)
    if engine == EngineKind::Rust {
        if !node_command.is_empty() {
            return Err("--engine rust에는 `-- <Node 명령>`을 함께 쓸 수 없습니다: 이 엔진은 Node를 띄우지 않습니다".to_string());
        }
        if upstream_socket.is_some() {
            return Err("--engine rust에는 --upstream-socket을 함께 쓸 수 없습니다: 이 엔진은 Node에 붙지 않습니다".to_string());
        }
        if lock_file.is_some() {
            return Err("--engine rust에는 --lock-file을 함께 쓸 수 없습니다: 이 엔진에는 아직 잠금이 없습니다".to_string());
        }
        if run_dir.is_some() || ready_secs.is_some() {
            return Err("--engine rust에는 --run-dir·--ready-timeout-secs를 함께 쓸 수 없습니다: 소켓도 Node도 없습니다".to_string());
        }
    }

    let raw_port = port.or_else(|| env("PORT")).unwrap_or_else(|| "3000".to_string());
    let port: u16 = raw_port.parse().map_err(|_| format!("포트 값이 올바르지 않습니다: {raw_port}"))?;
    let hostname = hostname.or_else(|| env("HOSTNAME")).unwrap_or_else(|| "127.0.0.1".to_string());
    let ready_timeout = match ready_secs {
        None => Duration::from_secs(80),
        Some(raw) => Duration::from_secs(raw.parse().map_err(|_| format!("--ready-timeout-secs 값이 올바르지 않습니다: {raw}"))?),
    };
    let run_dir = match run_dir {
        Some(dir) => dir,
        // rust 엔진은 소켓 폴더를 쓰지 않는다
        None if engine == EngineKind::Rust => PathBuf::new(),
        None => {
            match env("HOME").filter(|h| !h.is_empty()) {
                Some(home) => PathBuf::from(jangseung_guard::data_dir::pick(&format!("{home}/.cache"), "launch", false)).join("run"),
                // 시험용 붙이기 모드는 소켓 폴더를 쓰지 않는다
                None if upstream_socket.is_some() => PathBuf::new(),
                None => return Err("소켓 폴더를 정할 수 없습니다: --run-dir도 HOME도 없습니다".to_string()),
            }
        }
    };
    if engine == EngineKind::Node && node_command.is_empty() && upstream_socket.is_none() {
        return Err("Node를 띄울 명령이 없습니다: `-- <명령> [인자...]`로 적으세요".to_string());
    }
    Ok(Config { engine, port, hostname, run_dir, ready_timeout, upstream_socket, node_command, lock_file, probe_lock })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }
    fn no_env(_: &str) -> Option<String> {
        None
    }

    #[test]
    fn 기본값은_3000과_127_0_0_1() {
        let c = parse(&args(&["--", "node", "main.js"]), &|k| (k == "HOME").then(|| "/home/u".to_string())).unwrap();
        assert_eq!((c.port, c.hostname.as_str()), (3000, "127.0.0.1"));
        assert_eq!(c.run_dir, PathBuf::from("/home/u/.cache/jangseung/launch/run"));
        assert_eq!(c.node_command, vec!["node", "main.js"]);
    }

    #[test]
    fn 인자가_환경_변수보다_앞선다() {
        let env = |k: &str| match k {
            "PORT" => Some("4000".to_string()),
            "HOSTNAME" => Some("envhost".to_string()),
            "HOME" => Some("/h".to_string()),
            _ => None,
        };
        let c = parse(&args(&["--port", "5000", "-H", "argshost", "--", "n"]), &env).unwrap();
        assert_eq!((c.port, c.hostname.as_str()), (5000, "argshost"));
        let c = parse(&args(&["--", "n"]), &env).unwrap();
        assert_eq!((c.port, c.hostname.as_str()), (4000, "envhost"));
    }

    #[test]
    fn 잘못된_포트와_빠진_명령은_거절한다() {
        assert!(parse(&args(&["--port", "70000", "--", "n"]), &no_env).is_err());
        assert!(parse(&args(&["--port", "abc", "--", "n"]), &no_env).is_err());
        // Node 명령도 시험용 소켓도 없으면 띄울 것이 없다
        assert!(parse(&args(&["--run-dir", "/r"]), &no_env).is_err());
        assert!(parse(&args(&["--run-dir", "/r", "--upstream-socket", "/s"]), &no_env).is_ok());
        // 알 수 없는 인자는 조용히 넘기지 않는다
        assert!(parse(&args(&["--nope", "--", "n"]), &no_env).is_err());
    }

    #[test]
    fn 엔진은_기본이_node이고_rust는_node_명령과_소켓과_함께_쓰지_못한다() {
        let c = parse(&args(&["--", "n"]), &|k| (k == "HOME").then(|| "/h".to_string())).unwrap();
        assert_eq!(c.engine, EngineKind::Node);
        let c = parse(&args(&["--engine", "node", "--", "n"]), &|k| (k == "HOME").then(|| "/h".to_string())).unwrap();
        assert_eq!(c.engine, EngineKind::Node);
        // rust: Node 명령도 소켓도 소켓 폴더도 필요 없다. HOME이 없어도 된다
        let c = parse(&args(&["--engine", "rust", "--port", "0"]), &no_env).unwrap();
        assert_eq!(c.engine, EngineKind::Rust);
        assert!(c.node_command.is_empty() && c.upstream_socket.is_none());
        // 함께 오면 거절한다
        assert!(parse(&args(&["--engine", "rust", "--", "node", "main.js"]), &no_env).is_err());
        assert!(parse(&args(&["--engine", "rust", "--upstream-socket", "/s"]), &no_env).is_err());
        assert!(parse(&args(&["--engine", "rust", "--run-dir", "/r"]), &no_env).is_err());
        assert!(parse(&args(&["--engine", "rust", "--ready-timeout-secs", "5"]), &no_env).is_err());
        // 모르는 엔진 이름과 값 없음
        assert!(parse(&args(&["--engine", "go", "--", "n"]), &no_env).is_err());
        assert!(parse(&args(&["--engine", "Rust", "--", "n"]), &no_env).is_err());
        assert!(parse(&args(&["--engine"]), &no_env).is_err());
        // node인데 명령이 없으면 지금처럼 거절한다
        assert!(parse(&args(&["--engine", "node", "--run-dir", "/r"]), &no_env).is_err());
    }

    #[test]
    fn 폴더_안_정하면_홈이_없을_때_거절한다() {
        assert!(parse(&args(&["--", "n"]), &no_env).is_err());
        assert!(parse(&args(&["--run-dir", "/r", "--", "n"]), &no_env).is_ok());
        assert!(parse(&args(&["--upstream-socket", "/s"]), &no_env).is_ok());
    }

    #[test]
    fn 잠금_인자는_짝이_맞아야_한다() {
        let c = parse(&args(&["--lock-file", "/l", "--", "n"]), &|k| (k == "HOME").then(|| "/h".to_string())).unwrap();
        assert_eq!((c.lock_file, c.probe_lock), (Some(PathBuf::from("/l")), false));
        let c = parse(&args(&["--probe-lock", "--lock-file", "/l"]), &no_env).unwrap();
        assert!(c.probe_lock);
        // 잠금 파일 없이 보기, 다른 인자와 섞기, rust 엔진과 섞기는 거절한다
        assert!(parse(&args(&["--probe-lock"]), &no_env).is_err());
        assert!(parse(&args(&["--probe-lock", "--lock-file", "/l", "--", "n"]), &no_env).is_err());
        assert!(parse(&args(&["--probe-lock", "--lock-file", "/l", "--engine", "node"]), &no_env).is_err());
        assert!(parse(&args(&["--engine", "rust", "--lock-file", "/l"]), &no_env).is_err());
        assert!(parse(&args(&["--lock-file"]), &no_env).is_err());
    }
}
