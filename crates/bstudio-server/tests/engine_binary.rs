//! 실행 파일 시험: `--engine rust`는 Node 없이 뜨고(ADR-255), 모르는 조합은 뜨기 전에 거절한다
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::process::{Command, Stdio};

const BIN: &str = env!("CARGO_BIN_EXE_bstudio-server");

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
    let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
    write!(stream, "GET {target} HTTP/1.1\r\nHost: localhost:3000\r\nConnection: close\r\n\r\n").unwrap();
    let mut text = String::new();
    stream.read_to_string(&mut text).unwrap();
    text
}

#[test]
fn rust_엔진은_node_없이_뜨고_세션을_답하고_신호로_끝난다() {
    let dir = tempfile::Builder::new().prefix("bs").tempdir_in("/tmp").unwrap();
    put(dir.path());
    // PATH에 node가 없어도 뜬다(Node를 띄우지 않는다)
    let mut child = Command::new(BIN)
        .args(["--engine", "rust", "--port", "0", "--hostname", "127.0.0.1"])
        .env_clear()
        .env("HOME", dir.path())
        .env("B_STUDIO_SESSIONS_DIR", dir.path())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let line = lines.next().unwrap().unwrap();
    let port: u16 = line.rsplit(':').next().unwrap().trim().parse().unwrap();
    let list = get(port, "/api/sessions");
    assert!(list.starts_with("HTTP/1.1 200"), "{list}");
    assert!(list.contains(r#""id":"a""#), "{list}");
    assert!(get(port, "/api/projects").starts_with("HTTP/1.1 501"));
    unsafe { libc::kill(child.id() as i32, libc::SIGTERM) };
    let status = child.wait().unwrap();
    assert!(status.success(), "{status:?}");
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
