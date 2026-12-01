//! 작업 복사본 시험이 함께 쓰는 도구(ADR-259, #1530): 시험용 세계(HOME·git 전역 설정을 임시 폴더로), 원본 프로젝트 만들기, 디스크 모양.
//! 디스크 모양을 만드는 규칙은 벡터 생성기(`vectors/gen-workdir-vectors.ts`)의 `walk`·`gitFacts`·`normalizer`와 같다. 한쪽을 고치면 다른 쪽도 고친다.
#![allow(dead_code)]
use std::os::unix::fs::{symlink, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Once;

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

static WORLD: Once = Once::new();
static WORLD_HOME: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

/// 이 시험 프로세스의 세계를 임시 폴더로 바꾼다: HOME과 git 전역 설정을 임시 폴더로, `GIT_*`는 모두 지운다(사용자의 `~/.gitconfig`·`~/.config`를 읽지도 쓰지도 않는다).
/// 프로세스에 한 번만 한다. 돌려주는 것은 그 HOME
pub fn world_home() -> &'static Path {
    WORLD.call_once(|| {
        let home = tempfile::Builder::new().prefix("wdtest-home-").tempdir().expect("임시 HOME").keep();
        std::fs::write(home.join(".gitconfig"), "[user]\n\tname = Fixture User\n\temail = fixture@example.invalid\n[init]\n\tdefaultBranch = main\n").unwrap();
        for (key, _) in std::env::vars() {
            if key.starts_with("GIT_") {
                std::env::remove_var(key);
            }
        }
        std::env::set_var("HOME", &home);
        std::env::set_var("XDG_CONFIG_HOME", home.join(".config"));
        WORLD_HOME.set(home).unwrap();
    });
    WORLD_HOME.get().unwrap()
}

pub fn git(dir: &Path, args: &[&str]) -> Result<String, String> {
    let home = world_home();
    let out = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .env_clear()
        .env("PATH", std::env::var("PATH").unwrap_or_default())
        .env("HOME", home)
        .env("LC_ALL", "C")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_AUTHOR_DATE", "2020-01-01T00:00:00Z")
        .env("GIT_COMMITTER_DATE", "2020-01-01T00:00:00Z")
        .output()
        .map_err(|error| error.to_string())?;
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).into_owned())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).into_owned())
    }
}

fn write_entry(root: &Path, entry: &Value) {
    let path = root.join(entry["path"].as_str().unwrap());
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    let kind = entry.get("kind").and_then(Value::as_str).unwrap_or("file");
    let mode = entry.get("mode").and_then(Value::as_str);
    match kind {
        "dir" => {
            std::fs::create_dir_all(&path).unwrap();
            if let Some(mode) = mode {
                std::fs::set_permissions(&path, std::fs::Permissions::from_mode(u32::from_str_radix(mode, 8).unwrap())).unwrap();
            }
        }
        "link" => symlink(entry["target"].as_str().unwrap(), &path).unwrap(),
        _ => {
            std::fs::write(&path, entry.get("content").and_then(Value::as_str).unwrap_or("")).unwrap();
            let bits = if kind == "exec" { 0o755 } else { u32::from_str_radix(mode.unwrap_or("644"), 8).unwrap() };
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(bits)).unwrap();
        }
    }
}

/// 벡터의 `fixture`로 원본 프로젝트를 만든다. 돌려주는 것은 (원본 루트, 프로젝트 폴더)
pub fn build_source(fixture: &Value, parent: &Path) -> (PathBuf, PathBuf) {
    let mut root = parent.to_path_buf();
    if let Some(prefix) = fixture.get("prefix").and_then(Value::as_str) {
        root.push(prefix);
    }
    root.push(fixture["name"].as_str().unwrap());
    std::fs::create_dir_all(&root).unwrap();
    let entries = fixture["entries"].as_array().unwrap();
    for entry in entries.iter().filter(|entry| entry.get("late").is_none()) {
        write_entry(&root, entry);
    }
    if let Some(spec) = fixture.get("git") {
        let at = root.join(spec.get("at").and_then(Value::as_str).unwrap_or("."));
        git(&at, &["init", "-q", "-b", spec.get("branch").and_then(Value::as_str).unwrap_or("main")]).unwrap();
        if let Some(origin) = spec.get("origin").and_then(Value::as_str) {
            git(&at, &["remote", "add", "origin", origin]).unwrap();
        }
        if spec["commit"].as_bool().unwrap() {
            git(&at, &["add", "-A"]).unwrap();
            git(&at, &["commit", "-q", "--allow-empty", "-m", "initial 커밋"]).unwrap();
            if spec.get("detach").and_then(Value::as_bool).unwrap_or(false) {
                git(&at, &["checkout", "-q", "--detach"]).unwrap();
            }
        }
    }
    for entry in entries.iter().filter(|entry| entry.get("late").is_some()) {
        write_entry(&root, entry);
    }
    let project = root.join(fixture.get("projectDir").and_then(Value::as_str).unwrap_or("."));
    (root, project)
}

/// 폴더의 모양: 종류·권한 비트·내용 해시·링크 대상. 맨 위의 `skip` 이름은 건너뛴다. 이름은 바이트 순
pub fn walk(root: &Path, skip: &[&str]) -> Vec<String> {
    fn inner(root: &Path, rel: &str, skip: &[&str], out: &mut Vec<String>) {
        let mut names: Vec<_> = std::fs::read_dir(root.join(rel)).unwrap().map(|entry| entry.unwrap().file_name()).collect();
        names.sort_by(|a, b| a.as_encoded_bytes().cmp(b.as_encoded_bytes()));
        for name in names {
            let name = name.to_str().unwrap().to_owned();
            let relative = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
            if rel.is_empty() && skip.contains(&name.as_str()) {
                continue;
            }
            let full = root.join(&relative);
            let meta = std::fs::symlink_metadata(&full).unwrap();
            let mode = format!("{:o}", meta.permissions().mode() & 0o7777);
            if meta.file_type().is_symlink() {
                out.push(format!("link {relative} -> {}", std::fs::read_link(&full).unwrap().to_str().unwrap()));
            } else if meta.is_dir() {
                out.push(format!("dir {mode} {relative}"));
                inner(root, &relative, skip, out);
            } else {
                let digest = Sha256::digest(std::fs::read(&full).unwrap());
                out.push(format!("file {mode} {relative} {}", digest.iter().map(|b| format!("{b:02x}")).collect::<String>()));
            }
        }
    }
    let mut out = Vec::new();
    inner(root, "", skip, &mut out);
    out
}

/// 임시 경로와 40자리 sha를 바꿔 적는다(생성기의 `normalizer`와 같다)
pub struct Normalizer(Vec<(String, &'static str)>);

impl Normalizer {
    pub fn new(src: &[String], home: &[String], root: &[String]) -> Self {
        let mut pairs: Vec<(String, &'static str)> = Vec::new();
        pairs.extend(src.iter().map(|p| (p.clone(), "<SRC>")));
        pairs.extend(home.iter().map(|p| (p.clone(), "<HOME>")));
        pairs.extend(root.iter().map(|p| (p.clone(), "<ROOT>")));
        pairs.sort_by(|a, b| b.0.encode_utf16().count().cmp(&a.0.encode_utf16().count()));
        Self(pairs)
    }

    pub fn apply(&self, text: &str) -> String {
        let mut out = text.to_owned();
        for (from, to) in &self.0 {
            out = out.split(from.as_str()).collect::<Vec<_>>().join(to);
        }
        replace_shas(&out)
    }
}

/// `/\b[0-9a-f]{40}\b/g`: ASCII 단어 글자의 연속이 정확히 소문자 16진수 40개일 때
fn replace_shas(text: &str) -> String {
    let word = |c: char| c.is_ascii_alphanumeric() || c == '_';
    let mut out = String::new();
    let mut run = String::new();
    let flush = |run: &mut String, out: &mut String| {
        if run.len() == 40 && run.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
            out.push_str("<SHA>");
        } else {
            out.push_str(run);
        }
        run.clear();
    };
    for c in text.chars() {
        if word(c) {
            run.push(c);
        } else {
            flush(&mut run, &mut out);
            out.push(c);
        }
    }
    flush(&mut run, &mut out);
    out
}

fn lines(norm: &Normalizer, text: &str) -> Vec<String> {
    norm.apply(text).split('\n').filter(|line| !line.is_empty()).map(str::to_owned).collect()
}

pub fn git_facts(dir: &Path, git_dir: Option<&Path>, norm: &Normalizer) -> Value {
    let place: Vec<String> = match git_dir {
        Some(gd) => vec!["--git-dir".into(), gd.to_str().unwrap().into(), "--work-tree".into(), dir.to_str().unwrap().into()],
        None => Vec::new(),
    };
    let run = |args: &[&str]| -> String {
        let mut all: Vec<&str> = place.iter().map(String::as_str).collect();
        all.extend_from_slice(args);
        match git(dir, &all) {
            Ok(text) => text,
            Err(error) => format!("ERR {}", error.split('\n').next().unwrap_or("")),
        }
    };
    let gdir = git_dir.map(Path::to_path_buf).unwrap_or_else(|| dir.join(".git"));
    let exclude = std::fs::read_to_string(gdir.join("info").join("exclude")).unwrap_or_else(|_| "NONE".to_owned());
    let mut excluded: Vec<String> = Vec::new();
    if let Ok(shas) = std::fs::read_dir(gdir.join("b-studio").join("excluded")) {
        let mut shas: Vec<_> = shas.map(|e| e.unwrap().file_name()).collect();
        shas.sort();
        for sha in shas {
            for line in walk(&gdir.join("b-studio").join("excluded").join(sha), &[]) {
                excluded.push(norm.apply(&line));
            }
        }
    }
    // `git init`은 파일 시스템을 살펴 대소문자를 구분하지 않으면 `core.ignorecase`, macOS면 `core.precomposeunicode`를 적는다. 엔진이 아니라 기계에 달린 값이라 견주지 않는다(트러블슈팅 378)
    let mut config: Vec<String> = lines(norm, &run(&["config", "--local", "--list"])).into_iter().filter(|line| !line.starts_with("core.ignorecase=") && !line.starts_with("core.precomposeunicode=")).collect();
    config.sort();
    let mut top: Vec<String> = std::fs::read_dir(&gdir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_str().unwrap().to_owned())
        .filter(|name| ["b-studio-hooks", "info", "hooks", "refs", "HEAD", "config", "index"].contains(&name.as_str()))
        .collect();
    top.sort();
    json!({
        "status": lines(norm, &run(&["status", "--porcelain=v1", "--untracked-files=all"])),
        "log": lines(norm, &run(&["log", "--format=%s"])),
        "count": lines(norm, &run(&["rev-list", "--count", "HEAD"])),
        "branch": lines(norm, &run(&["branch", "--show-current"])),
        "tracked": lines(norm, &run(&["ls-files", "-s"])),
        "config": config,
        "exclude": norm.apply(&exclude).split('\n').collect::<Vec<_>>(),
        "excluded": excluded,
        "gitTop": top,
    })
}
