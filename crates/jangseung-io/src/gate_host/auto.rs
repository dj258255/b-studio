//! 게이트 호스트의 자동 화면 확인 콜백(H6c-3b, ADR-318): `declaredAutoReady`·`autoChangedFiles`·`autoLatest`·`autoShadows`·`autoImportGraph`와 `declaredBegin`이 싣는 자동 화면 입력.
//! 옛 TS는 `packages/agent/src/gate-auto.ts`(`autoInput`·`autoHandlers`)와 `gate-check.ts`의 `declaredAutoReady`, `import-graph.ts`의 `collectImportGraph`, `next-static-shadow.ts`의 `findStaticShadows`다.
//!
//! 통과를 정하는 코드(`gate_auto`·`gate_declared`)는 고치지 않는다. 여기는 그 코드가 부르는 콜백에 답한다. 폴더·파일 읽기는 효과 trait(`GateEffects::auto_*`)가 하고,
//! **상한·숨긴 이름·링크를 따라가지 않기·"끝까지 훑지 못함" 표시는 효과가 아니라 호스트(여기)가 한다.**
//!
//! 호출부별 막는 쪽/여는 쪽(끝까지 확인하지 못한 것은 통과가 아니라 오류나 모름이다):
//! - 모든 자동 콜백: **이번 `declaredBegin`이 자동 화면 선언을 읽었을 때만** 답한다(아니면 fatal, 효과는 부르지 않는다). 그때의 작업 복사본 버전을 기억하고, 바뀐 파일 목록을 읽는 콜백(`autoChangedFiles`·`autoLatest`)과
//!   `markVersion`은 버전이 그대로일 때만 답한다(아니면 fatal). 고르는 목록과 검증 완료로 표시하는 대상이 다른 스냅샷이 되지 않게 한다.
//! - `declaredBegin`의 자동 입력: **여는 쪽**(틀리면 자동 확인이 조용히 빠진다). `autoPageChecks`가 객체가 아니거나 `service`가 글이 아니거나 모르는 모양이면 fatal이다.
//! - `autoChangedFiles`: **여는 쪽**(바뀐 목록이 비면 "바뀐 화면 없음"으로 통과한다). 게이트가 보는 표(`Workspace.changed_files`) 그대로이고, 읽는 사이에 버전이 달라졌으면 fatal이다.
//! - `autoLatest`: **여는 쪽**(받아들인 sample 값이 열 화면을 정한다). 값을 받아들일지는 `gate_auto`가 정한다. 여기는 다시 읽기만 한다: 설정 파일이 일반 파일인지 먼저 효과로 보고(링크이면 그 너머의 내용을 읽지 않는다),
//!   읽은 오류의 글은 가린 뒤 답한다. 받아들인 `sampleIdFrom`의 서비스가 관리형이 아니면 주소를 묻는 서비스로 올리지 않는다.
//! - `autoShadows`: **막는 쪽**(겹침이나 확인하지 못함이면 값을 받지 않는다). 판정은 `static_shadow::step`이 하고 폴더 읽기는 효과다. 읽지 못한 폴더·종류를 모르는 경로·링크가 낀 길은 "겹침 없음"이 아니라 "모름"이다.
//!   서비스 경로는 선언한 서비스의 경로와 글자까지 같아야 한다(아니면 fatal).
//! - `autoImportGraph`: 열 화면을 **늘리는** 쪽이다. 그래도 **조용히 건너뛰지 않는다**: 링크·특수 파일, 읽지 못한 폴더·파일, 상한을 넘은 것은 모두 `incomplete`의 이유로 남아 건너뜀 check가 된다
//!   (옛 코드는 링크를 말없이 건너뛰었다). 숨긴 이름(`.env` 계열·생성물 폴더)은 목록에서 빼고 읽지도 않는다. 읽는 크기는 읽기 전에 보고, 효과가 상한보다 많이 돌려줘도 쓰지 않는다. 서비스 경로는 선언한 서비스의 경로와 같아야 한다.
//!   취소는 통과가 아니라 취소로 닫는다.
//! - `declaredAutoReady`: 자동 화면의 선언을 기억한다. 모르는 모양·너무 많은 화면은 fatal이다.

use std::collections::{HashMap, HashSet, VecDeque};
use std::time::{Duration, Instant};

use jangseung_guard::import_graph::{self, AliasConfig};
use jangseung_guard::js::cmp_utf16;
use jangseung_guard::js_json::{self, JsValue};
use jangseung_guard::spec_load::SPEC_FILE;
use jangseung_guard::static_shadow::{self, Known, Need, Step};
use jangseung_guard::workspace_guard::is_denied;

use super::auto_types::{AutoDirEntry, AutoFileRead, AutoNode};
use super::page::page_services;
use super::reads::{managed_of, AUTO_PAGE_MAX};
use super::verify::{root_of, spec_failure_text, strings};
use super::{hook_error, lock, ok, Core, GateRunError, HookRun};

type Res<T> = Result<T, GateRunError>;

/// TS 사본: `@jangseung/spec`의 `AUTO_PAGE_DEFAULT`, `next-routes.ts`의 `DEFAULT_DYNAMIC_ROUTE_FALLBACK`, `import-graph.ts`의 `DEFAULT_TRACE_DEPTH`. `declaredBegin`의 응답이 TS와 같은지 차등 시험이 견준다
const AUTO_PAGE_DEFAULT: f64 = 5.0;
const DEFAULT_DYNAMIC_ROUTE_FALLBACK: &str = "1";
const DEFAULT_TRACE_DEPTH: f64 = 5.0;
/// 파일 하나를 읽는 크기 상한. TS `workspace.ts`의 `MAX_READ_BYTES`
const MAX_READ_BYTES: usize = 256 * 1024;
/// 폴더 하나의 목록에서 보는 항목 수 상한. TS `workspace.ts`의 `MAX_LIST_ENTRIES`(옛 코드는 넘으면 말없이 잘랐다: 여기는 잘랐다고 남긴다)
const MAX_LIST_ENTRIES: usize = 500;
/// 효과에 넘기는 폴더 하나의 원본 항목 수 상한(숨긴 이름·링크까지 센다). 넘으면 효과가 `Err`로 돌려주고 그 폴더는 훑지 못한 것이다
const RAW_LIST_LIMIT: usize = 20_000;
/// TS `DEFAULT_IMPORT_GRAPH_LIMITS`
const MAX_FILES: usize = 800;
const MAX_DIRS: usize = 400;
const MAX_MS: u64 = 10_000;
const LISTED_FILES_PER_READ_LIMIT: usize = 4;
const NAMED_FAILURES: usize = 3;
const BATCH: usize = 16;
/// 읽지 않는 디렉터리(TS `SKIPPED_DIRS`)
const SKIPPED_DIRS: [&str; 15] = ["node_modules", ".next", ".git", ".turbo", ".vercel", "dist", "build", "out", "coverage", "storybook-static", "__tests__", "e2e", "cypress", "playwright-report", "test-results"];
/// 자동 화면 하나의 선언 수 상한
const MAX_AUTO_PAGES: usize = 1024;
/// 고정 경로 확인이 읽는 폴더 하나의 원본 항목 수 상한(넘으면 읽지 못한 폴더다)
const SHADOW_LIST_LIMIT: usize = 100_000;
/// 고정 경로 확인이 되묻는 횟수 상한(판정이 나아가지 않으면 모름이다)
const MAX_SHADOW_STEPS: usize = 20_000;
/// 주소를 물어도 되는 서비스 수 상한
const MAX_SERVICES: usize = 256;

/// 이번 `check()`의 자동 화면 확인 상태(`declaredBegin`이 자동 선언을 읽었을 때 만든다)
pub(super) struct AutoRun {
    /// `declaredBegin`을 읽은 때의 작업 복사본 버전
    version: u64,
    /// 관리형 서비스 이름
    managed: Vec<String>,
    /// 주소를 물어도 되는 서비스: 설정의 서비스·시작 때 `sampleIdFrom`의 서비스·실행 중에 받아들인 `sampleIdFrom`의 서비스(관리형만)
    services: Vec<String>,
    /// `declaredAutoReady`로 받은 자동 화면의 확인 선언
    pages: Vec<JsValue>,
}

impl AutoRun {
    pub(super) fn version(&self) -> u64 {
        self.version
    }

    pub(super) fn services(&self) -> Vec<String> {
        let mut all = self.services.clone();
        all.extend(page_services(&self.pages).unwrap_or_default());
        all
    }

    pub(super) fn pages(&self) -> Vec<JsValue> {
        self.pages.clone()
    }

    fn allow_service(&mut self, service: &str) -> Res<()> {
        if self.services.iter().any(|known| known == service) {
            return Ok(());
        }
        if self.services.len() >= MAX_SERVICES {
            return Err(hook_error("주소를 물어도 되는 서비스가 너무 많습니다"));
        }
        self.services.push(service.to_owned());
        Ok(())
    }
}

fn text_of(value: Option<&JsValue>, what: &str) -> Res<String> {
    value.and_then(JsValue::as_str).map(str::to_owned).ok_or_else(|| hook_error(format!("{what}가 글이 아닙니다")))
}

/// `Object.entries`(정수 키가 앞): `[[키, 값], …]`. 객체가 아니면 모르는 모양이다
fn entry_pairs(object: &JsValue, what: &str) -> Res<JsValue> {
    let JsValue::Obj(object) = object else { return Err(hook_error(format!("{what}의 모양을 알 수 없습니다"))) };
    Ok(JsValue::Arr(object.entries_js_order().into_iter().map(|(key, value)| JsValue::Arr(vec![JsValue::str(key), value.clone()])).collect()))
}

/// `declaredBegin`의 `auto`(TS `autoInput`). `auto`는 읽은 `workflow.autoPageChecks` 객체, `project`는 부를 때의 프로젝트 값이다.
/// 읽은 상태(`AutoRun`)도 함께 돌려준다
pub(super) fn auto_input(auto: &JsValue, project: &JsValue, version: u64) -> Res<(JsValue, AutoRun)> {
    let service = text_of(auto.prop("service"), "workflow.autoPageChecks의 service")?;
    let sample_params = match auto.prop("sampleParams") {
        None | Some(JsValue::Null) => JsValue::Null,
        Some(params) => entry_pairs(params, "workflow.autoPageChecks의 sampleParams")?,
    };
    let sample_id_from = match auto.prop("sampleIdFrom") {
        None | Some(JsValue::Null) => JsValue::Null,
        Some(from @ JsValue::Obj(_)) => from.clone(),
        Some(_) => return Err(hook_error("workflow.autoPageChecks의 sampleIdFrom의 모양을 알 수 없습니다")),
    };
    let config = js_json::object(vec![
        ("service", Some(JsValue::str(&service))),
        ("mode", auto.prop("mode").cloned()),
        ("expectStatus", auto.prop("expectStatus").cloned()),
        ("maxPages", auto.prop("maxPages").cloned()),
        ("viewport", auto.prop("viewport").cloned()),
        ("sampleParams", Some(sample_params)),
        ("sampleIdFrom", Some(sample_id_from.clone())),
        ("dynamicRouteProbe", auto.prop("dynamicRouteProbe").cloned()),
        ("followImports", auto.prop("followImports").cloned()),
    ]);
    let managed = managed_of(project)?;
    let names: Vec<String> = managed.iter().map(|entry| entry.name.clone()).collect();
    let managed_input = JsValue::Arr(managed.iter().map(|entry| js_json::object(vec![("name", Some(JsValue::str(&entry.name))), ("path", Some(JsValue::str(&entry.path)))])).collect());
    let input = js_json::object(vec![
        ("config", Some(config)),
        ("managed", Some(managed_input)),
        ("specFile", Some(JsValue::str(SPEC_FILE))),
        ("maxPagesDefault", Some(JsValue::Num(AUTO_PAGE_DEFAULT))),
        ("maxPagesCap", Some(JsValue::Num(AUTO_PAGE_MAX))),
        ("defaultFallback", Some(JsValue::str(DEFAULT_DYNAMIC_ROUTE_FALLBACK))),
        ("traceDepth", Some(JsValue::Num(DEFAULT_TRACE_DEPTH))),
    ]);
    let mut run = AutoRun { version, managed: names, services: Vec::new(), pages: Vec::new() };
    run.allow_service(&service)?;
    // 시작 때의 `sampleIdFrom` 서비스는 관리형일 때만 주소를 묻는다(`with_latest`가 실행 중 값에 거는 조건과 같다)
    if let Some(from_service) = sample_id_from.prop("service").and_then(JsValue::as_str) {
        if run.managed.iter().any(|name| name == from_service) {
            run.allow_service(from_service)?;
        }
    }
    Ok((input, run))
}

fn is_hidden_path(path: &str) -> bool {
    path != "." && path.split('/').any(is_denied)
}

fn name_some(names: &[String]) -> String {
    let shown = names.iter().take(NAMED_FAILURES).cloned().collect::<Vec<_>>().join(", ");
    if names.len() > NAMED_FAILURES {
        format!("{shown} 외 {}개", names.len() - NAMED_FAILURES)
    } else {
        shown
    }
}

fn join_path(dir: &str, name: &str) -> String {
    if dir == "." {
        name.to_owned()
    } else {
        format!("{dir}/{name}")
    }
}

/// 폴더 하나를 훑은 결과(숨긴 이름은 뺐고 링크·특수 파일은 따로 센다)
struct Listing {
    /// `(이름, 폴더인가)`. 이름순이고 `MAX_LIST_ENTRIES`개까지다
    entries: Vec<(String, bool)>,
    /// 링크·특수 파일의 이름(`SKIPPED_DIRS`에 드는 이름은 어차피 읽지 않으므로 빼고)
    skipped: Vec<String>,
    truncated: bool,
}

impl Core {
    fn aborted<T>(kind: super::AbortKind) -> Res<T> {
        Err(GateRunError::Aborted(kind))
    }

    /// 자동 콜백이 부를 수 있는 상태가 있을 때만 그 버전을 돌려준다
    fn auto_version(run: &HookRun) -> Res<u64> {
        lock(&run.auto).as_ref().map(AutoRun::version).ok_or_else(|| hook_error("자동 화면 확인을 선언하지 않았거나 declaredBegin 앞에 부른 콜백입니다"))
    }

    /// 바뀐 파일 목록. 읽는 앞뒤로 작업 복사본의 버전이 선언을 읽은 때와 같아야 한다(아니면 판정하는 대상과 다른 스냅샷이다)
    fn pinned_changed_files(&self, pinned: u64) -> Res<Vec<String>> {
        let workspace = self.gate.workspace();
        let before = workspace.version();
        let files = workspace.changed_files();
        let after = workspace.version();
        if before != pinned || after != pinned {
            return Err(hook_error("자동 화면을 고르는 동안 작업 복사본이 바뀌어 바뀐 파일 목록을 믿을 수 없습니다"));
        }
        Ok(files)
    }

    pub(super) async fn auto_op(&self, run: &HookRun, op: &str, request: &JsValue) -> Res<JsValue> {
        let pinned = Self::auto_version(run)?;
        match op {
            "declaredAutoReady" => {
                let Some(JsValue::Arr(pages)) = request.prop("pages") else { return Err(hook_error("declaredAutoReady의 pages가 목록이 아닙니다")) };
                if pages.len() > MAX_AUTO_PAGES {
                    return Err(hook_error("자동 화면이 너무 많습니다"));
                }
                for page in pages {
                    let JsValue::Obj(_) = page else { return Err(hook_error("declaredAutoReady의 화면이 객체가 아닙니다")) };
                    text_of(page.prop("service"), "자동 화면의 service")?;
                    text_of(page.prop("path"), "자동 화면의 path")?;
                }
                // 주소를 물어도 되는 서비스를 읽는다(모양이 틀리면 여기서 오류다)
                page_services(pages)?;
                if let Some(auto) = lock(&run.auto).as_mut() {
                    auto.pages = pages.clone();
                }
                // 이름별 부산물을 비운다(TS와 같다)
                lock(&run.pages).clear();
                Ok(ok(vec![]))
            }
            "autoChangedFiles" => Ok(ok(vec![("files", strings(&self.pinned_changed_files(pinned)?))])),
            "autoLatest" => self.auto_latest(run, pinned).await,
            "autoShadows" => self.auto_shadows(request).await,
            "autoImportGraph" => self.auto_import_graph(request).await,
            other => Err(hook_error(format!("이 엔진이 아직 구현하지 않은 게이트 콜백입니다: {other}"))),
        }
    }

    // ── autoLatest ───────────────────────────────────────────────────────

    async fn auto_latest(&self, run: &HookRun, pinned: u64) -> Res<JsValue> {
        let files = self.pinned_changed_files(pinned)?;
        if !files.iter().any(|file| file == SPEC_FILE) {
            return Ok(ok(vec![("state", JsValue::str("unchanged"))]));
        }
        // 설정 파일이 일반 파일인지 먼저 본다: 다른 곳으로 가는 링크로 바뀌어 있으면 그 너머의 내용이 오류 글을 타고 모델에게 돌아갈 수 있다
        let read = match self.guarded(|| self.effects.auto_read_file(SPEC_FILE.to_owned(), MAX_READ_BYTES)).await {
            Err(kind) => return Self::aborted(kind),
            Ok(read) => read,
        };
        let irregular = |reason: String| ok(vec![("state", JsValue::str("irregular")), ("reason", JsValue::Str(reason))]);
        match read {
            Err(failure) => {
                self.sandbox_failure(failure)?;
                return Ok(irregular("읽을 수 없습니다".to_owned()));
            }
            Ok(AutoFileRead::Missing) => return Ok(irregular("파일 없음".to_owned())),
            Ok(AutoFileRead::Irregular(reason)) => return Ok(irregular(self.redacted(&reason))),
            Ok(AutoFileRead::Bytes(bytes)) if bytes.len() > MAX_READ_BYTES => return Ok(irregular("읽을 수 없습니다".to_owned())),
            Ok(AutoFileRead::Bytes(_)) => {}
        }
        let (root, managed) = self.gate.with_state(|state| (root_of(&state.project), managed_of(&state.project)));
        let (root, managed) = (root?, managed?);
        let loaded = match self.guarded(|| crate::spec_load::load_project(&root)).await {
            Err(kind) => return Self::aborted(kind),
            Ok(loaded) => loaded,
        };
        let project = match loaded {
            Ok(project) => project,
            Err(failure) => {
                // 형식 오류의 항목은 방금 확인한 일반 파일 studio.yaml에서 온 것이라 그대로 알려 주되, 가린 뒤에 보낸다
                // TS `SpecError.message`는 항목을 줄마다 이어 붙인 글이라 `[message, ...issues].join(' / ')`에도 항목이 두 번 든다(옛 글과 같게 한다)
                let joined = std::iter::once(spec_failure_text(failure.clone())).chain(failure.issues.iter().cloned()).collect::<Vec<_>>().join(" / ");
                return Ok(ok(vec![("state", JsValue::str("failed")), ("detail", JsValue::Str(format!(": {}", self.redacted(&joined))))]));
            }
        };
        let latest = match project.prop("spec").and_then(|spec| spec.prop("workflow")).and_then(|workflow| workflow.prop("autoPageChecks")) {
            None | Some(JsValue::Null) => return Ok(ok(vec![("state", JsValue::str("loaded")), ("latest", JsValue::Null)])),
            Some(latest @ JsValue::Obj(_)) => latest.clone(),
            Some(_) => return Err(hook_error("다시 읽은 workflow.autoPageChecks의 모양을 알 수 없습니다")),
        };
        let sample_params = match latest.prop("sampleParams") {
            None | Some(JsValue::Null) => JsValue::Arr(Vec::new()),
            Some(params) => entry_pairs(params, "다시 읽은 workflow.autoPageChecks의 sampleParams")?,
        };
        let sample_id_from = match latest.prop("sampleIdFrom") {
            None | Some(JsValue::Null) => JsValue::Null,
            Some(from @ JsValue::Obj(_)) => from.clone(),
            Some(_) => return Err(hook_error("다시 읽은 workflow.autoPageChecks의 sampleIdFrom의 모양을 알 수 없습니다")),
        };
        // 받아들인 `sampleIdFrom`이 관리형 서비스일 때만 그 서비스의 주소를 물을 수 있다(`gate_auto`가 같은 조건으로 받아들인다)
        if let Some(service) = sample_id_from.prop("service").and_then(JsValue::as_str) {
            if managed.iter().any(|entry| entry.name == service) {
                if let Some(auto) = lock(&run.auto).as_mut() {
                    auto.allow_service(service)?;
                }
            }
        }
        let latest = js_json::object(vec![("sampleParams", Some(sample_params)), ("sampleIdFrom", Some(sample_id_from))]);
        Ok(ok(vec![("state", JsValue::str("loaded")), ("latest", latest)]))
    }

    // ── autoShadows ──────────────────────────────────────────────────────

    /// 선언한 서비스의 경로와 글자까지 같을 때만 쓴다(아니면 fatal: 임의의 폴더를 훑게 하지 않는다)
    fn declared_service_path(&self, request: &JsValue) -> Res<String> {
        let service_path = text_of(request.prop("servicePath"), "servicePath")?;
        let managed = self.gate.with_state(|state| managed_of(&state.project))?;
        if !managed.iter().any(|entry| entry.path == service_path) {
            return Err(hook_error("선언하지 않은 서비스 경로를 훑으라는 요청입니다"));
        }
        Ok(service_path)
    }

    async fn auto_shadows(&self, request: &JsValue) -> Res<JsValue> {
        let service_path = self.declared_service_path(request)?;
        let page_file = text_of(request.prop("pageFile"), "autoShadows의 pageFile")?;
        let mut values: HashMap<String, String> = HashMap::new();
        let Some(JsValue::Arr(pairs)) = request.prop("values") else { return Err(hook_error("autoShadows의 values가 목록이 아닙니다")) };
        for pair in pairs {
            let JsValue::Arr(pair) = pair else { return Err(hook_error("autoShadows의 values 항목이 쌍이 아닙니다")) };
            let (Some(JsValue::Str(name)), Some(JsValue::Str(value)), 2) = (pair.first(), pair.get(1), pair.len()) else { return Err(hook_error("autoShadows의 values 항목이 글 쌍이 아닙니다")) };
            values.insert(name.clone(), value.clone());
        }
        let Some(JsValue::Arr(check)) = request.prop("check") else { return Err(hook_error("autoShadows의 check가 목록이 아닙니다")) };
        let check = check.iter().map(|name| name.as_str().map(str::to_owned).ok_or_else(|| hook_error("autoShadows의 check에 글이 아닌 항목이 있습니다"))).collect::<Res<Vec<_>>>()?;
        let input = static_shadow::Input { service_path, page_file, values, check, max_folders: Some(static_shadow::DEFAULT_MAX_FOLDERS) };
        let mut known = Known::default();
        for _ in 0..MAX_SHADOW_STEPS {
            match static_shadow::step(&input, &known) {
                Step::Unknown(message) => return Ok(ok(vec![("unknown", JsValue::Str(message))])),
                Step::Shadows(shadows) => {
                    let items = shadows.into_iter().map(|shadow| js_json::object(vec![("name", Some(JsValue::Str(shadow.name))), ("where", Some(JsValue::Str(shadow.place)))])).collect();
                    return Ok(ok(vec![("shadows", JsValue::Arr(items))]));
                }
                Step::Need(Need::Lstat(path)) => {
                    // 이미 읽은 것을 또 달라고 하면 판정이 나아가지 않는다: 끝없이 되풀이하지 않고 모른다고 답한다
                    if known.lstat.contains_key(&path) {
                        return Ok(ok(vec![("unknown", JsValue::Str(format!("{path}을(를) 읽었지만 판정이 나아가지 않습니다")))]));
                    }
                    let kind = match self.guarded(|| self.effects.auto_lstat(path.clone())).await {
                        Err(kind) => return Self::aborted(kind),
                        Ok(Ok(AutoNode::Missing)) => "missing",
                        Ok(Ok(AutoNode::Link)) => "link",
                        Ok(Ok(AutoNode::Dir)) => "dir",
                        Ok(Ok(AutoNode::File | AutoNode::Other)) => "other",
                        // 읽지 못한 경로는 그 길을 걸을 때만 "모름"이 된다(`Known`의 오류)
                        Ok(Err(failure)) => {
                            self.sandbox_failure(failure)?;
                            "error"
                        }
                    };
                    known.lstat.insert(path, kind.to_owned());
                }
                Step::Need(Need::Readdir(path)) => {
                    if known.readdir.contains_key(&path) {
                        return Ok(ok(vec![("unknown", JsValue::Str(format!("{path}을(를) 읽었지만 판정이 나아가지 않습니다")))]));
                    }
                    let listed = match self.guarded(|| self.effects.auto_read_dir(path.clone(), SHADOW_LIST_LIMIT)).await {
                        Err(kind) => return Self::aborted(kind),
                        Ok(Ok(entries)) if entries.len() <= SHADOW_LIST_LIMIT => Some(entries.into_iter().map(|AutoDirEntry { name, kind }| (name, match kind { AutoNode::Dir => "d", AutoNode::File => "f", _ => "l" }.to_owned())).collect()),
                        Ok(Ok(_)) => None,
                        Ok(Err(failure)) => {
                            self.sandbox_failure(failure)?;
                            None
                        }
                    };
                    known.readdir.insert(path, listed);
                }
            }
        }
        Ok(ok(vec![("unknown", JsValue::str("고정 경로 확인이 끝나지 않았습니다"))]))
    }

    // ── autoImportGraph ──────────────────────────────────────────────────

    /// 폴더 하나의 직계 항목. 숨긴 이름의 폴더는 효과를 부르지 않고 `None`(훑지 못함)이다. 취소는 `Err`다
    async fn list_dir(&self, dir: &str) -> Res<Option<Listing>> {
        if is_hidden_path(dir) {
            return Ok(None);
        }
        let mut raw = match self.guarded(|| self.effects.auto_read_dir(dir.to_owned(), RAW_LIST_LIMIT)).await {
            Err(kind) => return Self::aborted(kind),
            Ok(Err(failure)) => {
                self.sandbox_failure(failure)?;
                return Ok(None);
            }
            // 효과가 상한을 어기고 더 많이 돌려줘도 쓰지 않는다
            Ok(Ok(entries)) if entries.len() > RAW_LIST_LIMIT => return Ok(None),
            Ok(Ok(entries)) => entries,
        };
        raw.sort_by(|a, b| cmp_utf16(&a.name, &b.name));
        let mut entries: Vec<(String, bool)> = Vec::new();
        let mut skipped: Vec<String> = Vec::new();
        for AutoDirEntry { name, kind } in raw {
            if name.contains('/') || name.is_empty() || name == "." || name == ".." || is_denied(&name) {
                continue;
            }
            match kind {
                AutoNode::Dir => entries.push((name, true)),
                AutoNode::File => entries.push((name, false)),
                // 링크는 따라가지 않는다. 말없이 건너뛰지 않고 이름을 남긴다(어차피 읽지 않는 이름은 빼고)
                AutoNode::Link | AutoNode::Other => {
                    if !SKIPPED_DIRS.contains(&name.as_str()) {
                        skipped.push(name);
                    }
                }
                AutoNode::Missing => {}
            }
        }
        let truncated = entries.len() > MAX_LIST_ENTRIES;
        entries.truncate(MAX_LIST_ENTRIES);
        Ok(Some(Listing { entries, skipped, truncated }))
    }

    /// 파일 하나의 내용. 숨긴 이름이 낀 경로는 효과를 부르지 않고 `None`이다. 읽지 못했거나 상한을 넘으면 `None`이다. 취소는 `Err`다
    async fn read_source(&self, path: &str) -> Res<Option<String>> {
        if is_hidden_path(path) {
            return Ok(None);
        }
        match self.guarded(|| self.effects.auto_read_file(path.to_owned(), MAX_READ_BYTES)).await {
            Err(kind) => Self::aborted(kind),
            Ok(Err(failure)) => {
                self.sandbox_failure(failure)?;
                Ok(None)
            }
            Ok(Ok(AutoFileRead::Bytes(bytes))) if bytes.len() <= MAX_READ_BYTES => Ok(Some(String::from_utf8_lossy(&bytes).into_owned())),
            Ok(Ok(_)) => Ok(None),
        }
    }

    /// tsconfig.json → jsconfig.json 순으로 첫 번째 설정에서 별칭을 읽는다(TS `readAliasConfig`). extends는 서비스 안의 상대 경로 한 단계만 따른다
    async fn read_alias_config(&self, service: &str) -> Res<AliasConfig> {
        let to_root = |in_service: &str| -> String { if service.is_empty() { in_service.to_owned() } else { format!("{service}/{in_service}") } };
        for name in ["tsconfig.json", "jsconfig.json"] {
            let Some(text) = self.read_source(&to_root(name)).await? else { continue };
            let mut base: Option<AliasConfig> = None;
            if let Some(parent) = import_graph::tsconfig_extends_path(&text, "") {
                if let Some(parent_text) = self.read_source(&to_root(&parent)).await? {
                    base = Some(import_graph::parse_alias_config(&parent_text, &import_graph::dir_of(&parent), None).0);
                }
            }
            return Ok(import_graph::parse_alias_config(&text, "", base.as_ref()).0);
        }
        Ok(AliasConfig::default())
    }

    async fn auto_import_graph(&self, request: &JsValue) -> Res<JsValue> {
        let service_path = self.declared_service_path(request)?;
        if service_path.starts_with('/') || service_path.contains('\0') {
            return Err(hook_error("서비스 경로가 프로젝트 안의 상대 경로가 아닙니다"));
        }
        let service = import_graph::normalize_service_path(&service_path).ok_or_else(|| hook_error("서비스 경로가 프로젝트 밖을 가리킵니다"))?;
        let to_service = |root_relative: &str| -> Option<String> {
            if service.is_empty() {
                Some(root_relative.to_owned())
            } else {
                root_relative.strip_prefix(&format!("{service}/")).map(str::to_owned)
            }
        };
        let to_root = |in_service: &str| -> String {
            if service.is_empty() {
                in_service.to_owned()
            } else {
                format!("{service}/{in_service}")
            }
        };
        let started = Instant::now();
        let expired = || started.elapsed() > Duration::from_millis(MAX_MS);
        let max_listed = MAX_FILES * LISTED_FILES_PER_READ_LIMIT;
        let mut reasons: Vec<String> = Vec::new();
        let mut unreadable_dirs: Vec<String> = Vec::new();
        let mut skipped_names: Vec<String> = Vec::new();
        let mut truncated_dirs: Vec<String> = Vec::new();

        let mut files: Vec<String> = Vec::new();
        let mut file_set: HashSet<String> = HashSet::new();
        let mut queue: VecDeque<String> = VecDeque::new();
        queue.push_back(if service.is_empty() { ".".to_owned() } else { service.clone() });
        let mut dir_count = 0usize;
        while !queue.is_empty() {
            if dir_count >= MAX_DIRS {
                reasons.push(format!("폴더 {MAX_DIRS}개까지만 훑었습니다"));
                break;
            }
            if files.len() >= max_listed {
                reasons.push(format!("소스 파일 {max_listed}개를 찾은 데서 훑기를 멈췄습니다"));
                break;
            }
            if expired() {
                reasons.push(format!("폴더를 훑다가 시간 상한({MAX_MS}ms)을 넘었습니다"));
                break;
            }
            let Some(dir) = queue.pop_front() else { break };
            dir_count += 1;
            let Some(listing) = self.list_dir(&dir).await? else {
                // 건너뛰되, 그 아래 파일이 그래프에서 빠졌다는 것을 남긴다
                unreadable_dirs.push(dir);
                continue;
            };
            if listing.truncated {
                truncated_dirs.push(dir.clone());
            }
            for name in &listing.skipped {
                if let Some(relative) = to_service(&join_path(&dir, name)) {
                    skipped_names.push(relative);
                }
            }
            for (name, is_dir) in &listing.entries {
                let root_relative = join_path(&dir, name);
                let Some(relative) = to_service(&root_relative) else { continue };
                if relative.is_empty() {
                    continue;
                }
                if *is_dir {
                    if !SKIPPED_DIRS.contains(&name.as_str()) {
                        queue.push_back(root_relative);
                    }
                } else if import_graph::is_graph_source_file(&relative) && file_set.insert(relative.clone()) {
                    files.push(relative);
                }
            }
        }

        // app 아래 파일을 먼저 읽는다: 상한에 걸려도 page와 그 가까운 이웃이 그래프에 남게 한다
        let under_app = |file: &str| file.starts_with("app/") || file.starts_with("src/app/");
        let mut ordered = files.clone();
        ordered.sort_by(|a, b| under_app(b).cmp(&under_app(a)).then_with(|| cmp_utf16(a, b)));
        let to_read: Vec<String> = ordered.iter().take(MAX_FILES).cloned().collect();
        if !unreadable_dirs.is_empty() {
            reasons.push(format!("폴더 {}개를 훑지 못했습니다({})", unreadable_dirs.len(), name_some(&unreadable_dirs)));
        }
        if !skipped_names.is_empty() {
            reasons.push(format!("링크나 특수 파일 {}개는 따라가지 않아 훑지 못했습니다({})", skipped_names.len(), name_some(&skipped_names)));
        }
        if !truncated_dirs.is_empty() {
            reasons.push(format!("폴더 {}개는 항목이 {MAX_LIST_ENTRIES}개를 넘어 앞 {MAX_LIST_ENTRIES}개만 훑었습니다({})", truncated_dirs.len(), name_some(&truncated_dirs)));
        }
        if ordered.len() > MAX_FILES {
            reasons.push(format!("소스 파일 {}개 중 {MAX_FILES}개까지만 읽었습니다", ordered.len()));
        }

        let mut sources: Vec<(String, String)> = Vec::new();
        let mut unreadable_files: Vec<String> = Vec::new();
        let mut index = 0usize;
        while index < to_read.len() {
            if expired() {
                reasons.push(format!("파일을 읽다가 시간 상한({MAX_MS}ms)을 넘었습니다({}개 중 {index}개 읽음)", to_read.len()));
                break;
            }
            for file in &to_read[index..(index + BATCH).min(to_read.len())] {
                match self.read_source(&to_root(file)).await? {
                    Some(text) => sources.push((file.clone(), text)),
                    None => unreadable_files.push(file.clone()),
                }
            }
            index += BATCH;
        }
        if !unreadable_files.is_empty() {
            unreadable_files.sort_by(|a, b| cmp_utf16(a, b));
            reasons.push(format!("소스 파일 {}개를 읽지 못했습니다({})", unreadable_files.len(), name_some(&unreadable_files)));
        }
        let incomplete = if reasons.is_empty() { JsValue::Null } else { JsValue::Str(reasons.join(" · ")) };

        let alias = self.read_alias_config(&service).await?;
        let reverse = import_graph::build_reverse_graph(&sources, &file_set, &alias);
        let reverse_rows = reverse.into_iter().map(|(target, importers)| JsValue::Arr(vec![JsValue::Str(target), strings(&importers)])).collect();
        Ok(ok(vec![
            ("files", strings(&files)),
            ("reverse", JsValue::Arr(reverse_rows)),
            ("incomplete", incomplete),
            ("readCount", JsValue::Num(sources.len() as f64)),
            ("elapsedMs", JsValue::Num(started.elapsed().as_millis() as f64)),
        ]))
    }
}
