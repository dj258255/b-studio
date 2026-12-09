//! 실행 파일 시험(ADR-308): 같은 잠금 파일을 쓰는 앞단은 하나만 서버가 되고, 죽으면 커널이 잠금을 풀며, 데이터 폴더마다 잠금이 따로다
use std::io::{BufRead, BufReader};
use std::os::unix::net::UnixListener;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

const BIN: &str = env!("CARGO_BIN_EXE_jangseung-server");

fn fake_node() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fake_node.mjs")
}

struct Front {
    child: Child,
    node_pid_file: PathBuf,
}

impl Front {
    fn start(root: &Path, name: &str, lock: &Path) -> Front {
        let node_pid_file = root.join(format!("{name}.nodepid"));
        let child = Command::new(BIN)
            .args(["--port", "0", "--hostname", "127.0.0.1", "--run-dir"])
            .arg(root.join(format!("{name}-run")))
            .arg("--lock-file")
            .arg(lock)
            .args(["--", "node"])
            .arg(fake_node())
            .env("FAKE_NODE_PID_FILE", &node_pid_file)
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        Front { child, node_pid_file }
    }

    /// 앞단이 공개 포트를 열었다는 줄이 나올 때까지(= 서버가 됐다) 기다린다
    fn wait_up(&mut self) {
        let out = self.child.stdout.take().unwrap();
        let deadline = Instant::now() + Duration::from_secs(20);
        for line in BufReader::new(out).lines().map_while(Result::ok) {
            if line.starts_with("jangseung 서버가 떴습니다") {
                return;
            }
            assert!(Instant::now() < deadline, "시간 초과");
        }
        panic!("떴다는 줄 없이 끝났다");
    }

    fn wait_exit(&mut self, within: Duration) -> Option<std::process::ExitStatus> {
        let deadline = Instant::now() + within;
        loop {
            if let Some(status) = self.child.try_wait().unwrap() {
                return Some(status);
            }
            if Instant::now() > deadline {
                return None;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    /// 앞단을 SIGKILL로 죽이고(잠금 해제는 커널이 한다), 이 앞단이 띄운 가짜 Node도 pid로 정리한다
    fn kill_hard(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        if let Ok(text) = std::fs::read_to_string(&self.node_pid_file) {
            if let Ok(pid) = text.trim().parse::<i32>() {
                unsafe { libc::kill(pid, libc::SIGKILL) };
            }
        }
    }
}

impl Drop for Front {
    fn drop(&mut self) {
        self.kill_hard();
    }
}

fn probe(lock: &Path) -> (Option<i32>, String) {
    let out = Command::new(BIN).arg("--probe-lock").arg("--lock-file").arg(lock).output().unwrap();
    (out.status.code(), String::from_utf8_lossy(&out.stdout).trim().to_string())
}

fn tmp() -> tempfile::TempDir {
    tempfile::Builder::new().prefix("bsl").tempdir_in("/tmp").unwrap()
}

#[test]
fn 같은_잠금_파일이면_둘째_앞단은_node도_띄우지_않고_멈춘다() {
    let root = tmp();
    let lock = root.path().join("studio.lock");
    assert_eq!(probe(&lock), (Some(0), String::new()), "아무도 없으면 비었다");
    let mut a = Front::start(root.path(), "a", &lock);
    a.wait_up();
    let (code, out) = probe(&lock);
    assert_eq!((code, out), (Some(10), format!("held {}", a.child.id())));

    let mut b = Front::start(root.path(), "b", &lock);
    let status = b.wait_exit(Duration::from_secs(10)).expect("둘째 앞단이 멈춰야 한다");
    assert!(!status.success());
    assert!(!b.node_pid_file.exists(), "둘째 앞단은 Node를 띄우지 않았다");
    // 첫째는 그대로 쥐고 있다
    assert_eq!(probe(&lock).0, Some(10));
}

#[test]
fn 쥔_앞단이_sigkill로_죽으면_커널이_풀고_그_뒤에만_낡은_소켓을_지운다() {
    let root = tmp();
    let lock = root.path().join("studio.lock");
    let mut a = Front::start(root.path(), "a", &lock);
    a.wait_up();
    a.kill_hard();
    assert_eq!(probe(&lock).0, Some(0), "죽으면 잠금이 풀린다");

    // 다음 앞단의 run 폴더에 남은 낡은 소켓은 잠금을 잡은 뒤에 지워진다
    let run = root.path().join("c-run");
    std::fs::create_dir(&run).unwrap();
    std::fs::set_permissions(&run, std::os::unix::fs::PermissionsExt::from_mode(0o700)).unwrap();
    drop(UnixListener::bind(run.join("studio-99999.sock")).unwrap());
    let mut c = Front::start(root.path(), "c", &lock);
    c.wait_up();
    assert!(!run.join("studio-99999.sock").exists());
}

#[test]
fn 잠금을_쥔_쪽이_있으면_낡은_소켓을_지우지_않는다() {
    let root = tmp();
    let lock = root.path().join("studio.lock");
    let mut a = Front::start(root.path(), "a", &lock);
    a.wait_up();
    let run = root.path().join("b-run");
    std::fs::create_dir(&run).unwrap();
    std::fs::set_permissions(&run, std::os::unix::fs::PermissionsExt::from_mode(0o700)).unwrap();
    drop(UnixListener::bind(run.join("studio-99999.sock")).unwrap());
    let mut b = Front::start(root.path(), "b", &lock);
    assert!(b.wait_exit(Duration::from_secs(10)).is_some());
    assert!(run.join("studio-99999.sock").exists(), "잠금을 못 잡았으면 아무것도 지우지 않는다");
}

#[test]
fn 데이터_폴더마다_잠금이_따로라_서로_막지_않는다() {
    let root = tmp();
    let mut a = Front::start(root.path(), "a", &root.path().join("a.lock"));
    let mut b = Front::start(root.path(), "b", &root.path().join("b.lock"));
    a.wait_up();
    b.wait_up();
}

#[test]
fn 잠금_파일이_링크면_판정하지_못한다고_알리고_링크_너머를_건드리지_않는다() {
    let root = tmp();
    let target = root.path().join("target");
    std::fs::write(&target, "x").unwrap();
    let lock = root.path().join("studio.lock");
    std::os::unix::fs::symlink(&target, &lock).unwrap();
    let out = Command::new(BIN).arg("--probe-lock").arg("--lock-file").arg(&lock).output().unwrap();
    assert_eq!(out.status.code(), Some(1));
    assert!(!out.stderr.is_empty());
    assert_eq!(std::fs::read_to_string(&target).unwrap(), "x");
}
