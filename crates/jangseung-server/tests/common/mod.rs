//! 통합 시험 도구: 가짜 upstream(유닉스 소켓, 날것의 바이트)과 날것의 HTTP 손님
#![allow(dead_code)]
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream, UnixListener};
use tokio::sync::oneshot;

pub fn short_dir() -> tempfile::TempDir {
    // macOS의 기본 임시 폴더는 길어서 소켓 경로 상한(104)에 닿을 수 있다. 짧은 이름만 쓴다
    tempfile::Builder::new().prefix("bs").tempdir_in("/tmp").unwrap()
}

/// upstream이 받은 요청 머리(날것)와 본문
#[derive(Default, Clone)]
pub struct Seen {
    pub heads: Arc<Mutex<Vec<String>>>,
}

/// 가짜 upstream이 요청 하나에 하는 일
pub enum Reply {
    /// 날것의 응답 바이트를 그대로 쓰고 닫지 않는다
    Raw(Vec<u8>),
    /// 머리와 첫 조각을 쓰고 멈춘다. 손님이 끊기면 끊김을 신호로 알린다
    StallAfterFirstChunk { head_and_chunk: Vec<u8>, closed: oneshot::Sender<()> },
}

pub async fn spawn_upstream(path: &Path, seen: Seen, reply: Reply) {
    let listener = UnixListener::bind(path).unwrap();
    let reply = Arc::new(Mutex::new(Some(reply)));
    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else { return };
            let seen = seen.clone();
            let reply = reply.clone();
            tokio::spawn(async move {
                let mut buf = Vec::new();
                let mut chunk = [0u8; 4096];
                loop {
                    let n = stream.read(&mut chunk).await.unwrap_or(0);
                    if n == 0 {
                        return;
                    }
                    buf.extend_from_slice(&chunk[..n]);
                    if buf.windows(4).any(|w| w == b"\r\n\r\n") {
                        break;
                    }
                }
                let end = buf.windows(4).position(|w| w == b"\r\n\r\n").unwrap() + 4;
                seen.heads.lock().unwrap().push(String::from_utf8_lossy(&buf[..end]).into_owned());
                let taken = reply.lock().unwrap().take();
                match taken {
                    Some(Reply::Raw(bytes)) => {
                        stream.write_all(&bytes).await.unwrap();
                        // 손님이 끊을 때까지 연결을 연다(keep-alive 흉내)
                        let _ = stream.read(&mut chunk).await;
                    }
                    Some(Reply::StallAfterFirstChunk { head_and_chunk, closed }) => {
                        stream.write_all(&head_and_chunk).await.unwrap();
                        // 끊김을 본다: 읽기가 0(EOF)이나 오류로 끝난다
                        loop {
                            match stream.read(&mut chunk).await {
                                Ok(0) | Err(_) => break,
                                Ok(_) => {}
                            }
                        }
                        let _ = closed.send(());
                    }
                    None => {}
                }
            });
        }
    });
}

/// 앞단을 TCP 임시 포트에 붙여 돌린다(인증 판단은 끈다: 프록시 규칙만 본다). (포트, 종료 신호)
pub async fn spawn_front(upstream: PathBuf) -> (u16, oneshot::Sender<()>) {
    spawn_front_with(upstream, jangseung_server::proxy::AuthGate::disabled()).await
}

/// 인증 판단을 정해서 앞단을 돌린다
pub async fn spawn_front_with(upstream: PathBuf, gate: jangseung_server::proxy::AuthGate) -> (u16, oneshot::Sender<()>) {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let (stop, stopped) = oneshot::channel::<()>();
    let router = jangseung_server::proxy::router(upstream, gate);
    tokio::spawn(async move {
        jangseung_server::proxy::serve(listener, router, async {
            let _ = stopped.await;
        })
        .await;
    });
    (port, stop)
}

/// 날것의 응답 하나(머리 + content-length 본문)
pub struct RawResponse {
    pub head: String,
    pub body: Vec<u8>,
}

impl RawResponse {
    pub fn status(&self) -> u16 {
        self.head.split(' ').nth(1).unwrap().parse().unwrap()
    }
    /// 머리 줄들(상태 줄 제외), 이름은 소문자
    pub fn header_lines(&self) -> Vec<(String, String)> {
        parse_header_lines(&self.head)
    }
}

pub fn parse_header_lines(head: &str) -> Vec<(String, String)> {
    head.split("\r\n")
        .skip(1)
        .filter(|l| !l.is_empty())
        .map(|l| {
            let (n, v) = l.split_once(':').unwrap();
            (n.trim().to_ascii_lowercase(), v.trim().to_string())
        })
        .collect()
}

/// 요청 바이트를 그대로 보내고 응답 하나를 읽는다(content-length 본문)
pub async fn raw_request(port: u16, request: &str) -> RawResponse {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    stream.write_all(request.as_bytes()).await.unwrap();
    read_response(&mut stream).await
}

/// 요청 바이트를 보내고 **연결이 닫힐 때까지** 읽는다(`Connection: close` 요청의 SSE 응답처럼 길이 머리가 없는 청크 응답용). 상태와 본문 전체(청크 틀 포함)를 돌려준다.
/// `raw_request`는 머리와 content-length 본문만 읽으므로 청크 응답에는 쓰지 않는다(본문이 아직 오지 않은 채 돌려줘 시험이 흔들린다)
pub async fn request_until_close(port: u16, request: &str) -> (u16, String) {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    stream.write_all(request.as_bytes()).await.unwrap();
    let mut bytes = Vec::new();
    tokio::time::timeout(Duration::from_secs(10), stream.read_to_end(&mut bytes)).await.expect("응답이 끝나지 않았다").unwrap();
    let text = String::from_utf8_lossy(&bytes).into_owned();
    let status = text.split(' ').nth(1).and_then(|code| code.parse().ok()).unwrap_or(0);
    (status, text)
}

pub async fn read_response(stream: &mut TcpStream) -> RawResponse {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    let end = loop {
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos + 4;
        }
        let n = tokio::time::timeout(Duration::from_secs(5), stream.read(&mut chunk)).await.expect("응답 머리가 오지 않았다").unwrap();
        assert!(n > 0, "머리가 오기 전에 연결이 닫혔다: {:?}", String::from_utf8_lossy(&buf));
        buf.extend_from_slice(&chunk[..n]);
    };
    let head = String::from_utf8_lossy(&buf[..end]).into_owned();
    let length = parse_header_lines(&head).iter().find(|(n, _)| n == "content-length").map(|(_, v)| v.parse::<usize>().unwrap()).unwrap_or(0);
    let mut body = buf[end..].to_vec();
    while body.len() < length {
        let n = tokio::time::timeout(Duration::from_secs(5), stream.read(&mut chunk)).await.expect("본문이 오지 않았다").unwrap();
        assert!(n > 0, "본문이 오기 전에 닫혔다");
        body.extend_from_slice(&chunk[..n]);
    }
    RawResponse { head, body }
}

pub const OK_EMPTY: &[u8] = b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok";
pub mod workdir_shape;

/// 확인 호출의 첫 인자. 시험이 쓰는 가짜 스크립트는 이 인자를 받으면 아무 일도 하지 않고 0으로 끝난다
pub const EXEC_PROBE_ARG: &str = "__b_studio_exec_probe__";

/// 실행 파일을 방금 쓴 직후 제품 코드가 그것을 실행하면, 리눅스에서는 다른 시험 스레드가 그 사이 띄운 자식이
/// 쓰기 fd를 물려받아 exec 전까지 쥐고 있을 때 ETXTBSY(26)로 실행이 실패한다(이슈 #1573).
/// 파일을 쓰고 권한을 준 뒤, 실제로 실행해 보며 ETXTBSY가 사라질 때까지 기다린다.
///
/// 확인 호출이 가짜 스크립트의 흔적(호출 기록, 표식 파일, 멈춤)을 남기지 않도록, `#!`로 시작하는 내용이면
/// 첫 줄 바로 뒤에 "확인 인자를 받으면 바로 0으로 끝난다"는 한 줄을 넣어 쓴다. 파일의 나머지 내용은 그대로다.
/// 실행 권한이 없는 파일(0o644 등)은 실행되지 않으므로 확인하지 않는다.
pub fn write_executable(path: &Path, contents: &str) {
    write_with_mode(path, contents, 0o755);
}

pub fn write_with_mode(path: &Path, contents: &str, mode: u32) {
    use std::os::unix::fs::PermissionsExt;
    let executable = mode & 0o111 != 0;
    let text = if executable { with_probe_guard(contents) } else { contents.to_owned() };
    std::fs::write(path, text).unwrap();
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
    if executable {
        wait_until_executable(path, 500, Duration::from_millis(10));
    }
}

fn with_probe_guard(contents: &str) -> String {
    if !contents.starts_with("#!") {
        return contents.to_owned();
    }
    let guard = format!("[ \"${{1-}}\" = {EXEC_PROBE_ARG} ] && exit 0\n");
    match contents.find('\n') {
        Some(at) => format!("{}{guard}{}", &contents[..=at], &contents[at + 1..]),
        None => format!("{contents}\n{guard}"),
    }
}

/// 실행 권한은 있지만 실행이 일부러 실패하는 파일(`#!`의 인터프리터가 없는 등)을 쓴다. 확인 인자로 실행해 보며
/// ETXTBSY(26)만 기다리고 그 밖의 결과(성공·ENOENT 등)는 "쓰기 fd가 풀렸다"로 읽는다: 커널은 쓰기 fd 검사(ETXTBSY)를
/// `#!` 해석보다 먼저 하므로, ETXTBSY가 아닌 실패는 파일이 바쁘지 않다는 뜻이다(이슈 #1590)
pub fn write_failing_executable(path: &Path, contents: &str) {
    use std::os::unix::fs::PermissionsExt;
    std::fs::write(path, contents).unwrap();
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
    for _ in 0..500 {
        match std::process::Command::new(path).arg(EXEC_PROBE_ARG).env_clear().stdin(std::process::Stdio::null()).output() {
            Err(error) if error.raw_os_error() == Some(26) => std::thread::sleep(Duration::from_millis(10)),
            _ => return,
        }
    }
    panic!("방금 쓴 실행 파일이 500번을 기다려도 ETXTBSY가 사라지지 않았습니다: {}", path.display());
}

/// 실행해 보며 ETXTBSY가 사라지기를 기다린다. 상한에 닿으면 조용히 넘어가지 않고 패닉한다
pub fn wait_until_executable(path: &Path, tries: u32, pause: Duration) {
    for _ in 0..tries {
        match std::process::Command::new(path).arg(EXEC_PROBE_ARG).env_clear().stdin(std::process::Stdio::null()).output() {
            Err(error) if error.raw_os_error() == Some(26) => std::thread::sleep(pause),
            Err(error) => panic!("방금 쓴 실행 파일을 실행하지 못했습니다({}): {error}", path.display()),
            Ok(_) => return,
        }
    }
    panic!("방금 쓴 실행 파일이 {tries}번을 기다려도 ETXTBSY가 사라지지 않았습니다: {}", path.display());
}
