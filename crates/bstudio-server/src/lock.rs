//! 데이터 폴더의 잠금 파일에 커널 advisory 잠금(flock)을 잡은 프로세스만 서버가 된다(ADR-308).
//! 잠금은 이 프로세스가 죽으면(SIGKILL 포함) 커널이 푼다. pid 파일과 달리 pid가 재사용돼도 틀리지 않는다.
//! 잠금 파일은 지우지 않는다: 지우면 같은 이름의 새 파일에 다른 프로세스가 잠금을 잡아 둘이 동시에 서버가 된다.
use std::fs::{File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::os::unix::fs::{FileTypeExt, MetadataExt, OpenOptionsExt};
use std::os::unix::io::AsRawFd;
use std::path::Path;
use std::time::Duration;

#[derive(Debug, PartialEq, Eq)]
pub enum LockError {
    /// 다른 프로세스가 잠금을 쥐고 있다(적힌 pid를 읽었으면 함께)
    Held(Option<u32>),
    /// 잠금을 판정하지 못했다(파일 시스템 오류, 정규 파일이 아님). "없음"이 아니라 "모름"이다
    Unknown(String),
}

/// 잠금을 쥔 동안 살려 두는 값. 버리면(프로세스가 끝나면) 풀린다. 파일은 CLOEXEC라 자식(Node)이 물려받지 않는다
#[derive(Debug)]
pub struct Guard {
    _file: File,
}

fn open_lock_file(path: &Path) -> Result<File, LockError> {
    // O_NOFOLLOW: 링크를 따라가 다른 파일을 잠금 파일로 쓰지 않는다. 열고 나서 정규 파일인지 fstat으로 본다(경로가 아니라 연 파일을 본다)
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(path)
        .map_err(|e| LockError::Unknown(format!("잠금 파일을 열지 못했습니다({}): {e}", path.display())))?;
    let meta = file.metadata().map_err(|e| LockError::Unknown(format!("잠금 파일을 확인하지 못했습니다({}): {e}", path.display())))?;
    if !meta.file_type().is_file() || meta.file_type().is_socket() {
        return Err(LockError::Unknown(format!("잠금 파일 자리에 정규 파일이 아닌 것이 있어 쓰지 않습니다: {}", path.display())));
    }
    if meta.uid() != unsafe { libc::geteuid() } {
        return Err(LockError::Unknown(format!("잠금 파일의 소유자가 내가 아니라 쓰지 않습니다: {}", path.display())));
    }
    Ok(file)
}

/// 잠금을 한 번 시도한다. 이미 쥔 쪽이 있으면 Ok(false)
fn try_flock(file: &File) -> Result<bool, LockError> {
    loop {
        if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0 {
            return Ok(true);
        }
        let error = std::io::Error::last_os_error();
        match error.raw_os_error() {
            Some(code) if code == libc::EWOULDBLOCK => return Ok(false),
            Some(code) if code == libc::EINTR => continue,
            _ => return Err(LockError::Unknown(format!("잠금을 시도하지 못했습니다: {error}"))),
        }
    }
}

/// 쥔 쪽이 적어 둔 pid. 쥔 쪽이 막 잡고 아직 쓰기 전이면 비어 있으므로 잠깐 다시 읽는다
fn read_holder(file: &mut File) -> Option<u32> {
    for _ in 0..20 {
        let mut text = String::new();
        if file.seek(SeekFrom::Start(0)).is_ok() && file.read_to_string(&mut text).is_ok() {
            if let Ok(pid) = text.trim().parse::<u32>() {
                return Some(pid);
            }
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    None
}

/// 서버가 되기 위해 잠금을 잡는다. 같은 때에 `probe`가 잠깐 쥐고 있을 수 있어 짧게(약 0.5초) 다시 시도한 뒤에야 "쥔 쪽이 있다"로 본다.
/// 잡으면 자기 pid를 적는다(`probe`가 알릴 수 있게)
pub fn acquire(path: &Path) -> Result<Guard, LockError> {
    let mut file = open_lock_file(path)?;
    let mut locked = false;
    for _ in 0..25 {
        if try_flock(&file)? {
            locked = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    if !locked {
        return Err(LockError::Held(read_holder(&mut file)));
    }
    file.set_len(0).map_err(|e| LockError::Unknown(format!("잠금 파일을 비우지 못했습니다: {e}")))?;
    file.seek(SeekFrom::Start(0)).map_err(|e| LockError::Unknown(format!("잠금 파일 위치를 옮기지 못했습니다: {e}")))?;
    file.write_all(format!("{}\n", std::process::id()).as_bytes()).map_err(|e| LockError::Unknown(format!("pid를 적지 못했습니다: {e}")))?;
    Ok(Guard { _file: file })
}

/// 잠금이 비었는지만 본다. 비었으면 Ok(())(잠깐 잡았다가 바로 놓는다), 쥔 쪽이 있으면 Held, 판정하지 못했으면 Unknown
pub fn probe(path: &Path) -> Result<(), LockError> {
    let mut file = open_lock_file(path)?;
    if try_flock(&file)? {
        return Ok(());
    }
    Err(LockError::Held(read_holder(&mut file)))
}

/// 낡은 `studio-*.sock` 소켓을 지운다. **잠금을 잡은 뒤에만** 부른다(쥔 쪽이 없다는 것이 확인된 뒤라야 남은 소켓이 낡은 것이다).
/// 소켓일 때만 지운다: 링크·일반 파일·폴더는 건드리지 않는다(lstat). 지운 개수를 돌려준다
pub fn sweep_stale_sockets(_guard: &Guard, run_dir: &Path) -> std::io::Result<usize> {
    let mut removed = 0;
    let entries = match std::fs::read_dir(run_dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(0),
        Err(error) => return Err(error),
    };
    for entry in entries {
        let entry = entry?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        if !(name.starts_with("studio-") && name.ends_with(".sock")) {
            continue;
        }
        let path = entry.path();
        if std::fs::symlink_metadata(&path)?.file_type().is_socket() {
            std::fs::remove_file(&path)?;
            removed += 1;
        }
    }
    Ok(removed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::net::UnixListener;

    fn tmp() -> tempfile::TempDir {
        tempfile::Builder::new().prefix("bl").tempdir_in("/tmp").unwrap()
    }

    #[test]
    fn 잡으면_다음은_쥔_쪽이_있다고_하고_놓으면_비었다고_한다() {
        let dir = tmp();
        let file = dir.path().join("studio.lock");
        assert_eq!(probe(&file), Ok(()));
        let guard = acquire(&file).unwrap();
        assert_eq!(probe(&file), Err(LockError::Held(Some(std::process::id()))));
        assert!(matches!(acquire(&file), Err(LockError::Held(Some(_)))));
        drop(guard);
        assert_eq!(probe(&file), Ok(()));
        assert!(acquire(&file).is_ok());
    }

    #[test]
    fn 데이터_폴더마다_잠금이_따로라_서로_막지_않는다() {
        let a = tmp();
        let b = tmp();
        let _ga = acquire(&a.path().join("studio.lock")).unwrap();
        assert!(acquire(&b.path().join("studio.lock")).is_ok());
    }

    #[test]
    fn 링크나_폴더는_잠금_파일로_쓰지_않고_모른다고_한다() {
        let dir = tmp();
        let target = dir.path().join("target");
        std::fs::write(&target, "x").unwrap();
        let link = dir.path().join("link.lock");
        std::os::unix::fs::symlink(&target, &link).unwrap();
        assert!(matches!(probe(&link), Err(LockError::Unknown(_))));
        assert!(matches!(acquire(&link), Err(LockError::Unknown(_))));
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "x", "링크 너머를 건드리지 않는다");
        let folder = dir.path().join("folder.lock");
        std::fs::create_dir(&folder).unwrap();
        assert!(matches!(probe(&folder), Err(LockError::Unknown(_))));
        // 폴더가 없는 경로도 모른다
        assert!(matches!(probe(&dir.path().join("none/x.lock")), Err(LockError::Unknown(_))));
    }

    #[test]
    fn 낡은_소켓만_지우고_링크_파일_폴더와_다른_이름은_남긴다() {
        let dir = tmp();
        let run = dir.path();
        drop(UnixListener::bind(run.join("studio-1.sock")).unwrap());
        drop(UnixListener::bind(run.join("other.sock")).unwrap());
        std::fs::write(run.join("studio-2.sock"), "일반 파일").unwrap();
        std::fs::create_dir(run.join("studio-3.sock")).unwrap();
        let outside = tmp();
        let target = outside.path().join("t.sock");
        drop(UnixListener::bind(&target).unwrap());
        std::os::unix::fs::symlink(&target, run.join("studio-4.sock")).unwrap();
        let lock = tmp();
        let guard = acquire(&lock.path().join("studio.lock")).unwrap();
        assert_eq!(sweep_stale_sockets(&guard, run).unwrap(), 1);
        assert!(!run.join("studio-1.sock").exists());
        assert!(run.join("other.sock").exists());
        assert!(run.join("studio-2.sock").is_file());
        assert!(run.join("studio-3.sock").is_dir());
        assert!(std::fs::symlink_metadata(run.join("studio-4.sock")).unwrap().file_type().is_symlink());
        assert!(target.exists(), "링크 너머 소켓을 지우지 않는다");
        // 폴더가 없으면 0개
        assert_eq!(sweep_stale_sockets(&guard, &run.join("없음")).unwrap(), 0);
    }
}
