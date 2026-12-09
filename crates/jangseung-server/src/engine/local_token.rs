//! `--engine rust`가 시작할 때 로컬 토큰 파일을 만든다(ADR-252 덧붙임).
//!
//! 인증 없는 개인 PC 서버는 상태 확인 둘을 빼고 모든 요청에 로컬 토큰 쿠키를 요구하고, 앞단(`auth::decide`)은 이 파일을 요청마다 읽어 견준다.
//! 기본 엔진에서는 Node가 시작할 때 만든다(`apps/studio/lib/server/local-token.ts`). 이 엔진에는 Node가 없으므로 앞단이 같은 규칙으로 만든다.
//! 기본 엔진에서는 앞단이 만들지 않는다(두 곳이 서로 덮어쓰지 않게, 호출은 `run_rust`뿐이다).
//!
//! 막는 검사의 바탕이 되는 값을 쓰는 코드다. 모르는 것은 모두 "뜨지 않음"으로 닫는다.
//! - 자리를 정할 수 없거나 상대 경로: 거절(세션 폴더와 같은 태도)
//! - 난수를 OS에서 받지 못함: 거절(약한 값으로 대신하지 않는다)
//! - 폴더가 링크이거나 폴더가 아님: 거절. Node는 링크인 폴더를 따라가 쓰되 권한을 바꾸지 않지만, 여기서는 링크 너머의 폴더를 확신할 수 없어 닫는다
//! - 임시 파일은 `O_EXCL|O_NOFOLLOW`·0600으로 새로 만들 때만 쓴다. rename은 자리의 링크 자체를 바꾸므로 링크 너머 파일은 바뀌지 않는다
use std::fs::OpenOptions;
use std::io::Write;
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};

use crate::auth::{self, Env, LoadError};

const TOKEN_BYTES: usize = 32;

/// 토큰 파일을 만들고 그 자리를 돌려준다. 실패하면 뜨지 않는다
pub fn create(env: &Env) -> Result<PathBuf, String> {
    let file = auth::local_token_path(env).map_err(|error| match error {
        LoadError::Defer(reason) => format!("로컬 토큰 파일 자리를 정할 수 없습니다: {reason}"),
        LoadError::Failed(message) => format!("로컬 토큰 파일 자리를 정할 수 없습니다: {message}"),
    })?;
    let token = random_hex(TOKEN_BYTES)?;
    write_token_file(&file, &token)?;
    Ok(file)
}

/// OS에서 받은 난수 `bytes`개의 소문자 16진수. 받지 못하면 오류(다른 값으로 대신하지 않는다)
pub(crate) fn random_hex(bytes: usize) -> Result<String, String> {
    let mut buffer = vec![0u8; bytes];
    // getentropy는 한 번에 256바이트까지다. 여기는 32와 8바이트만 받는다
    let result = unsafe { libc::getentropy(buffer.as_mut_ptr().cast(), buffer.len()) };
    if result != 0 {
        return Err(format!("OS에서 난수를 받지 못했습니다: {}", std::io::Error::last_os_error()));
    }
    Ok(buffer.iter().map(|byte| format!("{byte:02x}")).collect())
}

fn write_token_file(file: &Path, token: &str) -> Result<(), String> {
    write_token_file_with(file, token, &random_hex(8)?)
}

/// 임시 파일 이름의 꼬리(`suffix`)를 받는 꼴. 시험이 그 이름에 링크나 파일을 미리 심어 둘 수 있게 나눴다
fn write_token_file_with(file: &Path, token: &str, suffix: &str) -> Result<(), String> {
    let shown = file.display();
    let dir = file.parent().ok_or_else(|| format!("로컬 토큰 파일의 폴더를 알 수 없습니다({shown})"))?;
    std::fs::DirBuilder::new().recursive(true).mode(0o700).create(dir).map_err(|error| format!("로컬 토큰 폴더를 만들지 못했습니다({}): {error}", dir.display()))?;
    // 링크이거나 폴더가 아니면 닫는다(create_dir_all은 링크 너머의 폴더도 "있다"고 본다)
    let info = std::fs::symlink_metadata(dir).map_err(|error| format!("로컬 토큰 폴더를 확인하지 못했습니다({}): {error}", dir.display()))?;
    if info.file_type().is_symlink() || !info.is_dir() {
        return Err(format!("로컬 토큰 폴더가 링크이거나 폴더가 아닙니다({}). 링크 너머에는 쓰지 않습니다", dir.display()));
    }
    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700)).map_err(|error| format!("로컬 토큰 폴더 권한을 0700으로 맞추지 못했습니다({}): {error}", dir.display()))?;

    let mut staged_name = file.as_os_str().to_os_string();
    staged_name.push(format!(".{suffix}.tmp"));
    let staged = PathBuf::from(staged_name);
    // 새로 만들지 못했으면(이미 있는 이름이면) 그 이름은 남의 것이다. 지우지 않는다
    let mut handle = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(&staged)
        .map_err(|error| format!("로컬 토큰 임시 파일을 만들지 못했습니다({}): {error}", staged.display()))?;
    // 여기부터는 우리가 만든 파일이다. 실패하면 치운다
    let outcome = (|| -> Result<(), String> {
        // umask가 어떻든 0600이다(열린 파일에 직접 맞춘다. 경로를 다시 따라가지 않는다)
        handle.set_permissions(std::fs::Permissions::from_mode(0o600)).map_err(|error| format!("로컬 토큰 파일 권한을 0600으로 맞추지 못했습니다: {error}"))?;
        handle.write_all(format!("{token}\n").as_bytes()).map_err(|error| format!("로컬 토큰을 쓰지 못했습니다: {error}"))?;
        handle.sync_all().map_err(|error| format!("로컬 토큰을 쓰지 못했습니다: {error}"))?;
        std::fs::rename(&staged, file).map_err(|error| format!("로컬 토큰 파일을 제자리에 옮기지 못했습니다({shown}): {error}"))?;
        // 옮긴 뒤 다시 확인한다: 우리가 만든 일반 파일이고 0600이어야 한다
        let placed = std::fs::symlink_metadata(file).map_err(|error| format!("로컬 토큰 파일을 확인하지 못했습니다({shown}): {error}"))?;
        if !placed.file_type().is_file() || placed.permissions().mode() & 0o777 != 0o600 {
            return Err(format!("로컬 토큰 파일이 일반 파일·0600이 아닙니다({shown})"));
        }
        Ok(())
    })();
    if outcome.is_err() {
        let _ = std::fs::remove_file(&staged);
    }
    outcome
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    fn env_for(file: &Path) -> Env {
        Env::from_pairs([("JANGSEUNG_LOCAL_TOKEN_FILE", file.to_string_lossy().into_owned())])
    }

    fn mode(path: &Path) -> u32 {
        std::fs::metadata(path).unwrap().permissions().mode() & 0o777
    }

    #[test]
    fn 토큰은_소문자_hex_64자와_줄바꿈이고_폴더_0700_파일_0600이다() {
        let root = tempfile::tempdir().unwrap();
        let file = root.path().join("launch/local-token");
        assert_eq!(create(&env_for(&file)).unwrap(), file);
        let text = std::fs::read_to_string(&file).unwrap();
        assert_eq!(text.len(), 65);
        assert!(text.ends_with('\n') && text[..64].bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)), "{text}");
        assert_eq!((mode(&file), mode(file.parent().unwrap())), (0o600, 0o700));
        // 임시 파일이 남지 않는다
        assert_eq!(std::fs::read_dir(file.parent().unwrap()).unwrap().count(), 1);
    }

    #[test]
    fn 다시_만들면_새_값이고_넓은_폴더_권한도_좁힌다() {
        let root = tempfile::tempdir().unwrap();
        let file = root.path().join("launch/local-token");
        create(&env_for(&file)).unwrap();
        let first = std::fs::read_to_string(&file).unwrap();
        std::fs::set_permissions(file.parent().unwrap(), std::fs::Permissions::from_mode(0o755)).unwrap();
        create(&env_for(&file)).unwrap();
        assert_ne!(std::fs::read_to_string(&file).unwrap(), first);
        assert_eq!(mode(file.parent().unwrap()), 0o700);
    }

    #[test]
    fn 자리에_심어_둔_링크는_따라가지_않고_링크_너머_파일은_바뀌지_않는다() {
        let root = tempfile::tempdir().unwrap();
        let victim = root.path().join("victim");
        std::fs::write(&victim, "원본").unwrap();
        let dir = root.path().join("launch");
        std::fs::create_dir(&dir).unwrap();
        let file = dir.join("local-token");
        symlink(&victim, &file).unwrap();
        create(&env_for(&file)).unwrap();
        assert_eq!(std::fs::read_to_string(&victim).unwrap(), "원본");
        assert!(!std::fs::symlink_metadata(&file).unwrap().file_type().is_symlink());
        assert_eq!(std::fs::read_to_string(&file).unwrap().len(), 65);
    }

    #[test]
    fn 폴더가_링크면_뜨지_않고_링크_너머에는_쓰지_않는다() {
        let root = tempfile::tempdir().unwrap();
        let real = root.path().join("real");
        std::fs::create_dir(&real).unwrap();
        let link = root.path().join("link");
        symlink(&real, &link).unwrap();
        let error = create(&env_for(&link.join("local-token"))).unwrap_err();
        assert!(error.contains("링크"), "{error}");
        assert_eq!(std::fs::read_dir(&real).unwrap().count(), 0);
    }

    #[test]
    fn 자리를_정할_수_없거나_쓸_수_없으면_뜨지_않는다() {
        // 상대 경로
        assert!(create(&Env::from_pairs([("JANGSEUNG_LOCAL_TOKEN_FILE", "rel/token")])).unwrap_err().contains("정할 수 없습니다"));
        // 폴더가 일반 파일이다
        let root = tempfile::tempdir().unwrap();
        std::fs::write(root.path().join("f"), "x").unwrap();
        assert!(create(&env_for(&root.path().join("f/local-token"))).is_err());
        // 자리가 폴더다(rename이 실패한다). 임시 파일이 남지 않는다
        let file = root.path().join("d");
        std::fs::create_dir_all(file.join("안")).unwrap();
        assert!(create(&env_for(&file)).is_err());
        assert_eq!(std::fs::read_dir(root.path()).unwrap().filter(|e| e.as_ref().unwrap().file_name().to_string_lossy().ends_with(".tmp")).count(), 0);
    }

    #[test]
    fn 임시_파일_자리에_미리_심어_둔_링크나_파일이_있으면_쓰지_않고_그대로_둔다() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("launch");
        std::fs::create_dir(&dir).unwrap();
        let file = dir.join("local-token");
        let staged = dir.join("local-token.abcd.tmp");
        // 링크(깨진 링크도 따라가 만들지 않는다)
        let victim = root.path().join("victim");
        std::fs::write(&victim, "원본").unwrap();
        symlink(&victim, &staged).unwrap();
        assert!(write_token_file_with(&file, "t", "abcd").is_err());
        assert_eq!(std::fs::read_to_string(&victim).unwrap(), "원본");
        std::fs::remove_file(&staged).unwrap();
        let missing = root.path().join("없는 곳");
        symlink(&missing, &staged).unwrap();
        assert!(write_token_file_with(&file, "t", "abcd").is_err());
        assert!(!missing.exists(), "링크 너머에 파일을 만들었다");
        std::fs::remove_file(&staged).unwrap();
        // 이미 있는 일반 파일(덮어쓰지 않는다)
        std::fs::write(&staged, "남의 것").unwrap();
        assert!(write_token_file_with(&file, "t", "abcd").is_err());
        assert_eq!(std::fs::read_to_string(&staged).unwrap(), "남의 것");
        assert!(!file.exists());
    }

    #[test]
    fn 난수는_매번_다르고_소문자_hex다() {
        let (a, b) = (random_hex(32).unwrap(), random_hex(32).unwrap());
        assert_eq!((a.len(), a == b), (64, false));
    }
}
