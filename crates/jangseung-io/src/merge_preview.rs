//! 같은 프로젝트의 두 세션이 서로의 최신 체크포인트를 병합하면 충돌하는지 **미리 재생**한다(ADR-267).
//!
//! 알림만 한다: 결과가 게이트 판정·체크포인트·작업 복사본·인덱스·참조 어느 것도 바꾸지 않는다. 확인하지 못한 것은 "충돌 없음"이 아니라
//! [`MergePreview::Unknown`]이다(git 실패·시간 초과·지원하지 않는 git·객체를 볼 수 없음·시작 시점이 달라 기준을 모름).
//!
//! 세션마다 저장소가 따로다(작업 복사본 복제 또는 세션 폴더의 별도 `.git`). 두 커밋을 한 곳에서 견주려고 **세션 저장소에서 git을 돌리지 않는다**:
//! 에이전트가 쓸 수 있는 저장소의 `config`(병합 드라이버·필터·fsmonitor 등)가 우리 프로세스에서 실행되면 안 된다.
//! 대신 이 호출만 쓰는 빈 bare 저장소를 임시 폴더에 만들고, 두 세션의 `objects` 폴더를 `GIT_ALTERNATE_OBJECT_DIRECTORIES`로 읽기 전용으로 연결한다.
//! `merge-tree --write-tree`가 만드는 새 트리 객체는 그 임시 저장소에만 쓰이고, 끝나면(시간 초과로 중단돼도) 임시 폴더째 지운다.
//! 세션 저장소에는 참조도 객체도 남지 않는다 — 임시 참조를 만들지 않으므로 지울 순서도 없다.
//!
//! 병합 기준: 두 커밋의 공통 조상이 있으면(같은 원본 저장소의 복제) git이 정한다. 없으면(세션이 폴더를 각자 `git init`한 경우) 각 저장소의 유일한
//! 루트 커밋(= 세션 시작 체크포인트)의 트리가 **같을 때만** 그 루트를 기준으로 쓴다. 다르면 합칠 기준을 알 수 없어 `Unknown`이다.
//!
//! **한계(믿는 범위):** 세션 저장소는 에이전트가 쓸 수 있다. git은 loose 객체를 읽을 때 내용 해시를 다시 계산하지 않으므로, 저장소의 객체 파일을 바꿔 둔 에이전트는
//! 충돌을 숨기거나 거짓 충돌·파일 이름을 만들 수 있다(해시를 확인하지 않는다). 그래서 이 결과는 알림용 **추정**이다: 게이트·체크포인트·완료 판정은 이 값을 읽지 않는다.
//! 메모리·CPU 상한(rlimit)도 없고 시간(마감)과 출력 4MiB 상한뿐이다.
//!
//! 읽을 값 규칙: 커밋 id는 소문자 16진 40·64자만 받는다(`-`로 시작하는 값이 옵션으로 읽히지 않게). 경로는 인자 배열로 넘기고 셸을 거치지 않는다.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use crate::checkpoint_remote::{git_env, GIT_HARDENING};
use crate::process_bytes::run_command_bytes;

/// 한 번의 재생이 쓸 수 있는 시간(모든 git 호출 합). 로컬 재생은 보통 0.1초 안이다
pub const DEFAULT_TIMEOUT_MS: u64 = 15_000;
/// 결과에 싣는 충돌 파일 이름의 수. 넘으면 `total`만 늘어난다(잘렸다는 사실은 `total > files.len()`으로 알 수 있다)
pub const MAX_FILES: usize = 50;
/// git 한 번의 출력 상한. 넘으면 멈추고 `Unknown`이다
const OUTPUT_LIMIT: usize = 4 * 1024 * 1024;
/// `merge-tree --merge-base`(2.40)가 필요하다
const MIN_GIT: (u32, u32) = (2, 40);

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MergePreview {
    Clean,
    /// `files`는 최대 [`MAX_FILES`]개, `total`은 git이 알린 충돌 파일 수
    Conflict { files: Vec<String>, total: usize },
    Unknown { reason: String },
}

/// 한 세션의 저장소와 최신 체크포인트
#[derive(Debug, Clone, Copy)]
pub struct Side<'a> {
    /// 세션 체크포인트 저장소의 git 디렉터리(`CheckpointStore.gitDir`). 절대 경로
    pub git_dir: &'a str,
    pub head: &'a str,
}

fn unknown(reason: impl Into<String>) -> MergePreview {
    MergePreview::Unknown { reason: reason.into() }
}

/// 소문자 16진 40자(sha1) 또는 64자(sha256)
pub fn is_commit_id(text: &str) -> bool {
    matches!(text.len(), 40 | 64) && text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// 두 체크포인트를 병합해 보고 충돌 여부를 돌려준다. 던지지 않는다. `timeout_ms`는 전체 상한이다
pub async fn merge_preview(git_bin: &str, a: &Side<'_>, b: &Side<'_>, timeout_ms: u64) -> MergePreview {
    let budget = Budget { deadline: tokio::time::Instant::now() + Duration::from_millis(timeout_ms), seconds: timeout_ms as f64 / 1000.0 };
    // 시간이 넘으면 git 자식을 먼저 죽이고 끝난 것을 확인한 뒤 임시 폴더를 지우도록 각 호출이 마감을 직접 본다(Future를 버리면 자식 종료가 비동기라
    // 살아 있는 git이 지워지는 폴더에 쓰다 찌꺼기를 남길 수 있다). 바깥 `timeout`은 마감이 듣지 않는 경우를 위한 뒷받침일 뿐이다
    match tokio::time::timeout(Duration::from_millis(timeout_ms) + BACKSTOP_GRACE, replay(git_bin, a, b, budget)).await {
        Ok(result) => result,
        Err(_) => unknown(budget.message()),
    }
}

/// 마감을 듣지 않는 호출(이미 끝나가는 일)을 위한 여유
const BACKSTOP_GRACE: Duration = Duration::from_secs(5);

#[derive(Clone, Copy)]
struct Budget {
    deadline: tokio::time::Instant,
    seconds: f64,
}

impl Budget {
    fn message(&self) -> String {
        format!("{}초 안에 끝나지 않았습니다", self.seconds)
    }
}

async fn replay(git_bin: &str, a: &Side<'_>, b: &Side<'_>, budget: Budget) -> MergePreview {
    if !is_commit_id(a.head) || !is_commit_id(b.head) {
        return unknown("체크포인트 id 형식이 맞지 않습니다");
    }
    if a.head == b.head {
        return MergePreview::Clean;
    }
    let (objects_a, objects_b) = match (objects_dir(a.git_dir), objects_dir(b.git_dir)) {
        (Ok(a), Ok(b)) => (a, b),
        (Err(reason), _) | (_, Err(reason)) => return unknown(reason),
    };
    match git_version(git_bin, budget).await {
        Ok(Some(version)) if version >= MIN_GIT => {}
        Ok(Some((major, minor))) => return unknown(format!("git {major}.{minor}은 병합 재생을 지원하지 않습니다({}.{} 이상 필요)", MIN_GIT.0, MIN_GIT.1)),
        Ok(None) => return unknown("git 버전을 읽지 못했습니다"),
        Err(reason) => return unknown(reason),
    }
    let scratch = match Scratch::create() {
        Ok(scratch) => scratch,
        Err(reason) => return unknown(reason),
    };
    let alternates = format!("{}:{}", objects_a.display(), objects_b.display());
    let run = Runner { git_bin, git_dir: scratch.path(), alternates, budget };
    if let Err(reason) = run.ok(&["init", "--bare", "--quiet", &scratch.path().to_string_lossy()], false).await {
        return unknown(format!("임시 저장소를 만들지 못했습니다: {reason}"));
    }
    run.preview(a.head, b.head).await
}

/// `<git_dir>/objects`. 링크·비디렉터리·`:`가 든 경로(대체 객체 목록의 구분자)는 받지 않는다
fn objects_dir(git_dir: &str) -> Result<PathBuf, String> {
    let objects = Path::new(git_dir).join("objects");
    if !Path::new(git_dir).is_absolute() || git_dir.contains(':') || git_dir.contains('\0') {
        return Err("세션 저장소 경로를 객체 연결에 쓸 수 없습니다".to_owned());
    }
    match std::fs::symlink_metadata(&objects) {
        Ok(meta) if meta.is_dir() => Ok(objects),
        _ => Err("세션 저장소의 객체 폴더를 읽지 못했습니다(다른 저장소이거나 없어졌습니다)".to_owned()),
    }
}

/// `Err`은 마감이 넘은 것, `Ok(None)`은 읽지 못한 것
async fn git_version(git_bin: &str, budget: Budget) -> Result<Option<(u32, u32)>, String> {
    let out = run_command_bytes(git_bin, &["--version".to_owned()], None, Some(&git_env()), None, tokio::time::sleep_until(budget.deadline), 4096).await;
    if out.aborted {
        return Err(budget.message());
    }
    if out.exit_code != Some(0) {
        return Ok(None);
    }
    Ok(parse_git_version(&String::from_utf8_lossy(&out.stdout)))
}

/// `git version 2.48.0` · `git version 2.39.5 (Apple Git-154)`
pub fn parse_git_version(text: &str) -> Option<(u32, u32)> {
    let rest = text.trim().strip_prefix("git version ")?;
    let mut parts = rest.split(|c: char| !c.is_ascii_digit()).filter(|part| !part.is_empty());
    Some((parts.next()?.parse().ok()?, parts.next()?.parse().ok()?))
}

/// 이 호출만 쓰는 임시 bare 저장소 자리. 지워지는 것은 이 호출이 배타적으로 만든 폴더뿐이다
struct Scratch {
    dir: PathBuf,
}

static SCRATCH_SEQ: AtomicU64 = AtomicU64::new(0);

impl Scratch {
    fn create() -> Result<Self, String> {
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
        let dir = std::env::temp_dir().join(format!("b-studio-merge-preview-{}-{nanos}-{}", std::process::id(), SCRATCH_SEQ.fetch_add(1, Ordering::Relaxed)));
        let mut builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        // 이미 있으면 실패한다(남의 폴더나 링크를 쓰지도 지우지도 않는다)
        builder.create(&dir).map_err(|error| format!("임시 폴더를 만들지 못했습니다: {error}"))?;
        Ok(Self { dir })
    }

    fn path(&self) -> &Path {
        &self.dir
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

struct Output {
    code: i32,
    stdout: Vec<u8>,
}

struct Runner<'a> {
    git_bin: &'a str,
    git_dir: &'a Path,
    alternates: String,
    budget: Budget,
}

impl Runner<'_> {
    /// 임시 저장소에서 git 하나를 인자 배열로 돌린다. 종료 코드를 그대로 돌려준다. 신호로 죽었거나 띄우지 못했거나 출력이 넘치면 `Err`
    async fn run(&self, args: &[&str], with_alternates: bool) -> Result<Output, String> {
        let mut full: Vec<String> = GIT_HARDENING.iter().map(|a| (*a).to_owned()).collect();
        if args.first() != Some(&"init") {
            full.extend(["--git-dir".to_owned(), self.git_dir.to_string_lossy().into_owned()]);
        }
        full.extend(args.iter().map(|a| (*a).to_owned()));
        let mut env = git_env();
        let mut set = |name: &str, value: &str| {
            env.retain(|(key, _)| key != name);
            env.push((name.to_owned(), value.to_owned()));
        };
        // 사용자·시스템 설정에 결과가 달라지지 않게 한다(병합 판정은 기계마다 같아야 한다)
        set("GIT_CONFIG_NOSYSTEM", "1");
        set("GIT_CONFIG_GLOBAL", "/dev/null");
        if with_alternates {
            set("GIT_ALTERNATE_OBJECT_DIRECTORIES", &self.alternates);
        }
        let out = run_command_bytes(self.git_bin, &full, None, Some(&env), None, tokio::time::sleep_until(self.budget.deadline), OUTPUT_LIMIT).await;
        if let Some(spawn) = out.spawn_error {
            return Err(spawn);
        }
        if out.aborted {
            return Err(self.budget.message());
        }
        if out.overflowed {
            return Err("git 출력이 너무 큽니다".to_owned());
        }
        match out.exit_code {
            Some(code) => Ok(Output { code, stdout: out.stdout }),
            None => Err(format!("git이 신호로 끝났습니다: {}", first_line(&String::from_utf8_lossy(&out.stderr)))),
        }
    }

    /// 종료 코드 0만 성공이다
    async fn ok(&self, args: &[&str], with_alternates: bool) -> Result<Vec<u8>, String> {
        let out = self.run(args, with_alternates).await?;
        if out.code == 0 {
            Ok(out.stdout)
        } else {
            Err(format!("git {} 실패(종료 코드 {})", args.first().unwrap_or(&""), out.code))
        }
    }

    async fn lines(&self, args: &[&str]) -> Result<Vec<String>, String> {
        let stdout = self.ok(args, true).await?;
        Ok(String::from_utf8_lossy(&stdout).lines().map(str::to_owned).collect())
    }

    async fn preview(&self, a: &str, b: &str) -> MergePreview {
        // 공통 조상: 0이면 있다, 1이면 없다(다른 코드는 오류 — 객체를 볼 수 없는 경우 등)
        let base = match self.run(&["merge-base", a, b], true).await {
            Ok(out) if out.code == 0 => None,
            Ok(out) if out.code == 1 => match self.root_base(a, b).await {
                Ok(root) => Some(root),
                Err(reason) => return unknown(reason),
            },
            Ok(out) => return unknown(format!("두 체크포인트를 git이 읽지 못했습니다(종료 코드 {})", out.code)),
            Err(reason) => return unknown(reason),
        };
        let base_arg = base.as_ref().map(|root| format!("--merge-base={root}"));
        let mut args = vec!["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z"];
        if let Some(arg) = base_arg.as_deref() {
            args.push(arg);
        }
        args.extend([a, b]);
        match self.run(&args, true).await {
            Ok(out) => parse_merge_tree(out.code, &out.stdout),
            Err(reason) => unknown(reason),
        }
    }

    /// 공통 조상이 없을 때의 기준: 두 저장소의 유일한 루트 커밋의 트리가 같으면 그 루트(세션이 같은 폴더에서 시작했다)
    async fn root_base(&self, a: &str, b: &str) -> Result<String, String> {
        let root = |lines: Vec<String>| -> Result<String, String> {
            match lines.as_slice() {
                [only] if is_commit_id(only) => Ok(only.clone()),
                _ => Err("기록의 시작 커밋이 하나로 정해지지 않아 합칠 기준을 알 수 없습니다".to_owned()),
            }
        };
        let root_a = root(self.lines(&["rev-list", "--max-parents=0", a]).await?)?;
        let root_b = root(self.lines(&["rev-list", "--max-parents=0", b]).await?)?;
        let (tree_a, tree_b) = (format!("{root_a}^{{tree}}"), format!("{root_b}^{{tree}}"));
        let trees = self.lines(&["rev-parse", &tree_a, &tree_b]).await?;
        match trees.as_slice() {
            [x, y] if x == y => Ok(root_a),
            [_, _] => Err("두 세션이 시작한 시점의 프로젝트 내용이 달라 합칠 기준을 알 수 없습니다".to_owned()),
            _ => Err("시작 커밋의 트리를 읽지 못했습니다".to_owned()),
        }
    }
}

/// `merge-tree --write-tree --name-only --no-messages -z`의 결과. 종료 코드 0은 깨끗, 1은 충돌, 그 밖은 오류다.
/// 출력은 `트리id\0` 뒤에 충돌 파일 이름이 `\0`로 이어진다. 트리 id 모양이 아니면 코드 0이어도 믿지 않는다
pub fn parse_merge_tree(code: i32, stdout: &[u8]) -> MergePreview {
    let mut parts = stdout.split(|b| *b == 0);
    let tree = parts.next().map(|t| String::from_utf8_lossy(t).into_owned()).unwrap_or_default();
    if !is_commit_id(&tree) {
        return unknown(format!("병합 결과를 읽지 못했습니다(종료 코드 {code})"));
    }
    match code {
        0 => MergePreview::Clean,
        1 => {
            let mut names: Vec<String> = Vec::new();
            for part in parts {
                // 빈 조각은 파일 목록의 끝이다(그 뒤는 안내 글)
                if part.is_empty() {
                    break;
                }
                let name = String::from_utf8_lossy(part).into_owned();
                if !names.contains(&name) {
                    names.push(name);
                }
            }
            let total = names.len();
            names.truncate(MAX_FILES);
            MergePreview::Conflict { files: names, total }
        }
        other => unknown(format!("병합을 재생하지 못했습니다(종료 코드 {other})")),
    }
}

fn first_line(text: &str) -> String {
    text.lines().next().unwrap_or("").trim().chars().take(200).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn git(dir: &Path, args: &[&str]) -> String {
        let out = std::process::Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(["-c", "user.name=t", "-c", "user.email=t@e", "-c", "commit.gpgsign=false"])
            .args(args)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .output()
            .expect("git");
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).trim().to_owned()
    }

    fn init(dir: &Path, files: &[(&str, &str)]) -> String {
        git(dir, &["init", "-q", "-b", "main"]);
        for (name, text) in files {
            std::fs::write(dir.join(name), text).unwrap();
        }
        git(dir, &["add", "-A"]);
        git(dir, &["commit", "-q", "-m", "base"]);
        git(dir, &["rev-parse", "HEAD"])
    }

    fn commit(dir: &Path, files: &[(&str, &str)]) -> String {
        for (name, text) in files {
            std::fs::write(dir.join(name), text).unwrap();
        }
        git(dir, &["add", "-A"]);
        git(dir, &["commit", "-q", "-m", "c"]);
        git(dir, &["rev-parse", "HEAD"])
    }

    fn side<'a>(dir: &'a Path, head: &'a str, buf: &'a mut String) -> Side<'a> {
        *buf = dir.join(".git").to_string_lossy().into_owned();
        Side { git_dir: buf, head }
    }

    /// 같은 원본에서 복제한 두 저장소(공통 조상 있음)
    fn clones(files: &[(&str, &str)]) -> (tempfile::TempDir, PathBuf, PathBuf) {
        let root = tempfile::tempdir().unwrap();
        let origin = root.path().join("origin");
        std::fs::create_dir(&origin).unwrap();
        init(&origin, files);
        let (a, b) = (root.path().join("a"), root.path().join("b"));
        for dest in [&a, &b] {
            let out = std::process::Command::new("git").args(["clone", "-q"]).arg(&origin).arg(dest).env("GIT_CONFIG_GLOBAL", "/dev/null").output().unwrap();
            assert!(out.status.success());
        }
        (root, a, b)
    }

    async fn preview(a: &Path, ha: &str, b: &Path, hb: &str) -> MergePreview {
        let (mut x, mut y) = (String::new(), String::new());
        let (sa, sb) = (side(a, ha, &mut x), side(b, hb, &mut y));
        merge_preview("git", &sa, &sb, DEFAULT_TIMEOUT_MS).await
    }

    /// 작업 복사본·인덱스·참조·객체 폴더를 지문으로 만든다(비파괴 확인)
    fn fingerprint(dir: &Path) -> String {
        let mut out = String::new();
        for args in [&["status", "--porcelain=v1", "-uall"][..], &["show-ref"][..], &["count-objects", "-v"][..], &["ls-files", "-s"][..]] {
            out.push_str(&git(dir, args));
            out.push('\n');
        }
        out.push_str(&git(dir, &["for-each-ref"]));
        // 객체 폴더의 모든 파일 이름
        let mut names: Vec<String> = Vec::new();
        let mut stack = vec![dir.join(".git").join("objects")];
        while let Some(path) = stack.pop() {
            for entry in std::fs::read_dir(&path).unwrap() {
                let entry = entry.unwrap();
                if entry.file_type().unwrap().is_dir() {
                    stack.push(entry.path());
                } else {
                    names.push(entry.path().to_string_lossy().into_owned());
                }
            }
        }
        names.sort();
        out.push_str(&names.join("\n"));
        let mut index = std::fs::read(dir.join(".git").join("index")).unwrap_or_default();
        index.truncate(1 << 20);
        format!("{out}\n{}", index.len())
    }

    #[tokio::test]
    async fn 서로_다른_파일을_고치면_깨끗하다() {
        let (_root, a, b) = clones(&[("f1.txt", "1\n"), ("f2.txt", "2\n")]);
        let ha = commit(&a, &[("f1.txt", "A\n")]);
        let hb = commit(&b, &[("f2.txt", "B\n")]);
        assert_eq!(preview(&a, &ha, &b, &hb).await, MergePreview::Clean);
    }

    #[tokio::test]
    async fn 같은_파일의_같은_줄을_고치면_충돌이고_파일_이름을_준다() {
        let (_root, a, b) = clones(&[("f.txt", "x\n"), ("keep.txt", "k\n")]);
        let ha = commit(&a, &[("f.txt", "A\n")]);
        let hb = commit(&b, &[("f.txt", "B\n")]);
        assert_eq!(preview(&a, &ha, &b, &hb).await, MergePreview::Conflict { files: vec!["f.txt".into()], total: 1 });
    }

    #[tokio::test]
    async fn 삭제와_수정은_충돌이다() {
        let (_root, a, b) = clones(&[("g.txt", "g\n"), ("h.txt", "h\n")]);
        git(&a, &["rm", "-q", "g.txt"]);
        let ha = commit(&a, &[]);
        let hb = commit(&b, &[("g.txt", "g2\n")]);
        assert_eq!(preview(&a, &ha, &b, &hb).await, MergePreview::Conflict { files: vec!["g.txt".into()], total: 1 });
    }

    #[tokio::test]
    async fn 고친_파일_목록이_겹치지_않아도_충돌인_꼴은_충돌이다() {
        // 한쪽은 x 파일을, 다른 쪽은 x/inner.txt를 만든다. 고친 경로가 서로 다른데 합치면 폴더와 파일이 부딪친다
        let (_root, a, b) = clones(&[("keep.txt", "k\n")]);
        let base = git(&a, &["rev-parse", "HEAD"]);
        let ha = commit(&a, &[("x", "file\n")]);
        std::fs::create_dir(b.join("x")).unwrap();
        let hb = commit(&b, &[("x/inner.txt", "i\n")]);
        let touched = |dir: &Path, head: &str| -> Vec<String> { git(dir, &["diff", "--name-only", &base, head]).lines().map(str::to_owned).collect() };
        let (ta, tb) = (touched(&a, &ha), touched(&b, &hb));
        assert!(ta.iter().all(|file| !tb.contains(file)), "고친 파일이 겹치면 이 시험의 뜻이 없다: {ta:?} {tb:?}");
        let result = preview(&a, &ha, &b, &hb).await;
        assert!(matches!(&result, MergePreview::Conflict { files, total } if *total >= 1 && !files.is_empty()), "{result:?}");
    }

    #[tokio::test]
    async fn 이름_바꾸기끼리_서로_다른_곳으로_가면_충돌이다() {
        let (_root, a, b) = clones(&[("old.txt", "line one\nline two\nline three\nline four\n")]);
        git(&a, &["mv", "old.txt", "left.txt"]);
        let ha = commit(&a, &[]);
        git(&b, &["mv", "old.txt", "right.txt"]);
        let hb = commit(&b, &[]);
        let result = preview(&a, &ha, &b, &hb).await;
        assert!(matches!(&result, MergePreview::Conflict { files, .. } if !files.is_empty()), "{result:?}");
    }

    #[tokio::test]
    async fn 공통_조상이_없어도_시작_내용이_같으면_그_시작을_기준으로_재생한다() {
        // 세션이 같은 폴더를 각자 git init한 경우
        let root = tempfile::tempdir().unwrap();
        let (a, b) = (root.path().join("a"), root.path().join("b"));
        for dir in [&a, &b] {
            std::fs::create_dir(dir).unwrap();
        }
        let files = [("f.txt", "x\n"), ("g.txt", "y\n")];
        init(&a, &files);
        init(&b, &files);
        // 서로 다른 커밋 시각이라 루트 id는 다를 수 있다. 트리가 같다
        let ha = commit(&a, &[("f.txt", "A\n")]);
        let hb = commit(&b, &[("g.txt", "B\n")]);
        assert_eq!(preview(&a, &ha, &b, &hb).await, MergePreview::Clean);
        let ha2 = commit(&a, &[("g.txt", "A2\n")]);
        assert_eq!(preview(&a, &ha2, &b, &hb).await, MergePreview::Conflict { files: vec!["g.txt".into()], total: 1 });
    }

    #[tokio::test]
    async fn 공통_조상이_없고_시작_내용이_다르면_모른다() {
        let root = tempfile::tempdir().unwrap();
        let (a, b) = (root.path().join("a"), root.path().join("b"));
        for dir in [&a, &b] {
            std::fs::create_dir(dir).unwrap();
        }
        init(&a, &[("f.txt", "x\n")]);
        init(&b, &[("f.txt", "different\n")]);
        let (ha, hb) = (commit(&a, &[("f.txt", "A\n")]), commit(&b, &[("g.txt", "B\n")]));
        let result = preview(&a, &ha, &b, &hb).await;
        assert!(matches!(&result, MergePreview::Unknown { reason } if reason.contains("시작한 시점")), "{result:?}");
    }

    #[tokio::test]
    async fn 객체를_볼_수_없으면_모른다() {
        let (_root, a, b) = clones(&[("f.txt", "x\n")]);
        let ha = commit(&a, &[("f.txt", "A\n")]);
        let missing = "1".repeat(40);
        let result = preview(&a, &ha, &b, &missing).await;
        assert!(matches!(result, MergePreview::Unknown { .. }), "{result:?}");
    }

    #[tokio::test]
    async fn 세션_저장소_폴더가_없으면_모른다() {
        let (_root, a, b) = clones(&[("f.txt", "x\n")]);
        let ha = commit(&a, &[("f.txt", "A\n")]);
        let hb = commit(&b, &[("f.txt", "B\n")]);
        let (mut x, gone) = (String::new(), "/nonexistent-b-studio-dir/.git");
        let sa = side(&a, &ha, &mut x);
        let sb = Side { git_dir: gone, head: &hb };
        assert!(matches!(merge_preview("git", &sa, &sb, DEFAULT_TIMEOUT_MS).await, MergePreview::Unknown { .. }));
    }

    #[tokio::test]
    async fn git이_없거나_실패하면_모른다() {
        let (_root, a, b) = clones(&[("f.txt", "x\n")]);
        let (ha, hb) = (commit(&a, &[("f.txt", "A\n")]), commit(&b, &[("f.txt", "B\n")]));
        let (mut x, mut y) = (String::new(), String::new());
        let (sa, sb) = (side(&a, &ha, &mut x), side(&b, &hb, &mut y));
        let result = merge_preview("/nonexistent/git", &sa, &sb, DEFAULT_TIMEOUT_MS).await;
        assert!(matches!(result, MergePreview::Unknown { .. }), "{result:?}");
        // 실패하는 git(항상 종료 코드 3)
        let dir = tempfile::tempdir().unwrap();
        let fake = dir.path().join("git");
        std::fs::write(&fake, "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 'git version 2.48.0'; exit 0; fi\nexit 3\n").unwrap();
        std::fs::set_permissions(&fake, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        let result = merge_preview(&fake.to_string_lossy(), &sa, &sb, DEFAULT_TIMEOUT_MS).await;
        assert!(matches!(result, MergePreview::Unknown { .. }), "{result:?}");
    }

    #[tokio::test]
    async fn 오래된_git은_모른다로_답한다() {
        let (_root, a, b) = clones(&[("f.txt", "x\n")]);
        let (ha, hb) = (commit(&a, &[("f.txt", "A\n")]), commit(&b, &[("f.txt", "B\n")]));
        let (mut x, mut y) = (String::new(), String::new());
        let (sa, sb) = (side(&a, &ha, &mut x), side(&b, &hb, &mut y));
        let dir = tempfile::tempdir().unwrap();
        let fake = dir.path().join("git");
        std::fs::write(&fake, "#!/bin/sh\necho 'git version 2.39.5 (Apple Git-154)'\n").unwrap();
        std::fs::set_permissions(&fake, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        let result = merge_preview(&fake.to_string_lossy(), &sa, &sb, DEFAULT_TIMEOUT_MS).await;
        assert!(matches!(&result, MergePreview::Unknown { reason } if reason.contains("2.39")), "{result:?}");
    }

    /// 부른 인자를 로그에 적은 뒤 `then`을 실행하는 git 껍데기. 로그에서 임시 저장소 자리(`init --bare --quiet <자리>`)를 읽는다
    fn spy_git(dir: &Path, then: &str) -> (String, PathBuf) {
        let log = dir.join("calls.log");
        let file = dir.join("git");
        std::fs::write(&file, format!("#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 'git version 2.48.0'; exit 0; fi\nprintf '%s\\n' \"$*\" >> '{}'\n{then}\n", log.display())).unwrap();
        std::fs::set_permissions(&file, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        (file.to_string_lossy().into_owned(), log)
    }

    fn scratch_in(log: &Path) -> PathBuf {
        let text = std::fs::read_to_string(log).unwrap();
        let line = text.lines().find(|line| line.contains("init --bare --quiet ")).expect("init을 불렀어야 한다");
        PathBuf::from(line.split("init --bare --quiet ").nth(1).unwrap().trim())
    }

    #[tokio::test]
    async fn 시간이_넘으면_모르고_임시_폴더도_남지_않는다() {
        let (_root, a, b) = clones(&[("f.txt", "x\n")]);
        let (ha, hb) = (commit(&a, &[("f.txt", "A\n")]), commit(&b, &[("f.txt", "B\n")]));
        let (mut x, mut y) = (String::new(), String::new());
        let (sa, sb) = (side(&a, &ha, &mut x), side(&b, &hb, &mut y));
        // 느린 git: 버전만 정상으로 답하고 나머지는 오래 잔다(init도 먼저 임시 폴더를 만든 뒤에 잔다 — 폴더는 우리가 먼저 만든다)
        let dir = tempfile::tempdir().unwrap();
        let pids = dir.path().join("pids");
        let (fake, log) = spy_git(dir.path(), &format!("echo $$ >> '{}'\nexec sleep 30", pids.display()));
        // 기계가 바쁘면 시간 상한이 임시 저장소를 만들기도 전에 닫힐 수 있다(그러면 지울 폴더가 아직 없다). 그럴 때만 상한을 늘려 다시 한다
        for timeout in [1500, 5000, 15_000] {
            let started = std::time::Instant::now();
            let result = merge_preview(&fake, &sa, &sb, timeout).await;
            assert!(started.elapsed() < Duration::from_secs(25));
            assert!(matches!(&result, MergePreview::Unknown { reason } if reason.contains("끝나지 않았습니다")), "{result:?}");
            if log.exists() {
                break;
            }
        }
        let scratch = scratch_in(&log);
        assert!(scratch.starts_with(std::env::temp_dir()), "{scratch:?}");
        assert!(!scratch.exists(), "임시 폴더가 남았습니다: {scratch:?}");
        // 돌아온 시점에 git 자식은 이미 끝나 있다(살아 있는 git이 지워지는 폴더에 쓰지 않는다)
        for pid in std::fs::read_to_string(&pids).unwrap().lines() {
            let alive = std::process::Command::new("kill").args(["-0", pid]).stderr(std::process::Stdio::null()).status().unwrap().success();
            assert!(!alive, "git 자식 {pid}이 돌아온 뒤에도 살아 있습니다");
        }
    }

    #[tokio::test]
    async fn 재생은_작업_복사본_인덱스_참조_객체를_바꾸지_않고_임시_폴더도_남기지_않는다() {
        let (_root, a, b) = clones(&[("f.txt", "x\n"), ("g.txt", "g\n")]);
        let ha = commit(&a, &[("f.txt", "A\n")]);
        let hb = commit(&b, &[("f.txt", "B\n")]);
        // 작업 복사본에 미커밋 변경과 추적하지 않는 파일도 둔다
        std::fs::write(a.join("g.txt"), "dirty\n").unwrap();
        std::fs::write(b.join("untracked.txt"), "u\n").unwrap();
        git(&b, &["add", "untracked.txt"]);
        let (before_a, before_b) = (fingerprint(&a), fingerprint(&b));
        let dirty_a = std::fs::read(a.join("g.txt")).unwrap();
        // 진짜 git을 부르되 부른 인자를 적는 껍데기로, 임시 저장소 자리와 부른 하위 명령을 본다
        let spy_dir = tempfile::tempdir().unwrap();
        let (spy, log) = spy_git(spy_dir.path(), "exec git \"$@\"");
        let (mut x, mut y) = (String::new(), String::new());
        let (sa, sb) = (side(&a, &ha, &mut x), side(&b, &hb, &mut y));
        for _ in 0..3 {
            assert!(matches!(merge_preview(&spy, &sa, &sb, DEFAULT_TIMEOUT_MS).await, MergePreview::Conflict { .. }));
        }
        let calls = std::fs::read_to_string(&log).unwrap();
        // 세션 저장소에 대고 부른 git은 하나도 없다(모든 호출이 임시 저장소를 가리킨다)
        for line in calls.lines().filter(|line| !line.contains("init --bare")) {
            assert!(line.contains("--git-dir /") && line.contains("b-studio-merge-preview-"), "{line}");
            assert!(!line.contains(&a.to_string_lossy().into_owned()) && !line.contains(&b.to_string_lossy().into_owned()), "{line}");
        }
        assert_eq!(fingerprint(&a), before_a);
        assert_eq!(fingerprint(&b), before_b);
        assert_eq!(std::fs::read(a.join("g.txt")).unwrap(), dirty_a);
        assert!(!scratch_in(&log).exists(), "임시 폴더가 남았습니다");
    }

    #[test]
    fn 커밋_id는_소문자_16진_40자나_64자만_받는다() {
        assert!(is_commit_id(&"a".repeat(40)) && is_commit_id(&"0".repeat(64)));
        for bad in ["", "--upload-pack=x", &"A".repeat(40), &"g".repeat(40), &"a".repeat(39), &format!("-{}", "a".repeat(39))] {
            assert!(!is_commit_id(bad), "{bad}");
        }
    }

    #[test]
    fn 옵션처럼_보이는_id는_git을_한_번도_부르기_전에_모른다로_답한다() {
        // git 껍데기가 부르면 로그를 남긴다. 형식이 틀린 id는 `git --version`조차 부르기 전에 걸러야 한다
        let dir = tempfile::tempdir().unwrap();
        let (spy, log) = spy_git(dir.path(), "exit 0");
        let good = "a".repeat(40);
        for bad in ["--output=/tmp/x", "-c", "ABCDEF0123456789ABCDEF0123456789ABCDEF01", ""] {
            let result = futures_block(async { merge_preview(&spy, &Side { git_dir: "/x/.git", head: bad }, &Side { git_dir: "/y/.git", head: &good }, 1000).await });
            assert!(matches!(&result, MergePreview::Unknown { reason } if reason.contains("형식")), "{bad}: {result:?}");
            let result = futures_block(async { merge_preview(&spy, &Side { git_dir: "/x/.git", head: &good }, &Side { git_dir: "/y/.git", head: bad }, 1000).await });
            assert!(matches!(result, MergePreview::Unknown { .. }), "{bad}");
        }
        assert!(!log.exists(), "git을 불렀습니다");
    }

    fn futures_block<T>(future: impl std::future::Future<Output = T>) -> T {
        tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(future)
    }

    #[test]
    fn git_버전_글을_읽는다() {
        assert_eq!(parse_git_version("git version 2.48.0\n"), Some((2, 48)));
        assert_eq!(parse_git_version("git version 2.39.5 (Apple Git-154)"), Some((2, 39)));
        assert_eq!(parse_git_version("git version 2.50.0.windows.1"), Some((2, 50)));
        assert_eq!(parse_git_version("nonsense"), None);
    }

    #[test]
    fn merge_tree_출력_읽기() {
        let tree = "a".repeat(40);
        assert_eq!(parse_merge_tree(0, format!("{tree}\0").as_bytes()), MergePreview::Clean);
        assert_eq!(parse_merge_tree(1, format!("{tree}\0a b.txt\0dir/c\0").as_bytes()), MergePreview::Conflict { files: vec!["a b.txt".into(), "dir/c".into()], total: 2 });
        // 같은 이름은 한 번만, 빈 조각 뒤는 안내 글이라 읽지 않는다
        assert_eq!(parse_merge_tree(1, format!("{tree}\0x\0x\0\0안내\0").as_bytes()), MergePreview::Conflict { files: vec!["x".into()], total: 1 });
        // 종료 코드 0이어도 트리 id가 아니면 믿지 않는다. 128 같은 코드도 모른다
        assert!(matches!(parse_merge_tree(0, b""), MergePreview::Unknown { .. }));
        assert!(matches!(parse_merge_tree(0, b"fatal: nope\0"), MergePreview::Unknown { .. }));
        assert!(matches!(parse_merge_tree(128, format!("{tree}\0").as_bytes()), MergePreview::Unknown { .. }));
        // 파일 이름은 MAX_FILES까지만 싣고 total은 센다
        let many: String = (0..MAX_FILES + 5).map(|i| format!("f{i}\0")).collect();
        match parse_merge_tree(1, format!("{tree}\0{many}").as_bytes()) {
            MergePreview::Conflict { files, total } => assert_eq!((files.len(), total), (MAX_FILES, MAX_FILES + 5)),
            other => panic!("{other:?}"),
        }
    }
}
