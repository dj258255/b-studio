//! 평가 자산 복사본 자리 만들기와 내용 맞추기(`packages/sandbox/src/docker/evaluation-assets.ts`의 `prepareEvaluationAssetCopies`·`syncEvaluationAssetCopies`를 옮긴 것, ADR-260).
//!
//! 자리 하나를 링크 안전하게 준비하는 일은 이미 Rust(`jangseung_io::safe_fs::prepare_slot`, napi의 `prepareEvaluationAssetSlot`)다. 이 모듈은 TS에만 있던 나머지를 옮긴다:
//! 폴더 만들기, 실제 위치가 복사본 폴더 안인지 확인, 첫 내용 채우기(폴더 자산의 가지치기·파일 쓰기).
//!
//! 지우는 코드다(AGENTS.md "지우는 코드"). 지우는 모든 자리는 `safe_fs::remove_sandbox_dir`를 지난다: 링크는 링크 자리만 지우고 따라가지 않는다.
//! 쓰는 모든 자리는 링크를 따라가지 않고(`O_NOFOLLOW`) 연 뒤 일반 파일인지 다시 본다(옛 TS의 `writeFile`은 링크를 따라갔다. 더 막는 쪽으로 다르다).
//! 막는 쪽/여는 쪽: 허용 목록이다. 선언 경로 안의 상대 경로만 받고, 복사본 폴더 밖을 가리키면(`realpath`) 멈춘다. 모르는 모양은 멈춘다.

use std::fs;
use std::io::{ErrorKind, Write};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};

use jangseung_guard::node_path;
use jangseung_io::safe_fs::{self, SlotKind};
use sha2::{Digest, Sha256};

/// 자리의 종류
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AssetKind {
    File,
    Directory,
}

/// 평가 자산 파일 하나(`EvaluationAssetContent.files[]`)
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AssetFile {
    pub path: String,
    pub content: Vec<u8>,
    pub executable: bool,
}

/// 마지막 체크포인트에서 꺼낸 자산 하나(`EvaluationAssetContent`)
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AssetContent {
    pub path: String,
    pub kind: AssetKind,
    pub files: Vec<AssetFile>,
}

/// 만든 자리(`EvaluationAssetSlot`). `dev`·`ino`는 만들 때의 신원이다
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AssetSlot {
    pub path: String,
    pub kind: AssetKind,
    pub source: String,
    pub dev: u64,
    pub ino: u64,
}

/// Node의 `SandboxError(message, detail)`가 만드는 글(`detail`이 있으면 `message\ndetail`)
fn sandbox_error(message: &str, detail: &str) -> String {
    format!("{message}\n{}", jangseung_guard::js::trim(detail))
}

fn io_text(error: std::io::Error) -> String {
    error.to_string()
}

/// 한 샌드박스의 복사본 폴더(`evaluationAssetSandboxDir`). 샌드박스 id의 꼴을 벗어난 값으로는 만들지 않는다
pub fn sandbox_dir(root: &str, sandbox_id: &str) -> Result<String, String> {
    let safe = !sandbox_id.is_empty() && sandbox_id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'));
    if !safe || sandbox_id == "." || sandbox_id == ".." {
        return Err(sandbox_error("샌드박스 id로 평가 자산 복사본 폴더를 정할 수 없습니다", sandbox_id));
    }
    Ok(node_path::join(&[root, sandbox_id]))
}

/// 선언 경로의 복사본 이름(`copyName`): 경로의 SHA-256 앞 32자(16진)
pub fn copy_name(declared: &str) -> String {
    Sha256::digest(declared.as_bytes()).iter().take(16).map(|b| format!("{b:02x}")).collect()
}

fn is_inside(parent: &str, target: &str) -> bool {
    let relative = node_path::relative("/", parent, target);
    relative.is_empty() || (relative != ".." && !relative.starts_with("../") && !relative.starts_with('/'))
}

fn real(path: &str) -> Result<String, String> {
    fs::canonicalize(path).map(|p| p.to_string_lossy().into_owned()).map_err(io_text)
}

/// `checkSandboxDir`: 복사본 폴더의 실제 위치가 루트 안이어야 한다. 루트가 아직 없으면 정한 경로 그대로 견준다
fn check_sandbox_dir(root: &str, dir: &str) -> Result<String, String> {
    let real_dir = real(dir)?;
    let real_root = real(root).unwrap_or_else(|_| node_path::resolve("/", &[root]));
    if !is_inside(&real_root, &real_dir) {
        return Err(sandbox_error("평가 자산 복사본 폴더가 정한 루트 밖을 가리킵니다", dir));
    }
    Ok(real_dir)
}

/// 선언마다 복사본 자리를 만들고 넘긴 판의 내용으로 채운다(`prepareEvaluationAssetCopies`). 선언이 없으면 아무것도 만들지 않는다
pub fn prepare_asset_copies(declared: &[String], root: &str, sandbox_id: &str, assets: &[AssetContent]) -> Result<Vec<AssetSlot>, String> {
    if declared.is_empty() {
        return Ok(Vec::new());
    }
    let dir = sandbox_dir(root, sandbox_id)?;
    fs::create_dir_all(&dir).map_err(io_text)?;
    let real_dir = check_sandbox_dir(root, &dir)?;
    let mut slots = Vec::new();
    for declared_path in declared {
        // JS `Map`: 같은 경로가 여러 번이면 뒤의 것이 이긴다
        let kind = assets.iter().rev().find(|asset| &asset.path == declared_path).map_or(AssetKind::Directory, |asset| asset.kind);
        let source = node_path::join(&[&dir, &copy_name(declared_path)]);
        let slot_kind = match kind {
            AssetKind::File => SlotKind::File,
            AssetKind::Directory => SlotKind::Directory,
        };
        safe_fs::prepare_slot(Path::new(&source), slot_kind, Path::new(&dir)).map_err(io_text)?;
        let real_source = real(&source)?;
        if !is_inside(&real_dir, &real_source) {
            return Err(sandbox_error("평가 자산 복사본 자리가 샌드박스 복사본 폴더 밖을 가리킵니다", &format!("{source} → {real_source}")));
        }
        let info = fs::symlink_metadata(&source).map_err(io_text)?;
        slots.push(AssetSlot { path: declared_path.clone(), kind, source, dev: info.dev(), ino: info.ino() });
    }
    sync_asset_copies(&slots, &dir, assets)?;
    Ok(slots)
}

/// 자리가 만들 때와 같은 종류·device·inode인지 본다. 아니면 고치지 않고 멈춘다(`assertSlotUnchanged`)
fn assert_slot_unchanged(slot: &AssetSlot, kind: AssetKind) -> Result<(), String> {
    let current = fs::symlink_metadata(&slot.source).ok();
    let same_kind = current.as_ref().is_some_and(|meta| slot.kind == kind && if kind == AssetKind::File { meta.is_file() } else { meta.is_dir() });
    match current {
        Some(meta) if same_kind && meta.dev() == slot.dev && meta.ino() == slot.ino => Ok(()),
        other => Err(sandbox_error(
            "평가 자산 복사본 자리가 바뀌었습니다 — 샌드박스를 다시 만드세요",
            &format!("{}: {}", slot.path, if other.is_none() { "자리가 없습니다" } else { "자리의 종류나 inode가 만들 때와 다릅니다" }),
        )),
    }
}

/// 복사본의 내용을 넘긴 판으로 바꾼다(`syncEvaluationAssetCopies`). **자리가 그대로일 때만** 안을 바꾼다
pub fn sync_asset_copies(slots: &[AssetSlot], sandbox_dir: &str, assets: &[AssetContent]) -> Result<(), String> {
    fs::create_dir_all(sandbox_dir).map_err(io_text)?;
    let parent = node_path::dirname(sandbox_dir);
    let real_dir = check_sandbox_dir(&parent, sandbox_dir)?;
    for asset in assets {
        let slot = slots.iter().find(|slot| slot.path == asset.path).ok_or_else(|| sandbox_error("선언하지 않은 평가 자산의 복사본은 바꿀 수 없습니다", &asset.path))?;
        assert_slot_unchanged(slot, asset.kind)?;
        let slot_parent = node_path::dirname(&slot.source);
        let slot_parent_real = real(&slot_parent).unwrap_or(slot_parent);
        if !is_inside(&real_dir, &slot_parent_real) {
            return Err(sandbox_error("평가 자산 복사본 자리가 샌드박스 복사본 폴더 밖을 가리킵니다", &slot.source));
        }
        match asset.kind {
            AssetKind::File => sync_file(slot, &asset.files)?,
            AssetKind::Directory => sync_directory(slot, &asset.files)?,
        }
        if !is_inside(&real_dir, &real(&slot.source)?) {
            return Err(sandbox_error("평가 자산 복사본 자리가 샌드박스 복사본 폴더 밖을 가리킵니다", &slot.source));
        }
    }
    Ok(())
}

/// 링크를 따라가지 않고 파일을 쓴다(`O_NOFOLLOW`, 연 뒤 일반 파일인지 다시 본다). 권한은 쓴 뒤 정한다(`writeFile` + `chmod`)
fn write_regular(path: &Path, content: &[u8], executable: bool) -> Result<(), String> {
    let mut file = fs::OpenOptions::new().write(true).create(true).truncate(true).custom_flags(libc::O_NOFOLLOW).open(path).map_err(io_text)?;
    if !file.metadata().map_err(io_text)?.is_file() {
        return Err(sandbox_error("평가 자산 복사본에 쓸 자리가 일반 파일이 아닙니다", &path.to_string_lossy()));
    }
    file.write_all(content).map_err(io_text)?;
    file.set_permissions(fs::Permissions::from_mode(if executable { 0o755 } else { 0o644 })).map_err(io_text)
}

fn sync_file(slot: &AssetSlot, files: &[AssetFile]) -> Result<(), String> {
    for file in files {
        if file.path != slot.path {
            return Err(sandbox_error("평가 자산 파일 자산의 경로가 선언과 다릅니다", &format!("{} ≠ {}", slot.path, file.path)));
        }
    }
    let file = files.iter().find(|file| file.path == slot.path);
    write_regular(Path::new(&slot.source), file.map_or(&[][..], |f| &f.content), file.is_some_and(|f| f.executable))
}

/// 선언 경로 안의 상대 경로만 받는다(`containedRelative`)
fn contained_relative(declared: &str, file_path: &str) -> Result<String, String> {
    let base = declared.trim_end_matches('/');
    let prefix = format!("{base}/");
    let Some(relative) = file_path.strip_prefix(&prefix) else {
        return Err(sandbox_error("평가 자산의 파일 경로가 선언 경로 밖입니다", file_path));
    };
    if relative.split('/').any(|part| part.is_empty() || part == "." || part == "..") {
        return Err(sandbox_error("평가 자산의 파일 경로가 올바르지 않습니다", file_path));
    }
    Ok(relative.to_owned())
}

fn sync_directory(slot: &AssetSlot, files: &[AssetFile]) -> Result<(), String> {
    // JS `Map`: 같은 상대 경로는 처음 자리에서 값만 바뀐다
    let mut desired: Vec<(String, &AssetFile)> = Vec::new();
    for file in files {
        let relative = contained_relative(&slot.path, &file.path)?;
        match desired.iter_mut().find(|(existing, _)| existing == &relative) {
            Some(entry) => entry.1 = file,
            None => desired.push((relative, file)),
        }
    }
    let base = PathBuf::from(&slot.source);
    prune_directory(&base, "", &desired)?;
    for (relative, file) in &desired {
        let mut target = base.clone();
        for part in relative.split('/') {
            target.push(part);
        }
        ensure_directory(&base, target.parent().unwrap_or(&base))?;
        // 그 사이에 링크나 폴더가 생겼으면 지운다(링크는 링크만)
        if fs::symlink_metadata(&target).is_ok_and(|meta| !meta.is_file()) {
            safe_fs::remove_sandbox_dir(&target).map_err(io_text)?;
        }
        write_regular(&target, &file.content, file.executable)?;
    }
    Ok(())
}

/// 폴더 안에서 이번에 쓰지 않는 항목을 지운다. 폴더 자신(inode)은 그대로 두고 링크는 링크만 지운다(`pruneDirectory`)
fn prune_directory(base: &Path, relative: &str, desired: &[(String, &AssetFile)]) -> Result<(), String> {
    let dir = if relative.is_empty() { base.to_path_buf() } else { base.join(relative) };
    for entry in fs::read_dir(&dir).map_err(io_text)? {
        let entry = entry.map_err(io_text)?;
        let name = entry.file_name().to_string_lossy().into_owned();
        let child = if relative.is_empty() { name } else { format!("{relative}/{name}") };
        let target = entry.path();
        let meta = match fs::symlink_metadata(&target) {
            Ok(meta) => meta,
            Err(error) if error.kind() == ErrorKind::NotFound => continue,
            Err(error) => return Err(io_text(error)),
        };
        if desired.iter().any(|(path, _)| path == &child) {
            if !meta.is_file() {
                safe_fs::remove_sandbox_dir(&target).map_err(io_text)?;
            }
            continue;
        }
        let needed = desired.iter().any(|(path, _)| path.starts_with(&format!("{child}/")));
        if !needed || !meta.is_dir() {
            // 쓸 것이 없거나, 아래에 파일을 써야 하는데 폴더가 아니다(링크는 링크만 지운다). 폴더는 뒤의 `ensure_directory`가 만든다
            safe_fs::remove_sandbox_dir(&target).map_err(io_text)?;
            continue;
        }
        prune_directory(base, &child, desired)?;
    }
    Ok(())
}

/// `base` 안의 폴더를 만든다. 중간에 링크나 파일이 있으면 지우고 진짜 폴더를 만든다(`ensureDirectory`)
fn ensure_directory(base: &Path, dir: &Path) -> Result<(), String> {
    let relative = node_path::relative("/", &base.to_string_lossy(), &dir.to_string_lossy());
    if relative.is_empty() {
        return Ok(());
    }
    if relative == ".." || relative.starts_with("../") || relative.starts_with('/') {
        return Err(sandbox_error("평가 자산 복사본 폴더 밖에 쓸 수 없습니다", &dir.to_string_lossy()));
    }
    let real_base = real(&base.to_string_lossy())?;
    let mut current = base.to_path_buf();
    for part in relative.split('/') {
        current.push(part);
        let info = fs::symlink_metadata(&current).ok();
        if info.as_ref().is_some_and(|meta| !meta.is_dir()) {
            safe_fs::remove_sandbox_dir(&current).map_err(io_text)?;
        }
        if !fs::symlink_metadata(&current).is_ok_and(|meta| meta.is_dir()) {
            fs::create_dir(&current).map_err(io_text)?;
        }
        if !is_inside(&real_base, &real(&current.to_string_lossy())?) {
            return Err(sandbox_error("평가 자산 복사본 폴더 밖을 가리키는 링크가 있습니다", &current.to_string_lossy()));
        }
    }
    Ok(())
}
