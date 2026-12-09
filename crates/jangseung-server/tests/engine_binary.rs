//! 실행 파일 시험: `--engine rust`는 Node 없이 뜨고(ADR-255), 모르는 조합은 뜨기 전에 거절한다
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::process::{Command, Stdio};

const BIN: &str = env!("CARGO_BIN_EXE_jangseung-server");

fn put(root: &std::path::Path) {
    let file = root.join("a/.git/b-studio/session.json");
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    let mut dead = Command::new("true").spawn().unwrap();
    let pid = dead.id();
    dead.wait().unwrap();
    std::fs::write(
        file,
        format!(r#"{{"version":1,"savedAt":"2026-11-01T00:00:00.000Z","owner":{{"pid":{pid}}},"snapshot":{{"id":"a","projectId":"p","projectName":"p","workDir":"/w/a","status":"stopped","mode":"claude-code","running":false,"owner":"dev","services":[],"checkpoints":[]}},"history":[],"demoIndex":0,"sourceDirtyFiles":0,"sandbox":{{"id":"studio-p-abc123","provider":"local-docker"}}}}"#),
    )
    .unwrap();
}

fn get(port: u16, target: &str) -> String {
    get_with(port, target, None)
}

/// 로컬 토큰 쿠키를 싣는 GET(쿠키 값이 None이면 쿠키 없음)
fn get_with(port: u16, target: &str, token: Option<&str>) -> String {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
    let cookie = token.map_or(String::new(), |value| format!("Cookie: b_studio_local={value}\r\n"));
    write!(stream, "GET {target} HTTP/1.1\r\nHost: localhost:3000\r\n{cookie}Connection: close\r\n\r\n").unwrap();
    let mut text = String::new();
    stream.read_to_string(&mut text).unwrap();
    text
}

/// 엔진을 Node 없이 띄운다. 토큰 파일은 `token_file` 자리에 만든다(실제 ~/.cache에 쓰지 않는다)
fn spawn_engine(dir: &std::path::Path, token_file: &std::path::Path) -> (Engine, u16) {
    let mut child = Command::new(BIN)
        .args(["--engine", "rust", "--port", "0", "--hostname", "127.0.0.1"])
        .env_clear()
        .env("HOME", dir)
        .env("JANGSEUNG_SESSIONS_DIR", dir)
        .env("JANGSEUNG_LOCAL_TOKEN_FILE", token_file)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let stdout = child.stdout.take().unwrap();
    let engine = Engine(Some(child));
    let line = BufReader::new(stdout).lines().next().unwrap().unwrap();
    let port: u16 = line.rsplit(':').next().unwrap().trim().parse().unwrap();
    (engine, port)
}

/// 시험이 중간에 실패해도 엔진이 남지 않게 한다(남으면 cargo의 출력 통로가 닫히지 않는다)
struct Engine(Option<std::process::Child>);

impl Engine {
    fn stop(mut self) {
        let mut child = self.0.take().unwrap();
        unsafe { libc::kill(child.id() as i32, libc::SIGTERM) };
        assert!(child.wait().unwrap().success());
    }
}

impl Drop for Engine {
    fn drop(&mut self) {
        if let Some(mut child) = self.0.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

#[test]
fn rust_엔진은_node_없이_뜨고_세션을_답하고_신호로_끝난다() {
    let dir = tempfile::Builder::new().prefix("bs").tempdir_in("/tmp").unwrap();
    put(dir.path());
    let token_file = dir.path().join("launch/local-token");
    // PATH에 node가 없어도 뜬다(Node를 띄우지 않는다)
    let (child, port) = spawn_engine(dir.path(), &token_file);
    // 인증 없는 서버는 로컬 토큰 쿠키가 있는 요청에만 세션을 답한다
    let token = std::fs::read_to_string(&token_file).unwrap();
    let token = token.trim_end();
    let list = get_with(port, "/api/sessions", Some(token));
    assert!(list.starts_with("HTTP/1.1 200"), "{list}");
    assert!(list.contains(r#""id":"a""#), "{list}");
    assert!(get_with(port, "/api/projects", Some(token)).starts_with("HTTP/1.1 501"));
    child.stop();
}

#[test]
fn 엔진이_뜨면_토큰_파일이_있고_쿠키가_없거나_틀리면_세션을_받지_못한다() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::Builder::new().prefix("bs").tempdir_in("/tmp").unwrap();
    put(dir.path());
    let token_file = dir.path().join("launch/local-token");
    let (child, port) = spawn_engine(dir.path(), &token_file);
    let text = std::fs::read_to_string(&token_file).unwrap();
    assert_eq!(text.len(), 65, "{text:?}");
    assert!(text.ends_with('\n') && text[..64].bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)), "{text:?}");
    let mode = |path: &std::path::Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
    assert_eq!((mode(&token_file), mode(token_file.parent().unwrap())), (0o600, 0o700));
    let token = text.trim_end().to_string();

    // 쿠키가 없거나 틀리면 세션 데이터를 받지 못한다(Node와 같은 403 거절 응답)
    for cookie in [None, Some("x".repeat(64)), Some(format!("{token}0")), Some(token[..63].to_string())] {
        for target in ["/api/sessions", "/api/sessions/a", "/api/sessions/a/events"] {
            let response = get_with(port, target, cookie.as_deref());
            assert!(response.starts_with("HTTP/1.1 403"), "{cookie:?} {target}: {response}");
            assert!(response.contains("로컬 토큰이 있는 요청만 받습니다"), "{response}");
            assert!(!response.contains("projectId"), "{response}");
        }
    }
    // 맞는 쿠키면 받는다. 상태 확인은 쿠키 없이 열린다
    assert!(get_with(port, "/api/sessions/a", Some(&token)).starts_with("HTTP/1.1 200"));
    assert!(get(port, "/api/health").starts_with("HTTP/1.1 200"));
    child.stop();

    // 다시 띄우면 새 값이다. 옛 값은 받지 못한다
    let (child, port) = spawn_engine(dir.path(), &token_file);
    let second = std::fs::read_to_string(&token_file).unwrap();
    assert_ne!(second.trim_end(), token);
    assert!(get_with(port, "/api/sessions", Some(&token)).starts_with("HTTP/1.1 403"));
    assert!(get_with(port, "/api/sessions", Some(second.trim_end())).starts_with("HTTP/1.1 200"));
    child.stop();
}

#[test]
fn 토큰_파일_자리의_링크는_따라가지_않는다() {
    let dir = tempfile::Builder::new().prefix("bs").tempdir_in("/tmp").unwrap();
    put(dir.path());
    let victim = dir.path().join("victim");
    std::fs::write(&victim, "원본").unwrap();
    let launch = dir.path().join("launch");
    std::fs::create_dir(&launch).unwrap();
    let token_file = launch.join("local-token");
    std::os::unix::fs::symlink(&victim, &token_file).unwrap();
    let (child, _) = spawn_engine(dir.path(), &token_file);
    assert_eq!(std::fs::read_to_string(&victim).unwrap(), "원본");
    assert_eq!(std::fs::read_to_string(&token_file).unwrap().len(), 65);
    child.stop();
}

#[test]
fn 토큰_폴더가_링크이거나_자리를_정할_수_없거나_쓸_수_없으면_뜨지_않는다() {
    let dir = tempfile::Builder::new().prefix("bs").tempdir_in("/tmp").unwrap();
    put(dir.path());
    // 뜨지 않아야 하는 경우다. 떠 버리면(시험이 잡아야 할 결함) 영원히 도는 프로세스가 되므로 10초 안에 안 끝나면 죽이고 실패로 센다
    let run = |token_env: Option<&str>| -> std::process::Output {
        let mut command = Command::new(BIN);
        command.args(["--engine", "rust", "--port", "0", "--hostname", "127.0.0.1"]).env_clear().env("HOME", dir.path()).env("JANGSEUNG_SESSIONS_DIR", dir.path());
        if let Some(value) = token_env {
            command.env("JANGSEUNG_LOCAL_TOKEN_FILE", value);
        }
        let mut child = command.stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while child.try_wait().unwrap().is_none() {
            if std::time::Instant::now() > deadline {
                child.kill().unwrap();
                let output = child.wait_with_output().unwrap();
                panic!("뜨지 않아야 하는데 10초 넘게 떠 있었다: {}", String::from_utf8_lossy(&output.stdout));
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        child.wait_with_output().unwrap()
    };
    // 폴더가 링크다
    let real = dir.path().join("real");
    std::fs::create_dir(&real).unwrap();
    let link = dir.path().join("link");
    std::os::unix::fs::symlink(&real, &link).unwrap();
    let output = run(Some(link.join("local-token").to_str().unwrap()));
    assert!(!output.status.success() && String::from_utf8_lossy(&output.stderr).contains("[b-studio 앞단]"), "{output:?}");
    assert_eq!(std::fs::read_dir(&real).unwrap().count(), 0);
    // 상대 경로
    let output = run(Some("rel/token"));
    assert!(!output.status.success() && String::from_utf8_lossy(&output.stderr).contains("로컬 토큰"), "{}", String::from_utf8_lossy(&output.stderr));
    // 쓸 수 없다(폴더 자리가 일반 파일이다)
    std::fs::write(dir.path().join("f"), "x").unwrap();
    let output = run(Some(dir.path().join("f/local-token").to_str().unwrap()));
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stdout).is_empty(), "공개 포트를 열기 전에 끝나야 한다");
}

#[test]
fn rust_엔진에_node_명령이나_소켓이_오면_뜨지_않는다() {
    for extra in [&["--", "node", "x.js"][..], &["--upstream-socket", "/tmp/x.sock"], &["--engine", "go"]] {
        let mut args = vec!["--engine", "rust", "--port", "0"];
        args.extend_from_slice(extra);
        if extra == ["--engine", "go"] {
            args = vec!["--port", "0", "--engine", "go", "--", "node"];
        }
        let output = Command::new(BIN).args(&args).env_clear().env("HOME", "/tmp").output().unwrap();
        assert!(!output.status.success(), "{args:?}");
        assert!(String::from_utf8_lossy(&output.stderr).contains("[b-studio 앞단]"), "{}", String::from_utf8_lossy(&output.stderr));
    }
}
