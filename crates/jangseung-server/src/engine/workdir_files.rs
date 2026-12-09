//! 작업 복사본 준비의 파일 쪽(⑤d-2, #1530, ADR-259): 복사본 방식에서 git 저장소가 아닌 프로젝트를 복사하는 일(`cp`), 생성 파일(studio.yaml 등)의 찾기와 덧씌우기.
//! 옛 TS는 `sessions.ts`의 `cp(source.root, workDir, { recursive: true, filter })`와 `project-registry.ts`의 `generatedFilePaths`·`overlayGeneratedFiles`·`excludeFromGit`이다.
//!
//! 이 모듈은 파일을 만든다. 지우지 않는다(되돌리기는 `workdir.rs`가 세션 폴더 하나만 지운다). 쓰는 자리는 부르는 쪽이 정한 폴더 아래뿐이다.
//!
//! Node `fs.cp`와 같게 한 것(Node 22.17에서 일회용 스크립트로 확인): 복사에서 뺄 이름은 **원본의 절대 경로 글자 전체**에 `[/\\](node_modules|\.next|build|\.gradle|\.venv)([/\\]|$)`가 맞는지 본다
//! (원본 폴더 자신의 경로에 `/build/`가 있으면 아무것도 복사하지 않는다). 폴더는 만든 뒤 원본의 권한 비트를 그대로 적고(umask를 무시한다), 파일은 복사한 뒤 같은 비트를 적는다.
//! **상대 링크는 `원본 경로의 폴더 + 대상`의 절대 링크로 바뀐다**(복사본의 링크가 원본 폴더를 가리킨다. Node가 그렇게 한다. 같게 두고 ADR-259에 적었다).
//!
//! Node와 다르게 하는 것(여는 쪽으로 틀리지 않으려고 모르면 `Unknown`): 파이프·소켓·장치 파일이 든 폴더, UTF-8이 아닌 이름, 원본 폴더 자신이 링크,
//! 덧씌울 자리의 부모나 그 자리가 링크(Node는 링크를 따라 쓴다), 복사 도중 읽기·쓰기 오류의 글(Node는 errno 글).

use std::fs;
use std::os::unix::fs::{symlink, PermissionsExt};
use std::path::Path;

use jangseung_guard::node_path;

pub const SPEC_FILE: &str = "studio.yaml";
pub const GENERATED_COMPOSE: &str = "compose.b-studio.yaml";
pub const GENERATED_DOCKERFILE: &str = "Dockerfile.b-studio";

/// 덧씌울 때 건너뛰는 폴더(서비스 폴더가 아니고 크기만 큰 곳들이다)
const SKIP_DIRS: [&str; 8] = ["node_modules", "build", "dist", "target", ".next", ".gradle", "out", "coverage"];
/// 복사에서 빼는 이름(`sessions.ts`의 `GENERATED`)
const COPY_SKIP: [&str; 5] = ["node_modules", ".next", "build", ".gradle", ".venv"];

#[derive(Debug, PartialEq, Eq)]
pub enum FileFailure {
    /// Node와 같게 한다고 확신할 수 없다. 부르는 쪽이 501로 닫는다
    Unknown(String),
    /// 읽기·쓰기 오류(Node도 던진다)
    Failed(String),
}

fn failed(context: &str, error: impl std::fmt::Display) -> FileFailure {
    FileFailure::Failed(format!("{context}: {error}"))
}

fn unknown<T>(reason: impl Into<String>) -> Result<T, FileFailure> {
    Err(FileFailure::Unknown(reason.into()))
}

/// `sessions.ts`의 `GENERATED.test(file)`: `/`나 `\` 바로 뒤에 뺄 이름이 오고 그 뒤가 `/`·`\`·끝이다(어디서든)
pub fn copy_skipped(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.iter().enumerate().any(|(index, byte)| {
        (*byte == b'/' || *byte == b'\\')
            && COPY_SKIP.iter().any(|name| {
                let rest = &bytes[index + 1..];
                rest.starts_with(name.as_bytes()) && matches!(rest.get(name.len()), None | Some(b'/') | Some(b'\\'))
            })
    })
}

fn exists(path: &Path) -> bool {
    fs::metadata(path).is_ok()
}

/// `readdir`의 이름(libuv가 이름 순으로 정렬해 준다: 바이트 순). UTF-8이 아닌 이름이 있으면 모른다
fn sorted_names(dir: &Path) -> Result<Vec<(String, fs::FileType)>, FileFailure> {
    let Ok(entries) = fs::read_dir(dir) else { return Ok(Vec::new()) };
    let mut names = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|error| failed("폴더를 읽지 못했습니다", error))?;
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else { return unknown(format!("UTF-8이 아닌 이름이 있습니다: {}", dir.display())) };
        let kind = entry.file_type().map_err(|error| failed("파일 종류를 읽지 못했습니다", error))?;
        names.push((name, kind));
    }
    names.sort_by(|a, b| a.0.as_bytes().cmp(b.0.as_bytes()));
    Ok(names)
}

/// 폴더 아래 두 단계까지의 Dockerfile.b-studio(`generatedDockerfiles`). 폴더인지는 링크를 따라가지 않고 본다(Node의 `Dirent.isDirectory()`)
fn generated_dockerfiles(root: &Path, depth: u32, prefix: &str) -> Result<Vec<String>, FileFailure> {
    let mut found = Vec::new();
    let here = if prefix.is_empty() { root.to_path_buf() } else { root.join(prefix) };
    if exists(&here.join(GENERATED_DOCKERFILE)) {
        found.push(if prefix.is_empty() { GENERATED_DOCKERFILE.to_owned() } else { format!("{prefix}/{GENERATED_DOCKERFILE}") });
    }
    if depth == 0 {
        return Ok(found);
    }
    for (name, kind) in sorted_names(&here)? {
        if !kind.is_dir() || name.starts_with('.') || SKIP_DIRS.contains(&name.as_str()) {
            continue;
        }
        let next = if prefix.is_empty() { name } else { format!("{prefix}/{name}") };
        found.extend(generated_dockerfiles(root, depth - 1, &next)?);
    }
    Ok(found)
}

fn candidates(root: &Path) -> Result<Vec<String>, FileFailure> {
    let mut all = vec![SPEC_FILE.to_owned(), GENERATED_COMPOSE.to_owned()];
    all.extend(generated_dockerfiles(root, 2, "")?);
    Ok(all)
}

/// 지금 이 프로젝트 폴더에 있는 생성 파일 경로(`generatedFilePaths`). 체크포인트의 `excludedFiles` 콜백이 쓴다
pub fn generated_file_paths(project_root: &str) -> Result<Vec<String>, FileFailure> {
    let root = Path::new(project_root);
    Ok(candidates(root)?.into_iter().filter(|file| exists(&root.join(file))).collect())
}

/// `to`의 부모가 링크를 지나지 않는지(있는 조각마다 `lstat`) 본다. 없는 조각은 아직 만들 것이다
fn parents_without_links(base: &Path, to: &Path) -> Result<(), FileFailure> {
    let Ok(relative) = to.parent().unwrap_or(to).strip_prefix(base) else { return unknown("덧씌울 자리가 프로젝트 폴더 밖입니다") };
    let mut at = base.to_path_buf();
    for part in relative.components() {
        at.push(part);
        match fs::symlink_metadata(&at) {
            Ok(meta) if meta.file_type().is_symlink() => return unknown(format!("덧씌울 자리의 부모가 링크입니다: {}", at.display())),
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(failed("덧씌울 자리를 확인하지 못했습니다", error)),
        }
    }
    Ok(())
}

/// 복사본에 원본의 생성 파일을 넣는다(`overlayGeneratedFiles`). 복사본에 없는 것만 넣고, 복사본 저장소의 무시 목록에도 넣는다. 돌려주는 것은 넣은 파일(원본 기준 상대 경로)
pub fn overlay_generated_files(source_root: &str, project_root: &str, git_root: &str) -> Result<Vec<String>, FileFailure> {
    let (source, project) = (Path::new(source_root), Path::new(project_root));
    let mut copied = Vec::new();
    for relative in candidates(source)? {
        let (from, to) = (source.join(&relative), project.join(&relative));
        if !exists(&from) || exists(&to) {
            // 끊어진 링크는 `stat`로는 없지만 자리는 차 있다. Node는 그 링크를 따라 링크 너머에 쓴다. 여기서는 쓰지 않고 모른다고 한다
            if fs::symlink_metadata(&to).is_ok() && !exists(&to) {
                return unknown(format!("덧씌울 자리에 끊어진 링크가 있습니다: {}", to.display()));
            }
            continue;
        }
        if fs::symlink_metadata(&to).is_ok() {
            return unknown(format!("덧씌울 자리가 이미 있습니다: {}", to.display()));
        }
        parents_without_links(project, &to)?;
        fs::create_dir_all(to.parent().unwrap_or(project)).map_err(|error| failed("폴더를 만들지 못했습니다", error))?;
        fs::copy(&from, &to).map_err(|error| failed("생성 파일을 복사하지 못했습니다", error))?;
        copied.push(relative);
    }
    if !copied.is_empty() {
        let prefix = node_path::relative("/", git_root, project_root).replace(std::path::MAIN_SEPARATOR, "/");
        let files: Vec<String> = copied.iter().map(|relative| if prefix.is_empty() { relative.clone() } else { format!("{prefix}/{relative}") }).collect();
        exclude_from_git(git_root, &files)?;
    }
    Ok(copied)
}

/// 만든 파일을 git 추적에서 뺀다(`excludeFromGit`): `.git/info/exclude`에 더한다. `.git`이 폴더가 아니면 빼지 않는다
fn exclude_from_git(root: &str, files: &[String]) -> Result<bool, FileFailure> {
    let git_dir = Path::new(root).join(".git");
    if !fs::metadata(&git_dir).map(|meta| meta.is_dir()).unwrap_or(false) {
        return Ok(false);
    }
    let exclude = git_dir.join("info").join("exclude");
    if fs::symlink_metadata(&exclude).map(|meta| meta.file_type().is_symlink()).unwrap_or(false) {
        return unknown("무시 목록 파일이 링크입니다");
    }
    let current = fs::read_to_string(&exclude).unwrap_or_default();
    let lines: Vec<&str> = current.split('\n').map(jangseung_guard::js::trim).collect();
    let mut wanted: Vec<String> = Vec::new();
    for file in files {
        let line = if file.ends_with(GENERATED_DOCKERFILE) { GENERATED_DOCKERFILE.to_owned() } else { format!("/{file}") };
        if !wanted.contains(&line) {
            wanted.push(line);
        }
    }
    let missing: Vec<&String> = wanted.iter().filter(|line| !lines.contains(&line.as_str())).collect();
    if missing.is_empty() {
        return Ok(true);
    }
    fs::create_dir_all(git_dir.join("info")).map_err(|error| failed("폴더를 만들지 못했습니다", error))?;
    let prefix = if !current.is_empty() && !current.ends_with('\n') { "\n" } else { "" };
    let text = format!("{prefix}# jangseung이 만든 파일\n{}\n", missing.iter().map(|line| line.as_str()).collect::<Vec<_>>().join("\n"));
    use std::io::Write;
    let mut handle = fs::OpenOptions::new().append(true).create(true).open(&exclude).map_err(|error| failed("무시 목록을 열지 못했습니다", error))?;
    handle.write_all(text.as_bytes()).map_err(|error| failed("무시 목록을 쓰지 못했습니다", error))?;
    Ok(true)
}

/// Node `cp(source, dest, { recursive: true, filter: (file) => !GENERATED.test(file) })`. `dest`는 이미 있는 빈 폴더다(세션 폴더).
/// `source`는 부르는 쪽이 준 글자 그대로 쓴다(상대 링크가 가리킬 절대 경로와 뺄 이름 판정이 그 글자를 쓴다)
pub fn copy_project(source: &str, dest: &str) -> Result<(), FileFailure> {
    if copy_skipped(source) {
        return Ok(());
    }
    let meta = fs::metadata(source).map_err(|error| failed("원본 폴더를 읽지 못했습니다", error))?;
    if !meta.is_dir() {
        return unknown("원본이 폴더가 아닙니다");
    }
    copy_dir(source, Path::new(dest))
}

fn copy_dir(src: &str, dest: &Path) -> Result<(), FileFailure> {
    for (name, kind) in sorted_names(Path::new(src))? {
        let child = node_path::join(&[src, &name]);
        if copy_skipped(&child) {
            continue;
        }
        let target = dest.join(&name);
        if kind.is_dir() {
            fs::create_dir(&target).map_err(|error| failed("폴더를 만들지 못했습니다", error))?;
            copy_dir(&child, &target)?;
            set_mode(&child, &target)?;
        } else if kind.is_file() {
            fs::copy(&child, &target).map_err(|error| failed("파일을 복사하지 못했습니다", error))?;
            set_mode(&child, &target)?;
        } else if kind.is_symlink() {
            let link = fs::read_link(&child).map_err(|error| failed("링크를 읽지 못했습니다", error))?;
            let Some(link) = link.to_str() else { return unknown("UTF-8이 아닌 링크 대상이 있습니다") };
            let resolved = if node_path::is_absolute(link) { link.to_owned() } else { node_path::resolve("/", &[&node_path::dirname(&child), link]) };
            symlink(&resolved, &target).map_err(|error| failed("링크를 만들지 못했습니다", error))?;
        } else {
            return unknown(format!("파이프·소켓·장치 파일은 복사하지 않습니다: {child}"));
        }
    }
    Ok(())
}

/// 원본의 권한 비트를 그대로 적는다(Node `setDestMode`)
fn set_mode(src: &str, dest: &Path) -> Result<(), FileFailure> {
    let mode = fs::metadata(src).map_err(|error| failed("권한을 읽지 못했습니다", error))?.permissions().mode() & 0o7777;
    fs::set_permissions(dest, fs::Permissions::from_mode(mode)).map_err(|error| failed("권한을 적지 못했습니다", error))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 뺄_이름은_절대_경로_글자_전체에서_찾는다() {
        for yes in ["/a/node_modules", "/a/node_modules/x", "/x/build/p/f", "/a/.next", "/a/.venv/lib", "/a/.gradle", "\\a\\build", "/build"] {
            assert!(copy_skipped(yes), "{yes}");
        }
        for no in ["/a/node_modules2", "/a/xbuild/f", "/a/builds", "/a/b.next", "/a/node_modules.bak/x", "/a/dist", "build/x", "/a/Build"] {
            assert!(!copy_skipped(no), "{no}");
        }
    }
}
