//! 프로젝트 찾기(`findProject`, `apps/studio/lib/server/projects.ts`)를 Node와 같은 규칙으로 읽는다(ADR-258). 읽기만 한다: 폴더를 만들거나 파일을 쓰지 않는다.
//!
//! Node가 하는 일(`findProject(id)`)
//! 1. id가 `/^[a-z0-9][a-z0-9-]*$/`이 아니면 없다.
//! 2. `listProjects()`: 예제 폴더(`JANGSEUNG_PROJECTS_DIR`)의 **직접 하위 폴더**(`readdir`의 `isDirectory()`: 링크는 폴더가 아니다)마다 `loadProject`를 해 보고,
//!    studio.yaml·compose 파일이 없다는 오류(`파일이 없습니다…`)면 목록에 넣지 않고, 다른 오류면 `error`가 붙은 항목으로 넣는다. 그 뒤 등록부(`JANGSEUNG_PROJECT_REGISTRY`)의
//!    항목을 차례로 보되 같은 id가 이미 목록에 있으면(오류 항목도) 건너뛰고, 등록한 폴더는 오류도 `error`가 붙은 항목이다.
//! 3. 목록에서 id가 같고 `error`가 없는 첫 항목이 있어야 하고, 그러면 `projectDir(id)`(등록부에 같은 id가 있으면 그 경로, 없으면 예제 폴더 아래)를 **다시** `loadProject`한다.
//!
//! 이 모듈은 같은 순서로 같은 `loadProject`(Node가 부르는 napi의 같은 Rust 함수 `jangseung_io::spec_load::load_project`)를 부른다.
//!
//! 막는 검사다: 요청의 프로젝트 id로 프로젝트 폴더 밖을 가리킬 수 있으면 안 된다. 이 모듈의 판정은 모두 **여는 쪽(허용 목록)**이다 — 못 찾거나 확신할 수 없으면 열지 않는다.
//! - id는 위 꼴(ASCII 소문자·숫자·`-`)일 때만 받으므로 `/`·`..`·퍼센트 문자가 폴더 이름으로 들어갈 수 없다. 폴더 이름은 문자열로 이어 붙이지 않고 `read_dir`가 돌려준 이름과 **같을 때만**
//!   예제 폴더로 센다(대소문자를 구분하지 않는 볼륨에서 `Demo`가 `demo`로 열리지 않는다. Node도 `readdir` 이름을 `PROJECT_ID`로 거른다).
//! - 폴더가 링크면 예제 폴더로 세지 않는다(Node의 `Dirent.isDirectory()`와 같다).
//! - 등록부의 경로는 사용자가 등록한 값이라 요청이 바꿀 수 없다. 상대 경로(Node의 작업 폴더 기준)는 모른다(`Unknown`).
//! - 설정·환경이 Node와 같은 자리를 가리킨다고 확신할 수 없으면(상대 경로, 홈을 모름) `Unknown`: 부르는 쪽이 501로 닫는다.
use std::path::Path;

use jangseung_guard::js_json::{self, JsValue, LoneParseError};
use jangseung_io::spec_load::load_project;
use tokio::io::AsyncReadExt;

use crate::auth::{self, Env};

/// 등록부 파일을 읽는 상한. 정상 파일은 등록한 폴더 수 × 수백 바이트다. 넘으면 읽은 것을 쓰지 않고 모른다
const MAX_REGISTRY_BYTES: u64 = 4 * 1024 * 1024;

/// 찾은 프로젝트: Node의 `findProject`가 돌려주는 `LoadedProject`(마지막에 읽은 값)와 읽은 폴더
#[derive(Debug, PartialEq)]
pub struct FoundProject {
    /// 읽은 폴더(`projectDir(id)`: 예제 폴더 아래 `<id>` 또는 등록부에 적은 경로). `LoadedProject.root`와 같은 자리를 가리킨다
    pub dir: String,
    /// `load_project`가 돌려준 값(`root`·`spec`·`managed`·`composeServices`·`dependsOn`·`secrets` …). Node가 napi로 받는 값과 같다
    pub project: JsValue,
}

/// 프로젝트 찾기의 결과
#[derive(Debug, PartialEq)]
pub enum Find {
    /// Node의 `findProject`가 프로젝트를 돌려준다
    Found(Box<FoundProject>),
    /// Node가 `undefined`를 돌려준다(404)
    NotFound,
    /// Node와 같게 읽는다고 확신할 수 없다(501). 까닭은 서버 로그용이다
    Unknown(String),
}

/// `PROJECT_ID.test(id)`: `/^[a-z0-9][a-z0-9-]*$/`(JS의 `$`는 끝에서만 맞는다)
pub fn project_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    !bytes.is_empty() && (bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit()) && bytes[1..].iter().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
}

/// `projectsRoot()`: `path.resolve(JANGSEUNG_PROJECTS_DIR ?? join(cwd, '../../examples'))`. 값이 없거나 상대 경로면 Node의 작업 폴더(`apps/studio`)에 달려 있어 모른다
fn projects_root(env: &Env) -> Result<String, String> {
    match env.get("JANGSEUNG_PROJECTS_DIR") {
        Some(dir) if dir.starts_with('/') => Ok(auth::path_resolve(dir, "/")),
        Some(dir) => Err(format!("JANGSEUNG_PROJECTS_DIR가 상대 경로입니다({dir}): Node는 작업 폴더가 달라 같은 폴더를 가리킨다고 확신할 수 없습니다")),
        None => Err("JANGSEUNG_PROJECTS_DIR가 없습니다: 기본 예제 폴더는 Node의 작업 폴더 기준이라 이 엔진이 같은 폴더를 가리킨다고 확신할 수 없습니다".to_string()),
    }
}

/// `registryPath()`: `path.resolve(JANGSEUNG_PROJECT_REGISTRY?.trim() || pickDataPath(join(homedir(), '.config'), 'projects.json'))`
fn registry_path(env: &Env) -> Result<String, String> {
    let raw = match env.get("JANGSEUNG_PROJECT_REGISTRY").map(auth::js_trim).filter(|value| !value.is_empty()) {
        Some(file) => file.to_string(),
        None => {
            let home = auth::home_dir(env).ok_or("프로젝트 등록부 자리를 정할 수 없습니다: 홈 폴더를 알 수 없습니다")?;
            // `path.join('', '.config')`은 앞 `/` 없이 상대 경로가 된다. 이름 바꾸기 7단계: 새 자리가 있으면 새 자리, 없고 옛 자리가 있으면 옛 자리, 둘 다 없으면 새 자리
            jangseung_guard::data_dir::pick(&jangseung_guard::node_path::join(&[&home, ".config"]), "projects.json", false)
        }
    };
    if !raw.starts_with('/') {
        return Err(format!("프로젝트 등록부 경로가 상대 경로입니다({raw}): Node는 작업 폴더가 달라 같은 파일을 가리킨다고 확신할 수 없습니다"));
    }
    Ok(auth::path_resolve(&raw, "/"))
}

/// 등록부의 항목 하나(`id`와 `path`가 글자이고 id가 `PROJECT_ID`인 것만 남는다)
#[derive(Debug, Clone, PartialEq, Eq)]
struct Registered {
    id: String,
    path: String,
}

/// `readRegistry(file)`. Node는 읽기 실패·빈 파일·깨진 JSON·모양이 다른 JSON을 모두 빈 목록으로 본다. 이 읽기가 JS와 갈릴 수 있는 JSON(깊이 상한)과 너무 큰 파일은 `Err`(모른다)
async fn read_registry(file: &str) -> Result<Vec<Registered>, String> {
    let Some(bytes) = read_capped(Path::new(file)).await? else { return Ok(Vec::new()) };
    // `readFile(file, 'utf8')`: 잘못된 UTF-8은 U+FFFD가 되고 BOM은 그대로 남는다(JSON.parse가 거절한다)
    let text = String::from_utf8_lossy(&bytes).into_owned();
    if text.is_empty() {
        return Ok(Vec::new());
    }
    let parsed = tokio::task::spawn_blocking(move || match js_json::parse(&text) {
        Ok(value) => Ok(Some(value)),
        Err(_) => match js_json::parse_lone_encoded(&text) {
            // JS도 읽지 못하는 글: 손으로 고치다 깨진 파일이라 빈 목록이다
            Err(LoneParseError::Invalid) => Ok(None),
            // 이 읽기의 깊이 상한을 넘었거나, 이 읽기는 못 읽지만 JS는 읽는 글
            Err(LoneParseError::TooDeep) | Ok(_) => Err("프로젝트 등록부를 Node와 같게 읽는다고 확신할 수 없습니다".to_string()),
        },
    })
    .await
    .map_err(|_| "프로젝트 등록부를 읽는 중 오류가 났습니다".to_string())??;
    let Some(value) = parsed else { return Ok(Vec::new()) };
    // `data.projects ?? []`를 `.filter`한다: 객체가 아니거나 `projects`가 배열이 아니면 TypeError를 catch가 받아 빈 목록이다
    let Some(JsValue::Arr(items)) = value.prop("projects") else { return Ok(Vec::new()) };
    Ok(items
        .iter()
        .filter_map(|entry| match (entry.prop("id"), entry.prop("path")) {
            (Some(JsValue::Str(id)), Some(JsValue::Str(path))) if project_id(id) => Some(Registered { id: id.clone(), path: path.clone() }),
            _ => None,
        })
        .collect())
}

/// 파일을 상한까지만 읽는다(세션 만들기가 읽는 작은 설정 파일들이 함께 쓴다). 읽지 못하면(없음·폴더·권한) Node의 `readFile(...).catch(() => undefined)`처럼 `None`. 상한을 넘으면 `Err`
pub(super) async fn read_capped(file: &Path) -> Result<Option<Vec<u8>>, String> {
    let Ok(handle) = tokio::fs::File::open(file).await else { return Ok(None) };
    let mut bytes = Vec::new();
    let Ok(_) = handle.take(MAX_REGISTRY_BYTES + 1).read_to_end(&mut bytes).await else { return Ok(None) };
    if bytes.len() as u64 > MAX_REGISTRY_BYTES {
        return Err("읽을 파일이 너무 커서 읽지 않았습니다(상한 4MiB)".to_string());
    }
    Ok(Some(bytes))
}

/// 예제 폴더의 직접 하위 폴더 중 이름이 `id`와 정확히 같은 것이 있는가(`readdir`의 `isDirectory()`). 읽기 오류는 Node처럼 빈 목록이다
async fn has_example_dir(root: &str, id: &str) -> bool {
    let Ok(mut entries) = tokio::fs::read_dir(root).await else { return false };
    let mut found = false;
    loop {
        match entries.next_entry().await {
            Ok(Some(entry)) => {
                if entry.file_name() == id {
                    match entry.file_type().await {
                        Ok(kind) => found = kind.is_dir(),
                        Err(_) => return false,
                    }
                }
            }
            Ok(None) => return found,
            // 목록을 읽다가 실패하면 Node의 `readdir`도 통째로 실패해 빈 목록이다
            Err(_) => return false,
        }
    }
}

/// `loadProject`가 "파일이 없습니다…"로 실패했는가(예제 폴더가 프로젝트가 아닌 경우: 목록에 넣지 않는다)
fn is_missing_file(message: &str) -> bool {
    message.starts_with("파일이 없습니다")
}

/// `findProject(id)`. 판정 순서는 모듈 머리말과 같다
pub async fn find(env: &Env, id: &str) -> Find {
    if !project_id(id) {
        return Find::NotFound;
    }
    let root = match projects_root(env) {
        Ok(root) => root,
        Err(reason) => return Find::Unknown(reason),
    };
    let registry = match registry_path(env) {
        Ok(file) => match read_registry(&file).await {
            Ok(entries) => entries,
            Err(reason) => return Find::Unknown(reason),
        },
        Err(reason) => return Find::Unknown(reason),
    };
    let first_registered = registry.iter().find(|entry| entry.id == id);
    let example_dir = auth::path_resolve(&format!("{root}/{id}"), "/");

    // 1) 예제 폴더 항목
    let mut example_listed = false;
    if has_example_dir(&root, id).await {
        match load_project(&example_dir).await {
            Ok(_) => example_listed = true,
            // 프로젝트가 아닌 폴더: 목록에 없다. 등록부의 같은 id가 이어서 후보가 된다
            Err(failure) if is_missing_file(&failure.message) => {}
            // 오류 항목: 같은 id의 등록부 항목은 건너뛰어지고 `error`가 붙은 항목은 찾아지지 않는다
            Err(_) => return Find::NotFound,
        }
    }

    // 2) 등록부 항목(예제 폴더가 목록에 없을 때만 목록에 들어간다)
    let dir = if example_listed {
        // 목록에는 예제 폴더가 들어갔지만 `projectDir`은 등록부의 같은 id를 먼저 본다: 다른 폴더를 다시 읽는다. 어느 폴더인지 Node와 같게 따라가지 않는다
        if first_registered.is_some() {
            return Find::Unknown("같은 id가 예제 폴더와 등록부에 모두 있어 어느 폴더를 읽는지 확신할 수 없습니다".to_string());
        }
        example_dir
    } else {
        let Some(entry) = first_registered else { return Find::NotFound };
        if !entry.path.starts_with('/') {
            return Find::Unknown(format!("등록한 폴더가 상대 경로입니다({}): Node는 작업 폴더가 달라 같은 폴더를 가리킨다고 확신할 수 없습니다", entry.path));
        }
        // 짝 없는 서로게이트로 적은 경로는 이 읽기가 U+FFFD로 바꿔 읽는다: 같은 폴더인지 모른다
        if entry.path.contains('\u{FFFD}') {
            return Find::Unknown("등록한 폴더 경로에 읽을 수 없는 글자가 있습니다".to_string());
        }
        // 등록한 폴더는 오류가 있어도 목록에 `error`가 붙은 항목으로 들어가 찾아지지 않는다
        if load_project(&entry.path).await.is_err() {
            return Find::NotFound;
        }
        entry.path.clone()
    };

    // 3) 찾은 뒤 한 번 더 읽는다. 첫 번째와 다르게 실패하면 Node는 오류를 던진다(상태 코드는 오류 종류에 달렸다): 모른다
    match load_project(&dir).await {
        Ok(project) => Find::Found(Box::new(FoundProject { dir, project })),
        Err(failure) => Find::Unknown(format!("프로젝트를 한 번 읽은 뒤 다시 읽는 데 실패했습니다: {}", failure.message)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 프로젝트_id_꼴() {
        for ok in ["a", "0", "demo", "my-app-2", "a-", "9-9"] {
            assert!(project_id(ok), "{ok}");
        }
        for bad in ["", "-a", "A", "demo ", " demo", "de_mo", "de.mo", "../x", "a/b", "a\n", "가", "demo\u{0}", "%2e", "a b", ".", ".."] {
            assert!(!project_id(bad), "{bad:?}");
        }
    }

    fn env(pairs: &[(&str, &str)]) -> Env {
        Env::from_pairs(pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())))
    }

    #[test]
    fn 예제_폴더와_등록부_자리는_node와_같은_규칙으로_정한다() {
        assert_eq!(projects_root(&env(&[("JANGSEUNG_PROJECTS_DIR", "/a//b/./c/../d/")])).unwrap(), "/a/b/d");
        assert!(projects_root(&env(&[("JANGSEUNG_PROJECTS_DIR", "rel")])).is_err());
        assert!(projects_root(&env(&[("JANGSEUNG_PROJECTS_DIR", "")])).is_err());
        assert!(projects_root(&env(&[])).is_err());
        assert_eq!(registry_path(&env(&[("HOME", "/home/u")])).unwrap(), "/home/u/.config/jangseung/projects.json");
        assert_eq!(registry_path(&env(&[("HOME", "/h"), ("JANGSEUNG_PROJECT_REGISTRY", "  /r/p.json  ")])).unwrap(), "/r/p.json");
        // 공백뿐인 값은 없는 값이다(`?.trim() ||`)
        assert_eq!(registry_path(&env(&[("HOME", "/h"), ("JANGSEUNG_PROJECT_REGISTRY", "   ")])).unwrap(), "/h/.config/jangseung/projects.json");
        assert!(registry_path(&env(&[("HOME", "/h"), ("JANGSEUNG_PROJECT_REGISTRY", "rel.json")])).is_err());
        assert!(registry_path(&env(&[("HOME", "")])).is_err());
    }
}
