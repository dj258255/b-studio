//! `common::write_executable`(방금 쓴 가짜 실행 파일이 실행될 때까지 기다리기, 이슈 #1573)의 시험
mod common;

use std::os::unix::fs::PermissionsExt;
#[cfg(target_os = "linux")]
use std::time::Duration;

#[test]
fn 확인_호출은_스크립트의_흔적을_남기지_않고_본문은_그대로_실행된다() {
    let dir = common::short_dir();
    let (bin, log) = (dir.path().join("fake"), dir.path().join("calls.log"));
    common::write_executable(&bin, &format!("#!/bin/sh\necho \"$@\" >> '{}'\necho hello\n", log.display()));
    assert!(!log.exists(), "확인 호출이 흔적을 남겼습니다");
    assert_eq!(std::fs::metadata(&bin).unwrap().permissions().mode() & 0o777, 0o755);
    let out = std::process::Command::new(&bin).arg("a").output().unwrap();
    assert_eq!(String::from_utf8_lossy(&out.stdout), "hello\n");
    assert_eq!(std::fs::read_to_string(&log).unwrap(), "a\n");
}

#[test]
fn 실행_권한이_없는_파일은_확인하지_않고_내용도_그대로다() {
    let dir = common::short_dir();
    let bin = dir.path().join("plain");
    let body = "#!/bin/sh\ntouch marker\n";
    common::write_with_mode(&bin, body, 0o644);
    assert_eq!(std::fs::read_to_string(&bin).unwrap(), body);
    assert_eq!(std::fs::metadata(&bin).unwrap().permissions().mode() & 0o777, 0o644);
}

#[cfg(target_os = "linux")]
#[test]
#[should_panic(expected = "ETXTBSY")]
fn 상한에_닿으면_조용히_넘어가지_않고_패닉한다() {
    // 쓰기 fd를 쥔 채 확인하면 리눅스에서는 계속 ETXTBSY가 난다(macOS는 실행이 되므로 리눅스에서만 시험한다)
    let dir = common::short_dir();
    let bin = dir.path().join("busy");
    std::fs::write(&bin, "#!/bin/sh\nexit 0\n").unwrap();
    std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
    let _writer = std::fs::OpenOptions::new().write(true).open(&bin).unwrap();
    common::wait_until_executable(&bin, 3, Duration::from_millis(1));
}

#[cfg(target_os = "linux")]
#[test]
fn 다른_스레드가_쥔_쓰기_fd가_풀리면_실행이_확인된다() {
    let dir = common::short_dir();
    let bin = dir.path().join("late");
    std::fs::write(&bin, "#!/bin/sh\n[ \"${1-}\" = __b_studio_exec_probe__ ] && exit 0\nexit 0\n").unwrap();
    std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
    let writer = std::fs::OpenOptions::new().write(true).open(&bin).unwrap();
    let release = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(100));
        drop(writer);
    });
    common::wait_until_executable(&bin, 500, Duration::from_millis(10));
    release.join().unwrap();
}
