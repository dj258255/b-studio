//! 세션 작업 복사본을 만드는 git 쪽: 원본이 커밋이 있는 저장소인지 보기(`inspect_source`), 커밋된 상태를 복제해 세션 브랜치를 만들기(`clone_source`),
//! 저장소를 만들어 첫 체크포인트를 남기기(`init_checkpoint`), 생성 파일 스냅샷 맞추기(`refresh_excluded_snapshot`)(⑤d-2, #1530).
//! 옛 TS는 `packages/agent/src/checkpoints.ts`의 `CheckpointStore.inspectSource`·`clone`·`init`이다.
//!
//! 새로 짠 것은 `inspect_source`와 `clone_source`의 순서뿐이다. `configure`·`init`·`checkpoint`·`refreshExcludedSnapshot`은 napi가 부르는 같은 코어
//! (`checkpoint_local::dispatch`)를 그대로 부르고, git 실행은 `Repo`와 같은 `exec_git`(하드닝·환경·인덱스 잠금 재시도·오류 글)이다.
//!
//! 막는 쪽/여는 쪽: 이 모듈은 원격에 닿지 않는다. 복제 원본은 로컬 폴더(`resolve_real(toplevel)`)뿐이다. `clone`은 `Repo::git`이 막는 하위 명령이라 `exec_git`으로만 부른다.
//! 인자는 모두 배열로 넘기고 셸 글로 잇지 않는다. 실행 파일(`git_bin`)은 인자로 받아 시험이 바꿔 끼운다.
//!
//! 글자: 부르는 쪽이 준 글자(경로·브랜치)는 `exec_git`에 그대로, `Repo::git`에는 `encode_reserved`한 꼴로 넘긴다(`Repo`가 인자를 되돌려 쓴다).

use jangseung_guard::checkpoint_git as cg;
use jangseung_guard::js;
use jangseung_guard::node_path;
use serde_json::{json, Value};

use crate::checkpoint_remote::{exec_git, Fail, Hook, Repo, Res};

const CLONE_TIMEOUT_MS: u64 = 300_000;

/// 커밋 작성자. 없으면 `DEFAULT_AUTHOR`(`CheckpointStore`의 기본값)
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Author {
    pub name: String,
    pub email: String,
}

impl Author {
    pub fn default_author() -> Self {
        Self { name: "b-studio".to_owned(), email: "checkpoints@b-studio.local".to_owned() }
    }
}

/// `inspect_source`가 읽은 원본 저장소(`SourceRepository`)
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SourceRepository {
    pub base: String,
    pub origin_url: Option<String>,
    pub dirty_files: usize,
    pub subdir: String,
}

#[derive(Debug)]
pub struct Cloned {
    /// 세션 시작 체크포인트(`#checkpoint(start)`)
    pub start: Value,
    pub source: SourceRepository,
    /// 모노레포 하위 폴더 프로젝트면 저장소 루트 아래의 그 폴더
    pub project_root: String,
}

fn cwd() -> String {
    std::env::current_dir().map(|dir| dir.to_string_lossy().into_owned()).unwrap_or_else(|_| ".".to_owned())
}

/// Node `fs.realpath` 실패 시 `path.resolve`(옛 `resolveReal`)
async fn resolve_real(path: &str) -> String {
    match tokio::fs::canonicalize(path).await {
        Ok(real) => real.to_string_lossy().into_owned(),
        Err(_) => node_path::resolve(&cwd(), &[path]),
    }
}

fn dec(text: &str) -> String {
    js::well_formed_from_encoded(text)
}

fn checkpoint_error<T>(message: impl Into<String>) -> Res<T> {
    Err(Fail::Checkpoint(message.into()))
}

fn repo(git_bin: &str, root: &str, git_dir: Option<&str>, author: &Author, has_excluded_files: bool, hook: Option<Hook>) -> Repo {
    Repo {
        root: root.to_owned(),
        git_bin: git_bin.to_owned(),
        git_dir: git_dir.map(str::to_owned),
        start: None,
        subdir: None,
        hook,
        author_email: Some(cg::encode_reserved(&author.email)),
        author_name: Some(cg::encode_reserved(&author.name)),
        has_excluded_files,
    }
}

/// 폴더가 커밋이 있는 Git 저장소에 있는지 본다. 저장소가 아니면 `None`. 저장소 루트가 아닌 하위 폴더는 `allow_subfolder`(모노레포 하위 폴더 프로젝트)일 때만 인정한다.
/// 브랜치가 아닌 커밋(detached HEAD)이면 오류다(옛 `inspectSource`와 같다)
pub async fn inspect_source(git_bin: &str, source: &str, allow_subfolder: bool) -> Res<Option<SourceRepository>> {
    let root = resolve_real(source).await;
    let probe = repo(git_bin, &root, None, &Author::default_author(), false, None);
    let top = match probe.git(vec!["rev-parse".into(), "--show-toplevel".into()]).await {
        Ok(out) => resolve_real(js::trim(&dec(&out))).await,
        Err(_) => return Ok(None),
    };
    let subdir = node_path::relative(&cwd(), &top, &root).split(std::path::MAIN_SEPARATOR).collect::<Vec<_>>().join("/");
    if subdir == ".." || subdir.starts_with("../") || (!subdir.is_empty() && !allow_subfolder) {
        return Ok(None);
    }
    let has_commit = probe.git(vec!["rev-parse".into(), "--verify".into(), "--quiet".into(), "HEAD^{commit}".into()]).await.is_ok();
    if !has_commit {
        return Ok(None);
    }
    // 다른 b-studio 세션의 작업 복사본이면 그 세션이 기록한 기준 브랜치(`b-studio.base`)를 쓴다. 없으면 지금 체크아웃된 브랜치다
    let session_base = probe.git(vec!["config".into(), "--get".into(), "b-studio.base".into()]).await.ok().map(|out| js::trim(&out).to_owned()).filter(|text| !text.is_empty());
    let base = match session_base {
        Some(base) => base,
        None => probe.git(vec!["symbolic-ref".into(), "--quiet".into(), "--short".into(), "HEAD".into()]).await.map(|out| js::trim(&out).to_owned()).unwrap_or_default(),
    };
    if base.is_empty() {
        return checkpoint_error("원본 저장소가 브랜치가 아닌 커밋(detached HEAD)을 가리키고 있어 세션 브랜치를 만들 수 없습니다");
    }
    let origin_url = probe.git(vec!["remote".into(), "get-url".into(), "origin".into()]).await.ok().map(|out| js::trim(&out).to_owned()).filter(|text| !text.is_empty());
    // 모노레포에서 다른 폴더의 변경은 이 프로젝트와 관계없으므로 프로젝트 폴더의 변경만 센다
    // 서브모듈 안으로는 들어가지 않는다(`--ignore-submodules=all`): 들어가면 서브모듈의 저장소 설정(필터)으로 `status`가 도는데, 아래의 확인은 상위 저장소 설정만 본다.
    // 그래서 서브모듈 안의 변경은 이 수에 들지 않는다(복제에도 서브모듈 내용은 따라오지 않는다). 옛 TS는 이 인자 없이 불렀다(#1534가 같게 고친다)
    let mut status_args: Vec<String> = vec!["status".into(), "--porcelain=v1".into(), "--untracked-files=normal".into(), "--ignore-submodules=all".into()];
    if !subdir.is_empty() {
        status_args.extend(["--".to_owned(), ".".to_owned()]);
    }
    // 사용자의 저장소 설정(`filter.*.clean`·`core.fsmonitor`·`diff.*.textconv` 등)이 호스트에서 프로그램을 실행시킬 수 있는 명령(`status`는 바뀐 파일을 필터로 다시 읽는다) 앞에서
    // 체크포인트 경로와 같은 확인(`assert_safe_local_git`)을 한다. 옛 TS는 이 확인 없이 불렀다(ADR-259: 더 막는 쪽으로 다르다)
    probe.assert_safe_local_git().await?;
    let status = probe.git(status_args).await?;
    let dirty_files = status.split('\n').filter(|line| !line.is_empty()).count();
    Ok(Some(SourceRepository { base, origin_url, dirty_files, subdir }))
}

pub struct CloneOptions<'a> {
    pub git_bin: &'a str,
    pub branch: &'a str,
    pub author: &'a Author,
    pub allow_subfolder: bool,
    /// `excludedFiles` 제공자가 있는가(있으면 `hook`이 `excludedFiles` 콜백에 답해야 한다)
    pub has_excluded_files: bool,
}

/// 원본 저장소의 커밋된 상태를 `root`에 복제하고 세션 브랜치를 만든다(옛 `CheckpointStore.clone`, `ref` 없는 길). 원본에 origin이 있으면 그 주소를 쓴다.
/// 순서: 원본 확인 → 브랜치 이름 확인 → 복제 → origin 주소 → 브랜치 만들기 → `configure` → 시작 체크포인트와 메타(start·base·branch·subdir)
pub async fn clone_source(source: &str, root: &str, options: &CloneOptions<'_>, hook: Option<Hook>) -> Res<Cloned> {
    let git_bin = options.git_bin;
    let Some(info) = inspect_source(git_bin, source, options.allow_subfolder).await? else {
        return checkpoint_error(if options.allow_subfolder {
            "커밋이 있는 Git 저장소 안의 폴더만 세션 브랜치로 시작할 수 있습니다"
        } else {
            "커밋이 있는 Git 저장소의 루트 폴더만 세션 브랜치로 시작할 수 있습니다"
        });
    };
    if exec_git(git_bin, vec!["check-ref-format".into(), "--branch".into(), options.branch.to_owned()], None, &[]).await.is_err() {
        return checkpoint_error(format!("브랜치 이름이 올바르지 않습니다: {}", options.branch));
    }
    // 모노레포 하위 폴더도 저장소 전체를 복제한다. compose 빌드가 공용 패키지처럼 프로젝트 밖 폴더를 쓸 수 있기 때문이다
    let real_source = resolve_real(source).await;
    let toplevel_out = exec_git(git_bin, vec!["-C".into(), real_source, "rev-parse".into(), "--show-toplevel".into()], None, &[]).await?;
    let toplevel = js::trim(&String::from_utf8_lossy(&toplevel_out)).to_owned();
    let root = node_path::resolve(&cwd(), &[root]);
    let parent = node_path::dirname(&root);
    if let Err(error) = tokio::fs::create_dir_all(&parent).await {
        return Err(Fail::Io(format!("{error}")));
    }
    exec_git(
        git_bin,
        vec!["clone".into(), "--quiet".into(), "--branch".into(), dec(&info.base), "--".into(), resolve_real(&toplevel).await, root.clone()],
        Some(CLONE_TIMEOUT_MS),
        &[],
    )
    .await?;

    let mut store = repo(git_bin, &root, None, options.author, options.has_excluded_files, hook);
    if let Some(origin) = &info.origin_url {
        // `Repo::git`은 `remote`를 원격에 닿는 명령으로 막는다. `set-url`은 주소를 적을 뿐이라 `exec_git`으로 직접 부른다(옛 TS와 같다)
        exec_git(git_bin, vec!["-C".into(), root.clone(), "remote".into(), "set-url".into(), "origin".into(), dec(origin)], None, &[]).await?;
    }
    store.git(vec!["checkout".into(), "-q".into(), "-b".into(), cg::encode_reserved(options.branch)]).await?;
    run_local(&mut store, "configure", json!({})).await?;
    let start = js::trim(&store.git(vec!["rev-parse".into(), "HEAD".into()]).await?).to_owned();
    store.set_meta("start", &start).await?;
    store.set_meta("base", &info.base).await?;
    store.set_meta("branch", &cg::encode_reserved(options.branch)).await?;
    // 서버를 다시 시작해도 작업 복사본만으로 프로젝트 폴더를 찾을 수 있게 저장소 설정에 남긴다
    if !info.subdir.is_empty() {
        store.set_meta("subdir", &info.subdir).await?;
    }
    let first = run_local(&mut store, "checkpoint", json!({ "ref": start })).await?;
    let project_root = node_path::join(&[&root, &info.subdir]);
    Ok(Cloned { start: first, source: info, project_root })
}

async fn run_local(store: &mut Repo, op: &str, input: Value) -> Res<Value> {
    match crate::checkpoint_local::dispatch(store, op, &input).await {
        Some(result) => result,
        None => checkpoint_error(format!("알 수 없는 체크포인트 연산입니다: {op}")),
    }
}

/// 저장소가 없으면 만들고 지금 상태를 첫 체크포인트로 남긴다(옛 `CheckpointStore.init`). `git_dir`을 주면 사용자 폴더의 `.git`과 섞이지 않게 그 자리에 따로 둔다(내 폴더 방식)
pub async fn init_checkpoint(git_bin: &str, root: &str, git_dir: Option<&str>, author: &Author, has_excluded_files: bool, message: &str, hook: Option<Hook>) -> Res<Value> {
    let root = node_path::resolve(&cwd(), &[root]);
    let git_dir = git_dir.map(|dir| node_path::resolve(&cwd(), &[dir]));
    let mut store = repo(git_bin, &root, git_dir.as_deref(), author, has_excluded_files, hook);
    // 복사본에 사용자의 저장소(`.git`)가 그대로 들어 있으면(커밋 없는 저장소를 복사한 경우) 그 설정이 `git add -A`에서 프로그램을 실행시킬 수 있다. 먼저 본다
    if git_dir.is_none() && tokio::fs::symlink_metadata(node_path::join(&[&root, ".git"])).await.is_ok() {
        store.assert_safe_local_git().await?;
    }
    run_local(&mut store, "init", json!({ "message": message })).await
}

/// 체크포인트(`sha`)의 생성 파일 스냅샷을 남긴다(`excludedFiles`가 없으면 아무것도 하지 않는다)
pub async fn refresh_excluded_snapshot(git_bin: &str, root: &str, author: &Author, sha: &str, hook: Option<Hook>) -> Res<()> {
    let root = node_path::resolve(&cwd(), &[root]);
    let mut store = repo(git_bin, &root, None, author, true, hook);
    run_local(&mut store, "refreshExcludedSnapshot", json!({ "sha": sha, "expected": Value::Null })).await.map(|_| ())
}
