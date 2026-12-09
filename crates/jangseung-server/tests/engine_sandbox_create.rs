//! 샌드박스 만들기·되돌리기·종료 정리(ADR-260, #1531). 두 가지를 본다.
//!  1. **벡터 차등 시험**: 진짜 TS(`LocalDockerProvider.create`·`sandbox.destroy`, 종료 때 쓰는 명령)가 같은 사례를 같은 가짜 docker로 돌려 적어 둔 것
//!     (`vectors/sandbox-create-vectors.json`, 생성기 `vectors/gen-sandbox-create-vectors.ts`)과 Rust가 부른 docker 호출(작업 폴더·인자·환경)·디스크에 남은 것(종류·권한·내용)·오류 글을 견준다.
//!  2. Node와 견줄 수 없는 것: 제한 시간, 되돌리기 대상이 링크로 바뀐 경우, 설정을 확신할 수 없는 경우, 두 번 불린 경우 등.
//!
//! 진짜 docker를 부르지 않는다: `vectors/sandbox-fake-docker.sh`를 임시 폴더에 두고 PATH와 `docker_bin`에 건다. 모든 폴더가 임시 폴더다.
//! 프로세스 환경(`HOME`·`TMPDIR`·`PATH` 등)을 바꾸는 시험이라 한 번에 하나씩 돈다(`SERIAL`).
use std::os::unix::fs::{symlink, MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::time::Duration;

use jangseung_guard::js_json::JsValue;
use jangseung_io::lifecycle_io::DestroyOutcome;
use jangseung_server::auth::Env;
use jangseung_server::engine::sandbox_assets::{prepare_asset_copies, sync_asset_copies, AssetContent, AssetFile, AssetKind};
use jangseung_server::engine::sandbox_create::{create_sandbox, destroy_created, process_env, SandboxConfig, EDGE_SCRIPT};
use jangseung_server::engine::shutdown::{Shutdown, ShutdownSession};
use regex::Regex;
use serde_json::Value;

static SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

const VECTORS: &str = include_str!("vectors/sandbox-create-vectors.json");
const FAKE_DOCKER: &str = include_str!("vectors/sandbox-fake-docker.sh");

/// 시험 한 번의 세계: 임시 폴더 안의 bin(가짜 docker)·tmp·home·assets·proj. 프로세스 환경을 이 세계에 맞춘다
struct Lab {
    _temp: tempfile::TempDir,
    root: PathBuf,
    bin: PathBuf,
    base_env: serde_json::Map<String, Value>,
}

impl Lab {
    fn new(base_env: &serde_json::Map<String, Value>) -> Lab {
        let temp = tempfile::Builder::new().prefix("sbx").tempdir_in("/tmp").unwrap();
        let root = std::fs::canonicalize(temp.path()).unwrap();
        let bin = root.join("bin");
        for dir in ["bin", "tmp", "home", "assets"] {
            std::fs::create_dir_all(root.join(dir)).unwrap();
        }
        let docker = bin.join("docker");
        std::fs::write(&docker, FAKE_DOCKER).unwrap();
        std::fs::set_permissions(&docker, std::fs::Permissions::from_mode(0o755)).unwrap();
        // 방금 쓴 스크립트를 실행하면 다른 스레드가 띄운 자식이 쓰기 fd를 쥔 채일 때 ETXTBSY가 날 수 있다. 실행될 때까지 기다린 뒤 흔적을 지운다
        for _ in 0..500 {
            match std::process::Command::new(&docker).arg("__probe__").env_clear().output() {
                Err(error) if error.raw_os_error() == Some(26) => std::thread::sleep(Duration::from_millis(10)),
                Err(error) => panic!("가짜 docker를 실행하지 못했습니다: {error}"),
                Ok(_) => break,
            }
        }
        let _ = std::fs::remove_file(bin.join("calls.log"));
        let lab = Lab { _temp: temp, root, bin, base_env: base_env.clone() };
        lab.set_process_env(&[]);
        lab
    }

    /// 프로세스 환경을 통째로 정한다(생성기와 같다): PATH·HOME·TMPDIR과 벡터의 기본 환경, 거기에 더하는 것
    fn set_process_env(&self, extra: &[(&str, &str)]) {
        for (key, _) in std::env::vars_os().collect::<Vec<_>>() {
            std::env::remove_var(key);
        }
        std::env::set_var("PATH", format!("{}:/usr/bin:/bin", self.bin.display()));
        std::env::set_var("HOME", self.root.join("home"));
        std::env::set_var("TMPDIR", self.root.join("tmp"));
        for (key, value) in &self.base_env {
            std::env::set_var(key, value.as_str().unwrap());
        }
        for (key, value) in extra {
            std::env::set_var(key, value);
        }
    }

    fn docker(&self) -> String {
        self.bin.join("docker").to_string_lossy().into_owned()
    }

    fn config(&self, extra_env: &[(&str, &str)]) -> Result<SandboxConfig, String> {
        let mut pairs = vec![("HOME".to_owned(), self.root.join("home").to_string_lossy().into_owned()), ("TMPDIR".to_owned(), self.root.join("tmp").to_string_lossy().into_owned())];
        pairs.extend(extra_env.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())));
        Ok(SandboxConfig::from_env(&Env::from_pairs(pairs), process_env())?.with_docker_bin(&self.docker()).with_asset_root(&self.root.join("assets").to_string_lossy()))
    }

    fn proj(&self) -> PathBuf {
        self.root.join("proj")
    }

    fn calls_path(&self) -> PathBuf {
        self.bin.join("calls.log")
    }

    fn reset_calls(&self) {
        let _ = std::fs::remove_file(self.calls_path());
    }

    /// 생성기의 `normalize`와 같은 규칙
    fn normalize(&self, text: &str, override_file: bool, ids: bool) -> String {
        let cwd = std::env::current_dir().unwrap();
        let mut out = text.replace(self.root.to_str().unwrap(), "<ROOT>").replace(cwd.to_str().unwrap(), "<CWD>");
        out = Regex::new(r"b-studio-[a-z0-9]{6}([^a-z0-9-]|$)").unwrap().replace_all(&out, "<WD>$1").into_owned();
        if ids {
            out = Regex::new(r"studio-[a-z][a-z0-9-]*-[0-9a-f]{6}").unwrap().replace_all(&out, "<ID>").into_owned();
        }
        if override_file {
            let escaped = serde_json::to_string(EDGE_SCRIPT).unwrap();
            out = out.replace(&escaped[1..escaped.len() - 1], "<EDGE>");
            out = Regex::new(r"(?-u:\b)[1-6][0-9]{4}(?-u:\b)").unwrap().replace_all(&out, "<PORT>").into_owned();
        }
        out
    }

    fn calls(&self) -> String {
        std::fs::read_to_string(self.calls_path()).map(|text| self.normalize(&text, false, true)).unwrap_or_default()
    }

    fn walk(&self, dir: &Path, lines: &mut Vec<String>) {
        let mut names: Vec<String> = std::fs::read_dir(dir).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
        names.sort();
        for name in names {
            let full = dir.join(&name);
            let info = std::fs::symlink_metadata(&full).unwrap();
            let shown = self.normalize(full.to_str().unwrap(), false, true);
            if info.file_type().is_symlink() {
                let target = std::fs::read_link(&full).unwrap();
                lines.push(format!("L {shown} -> {}", self.normalize(target.to_str().unwrap(), false, true)));
            } else if info.is_dir() {
                lines.push(format!("D {:o} {shown}", info.mode() & 0o7777));
                self.walk(&full, lines);
            } else {
                let text = std::fs::read_to_string(&full).unwrap();
                lines.push(format!("F {:o} {shown}\t{}", info.mode() & 0o7777, self.normalize(&text, name == "compose.override.yaml", true)));
            }
        }
    }

    fn disk(&self) -> Vec<String> {
        let mut lines = Vec::new();
        for sub in ["tmp", "assets", "proj"] {
            let dir = self.root.join(sub);
            let Ok(info) = std::fs::symlink_metadata(&dir) else { continue };
            lines.push(format!("D {:o} <ROOT>/{sub}", info.mode() & 0o7777));
            self.walk(&dir, &mut lines);
        }
        lines
    }
}

fn clear_dir(dir: &Path) {
    for entry in std::fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if std::fs::symlink_metadata(&path).unwrap().is_dir() {
            std::fs::remove_dir_all(path).unwrap();
        } else {
            std::fs::remove_file(path).unwrap();
        }
    }
}

fn assets_of(case: &Value) -> Vec<AssetContent> {
    case["assets"]
        .as_array()
        .map(|list| {
            list.iter()
                .map(|asset| AssetContent {
                    path: asset["path"].as_str().unwrap().to_owned(),
                    kind: if asset["kind"] == "file" { AssetKind::File } else { AssetKind::Directory },
                    files: asset["files"].as_array().unwrap().iter().map(|f| AssetFile { path: f["path"].as_str().unwrap().to_owned(), content: f["content"].as_str().unwrap().as_bytes().to_vec(), executable: f["executable"].as_bool().unwrap() }).collect(),
                })
                .collect()
        })
        .unwrap_or_default()
}

fn secrets_of(case: &Value) -> Vec<(String, String)> {
    case["secrets"].as_object().map(|map| map.iter().map(|(k, v)| (k.clone(), v.as_str().unwrap().to_owned())).collect()).unwrap_or_default()
}

/// 사례의 프로젝트 폴더와 가짜 `compose config`의 답을 만든다(생성기의 `runScenario` 앞부분)
fn set_up_case(lab: &Lab, case: &Value) {
    for sub in ["tmp", "assets"] {
        clear_dir(&lab.root.join(sub));
    }
    let project = lab.proj();
    let _ = std::fs::remove_dir_all(&project);
    std::fs::create_dir_all(&project).unwrap();
    for (name, text) in case["files"].as_object().unwrap() {
        std::fs::write(project.join(name), text.as_str().unwrap()).unwrap();
    }
    if case["git"] == true {
        std::fs::create_dir_all(project.join(".git/b-studio")).unwrap();
    }
    for name in ["config.json", "config.fail", "config.raw", "config.sleep", "config.hook"] {
        let _ = std::fs::remove_file(lab.bin.join(name));
    }
    let mut services = serde_json::Map::new();
    for mount in case["config"]["mounts"].as_array().cloned().unwrap_or_default() {
        services.insert(mount["service"].as_str().unwrap().to_owned(), serde_json::json!({"volumes": [{"type": "bind", "source": project.to_str().unwrap(), "target": mount["target"]}]}));
    }
    std::fs::write(lab.bin.join("config.json"), serde_json::json!({"name": "x", "services": services}).to_string()).unwrap();
    if let Some(text) = case["config"]["fail"].as_str() {
        std::fs::write(lab.bin.join("config.fail"), text).unwrap();
    }
    if let Some(text) = case["config"]["raw"].as_str() {
        std::fs::write(lab.bin.join("config.raw"), text).unwrap();
    }
    lab.reset_calls();
}

async fn load(lab: &Lab) -> JsValue {
    jangseung_io::spec_load::load_project(lab.proj().to_str().unwrap()).await.unwrap_or_else(|failure| panic!("프로젝트를 읽지 못했습니다: {}", failure.message))
}

fn diff(label: &str, want: &str, have: &str) -> Option<String> {
    (want != have).then(|| format!("{label}가 다릅니다\n  Node: {want:?}\n  Rust: {have:?}"))
}

#[tokio::test]
async fn 진짜_ts와_같은_호출_디스크_오류를_낸다() {
    let _guard = SERIAL.lock().await;
    let file: Value = serde_json::from_str(VECTORS).unwrap();
    let cases = file["cases"].as_array().unwrap();
    assert!(cases.len() >= 10, "벡터의 사례가 줄었습니다: {}", cases.len());
    let lab = Lab::new(file["baseEnv"].as_object().unwrap());
    let (mut created, mut refused, mut destroyed, mut rolled_back) = (0, 0, 0, 0);
    let mut failures: Vec<String> = Vec::new();

    for case in cases {
        let name = case["name"].as_str().unwrap();
        let expected = &case["expected"];
        set_up_case(&lab, case);
        let mut config = lab.config(&[]).unwrap();
        if case["dockerBin"] == "missing" {
            config = config.with_docker_bin(&lab.bin.join("no-such-docker").to_string_lossy());
        }
        let project = load(&lab).await;
        let result = create_sandbox(&config, &project, &secrets_of(case), &assets_of(case)).await;
        let fail = |what: String| format!("[{name}] {what}");

        match (&expected.get("ok"), &result) {
            (Some(ok), Ok(sandbox)) => {
                created += 1;
                if ok["idShape"] != jangseung_io::lifecycle_io::is_sandbox_id(&sandbox.id) {
                    failures.push(fail(format!("id의 꼴이 다릅니다: {}", sandbox.id)));
                }
                if ok["provider"] != sandbox.provider {
                    failures.push(fail(format!("제공자가 다릅니다: {}", sandbox.provider)));
                }
                if ok["project"] != project.prop("spec").and_then(|spec| spec.prop("name")).and_then(JsValue::as_str).unwrap() {
                    failures.push(fail("프로젝트 이름이 다릅니다".to_owned()));
                }
            }
            (None, Err(error)) => {
                refused += 1;
                failures.extend(diff("오류 글", expected["error"].as_str().unwrap(), &lab.normalize(&error.message, false, true)).map(&fail));
            }
            (Some(_), Err(error)) => failures.push(fail(format!("Node는 만들었는데 Rust가 실패했습니다: {}", error.message))),
            (None, Ok(_)) => failures.push(fail(format!("Node는 실패했는데({}) Rust가 만들었습니다", expected["error"]))),
        }
        failures.extend(diff("docker 호출", expected["calls"].as_str().unwrap(), &lab.calls()).map(&fail));
        let want_disk: Vec<&str> = expected["disk"].as_array().unwrap().iter().map(|line| line.as_str().unwrap()).collect();
        let have_disk = lab.disk();
        if want_disk != have_disk.iter().map(String::as_str).collect::<Vec<_>>() {
            failures.push(fail(format!("디스크가 다릅니다\n  Node: {want_disk:#?}\n  Rust: {have_disk:#?}")));
        }
        if result.is_err() {
            // 되돌린 뒤: 이 호출이 만든 작업 폴더·복사본 폴더가 없다
            rolled_back += 1;
            let leftover: Vec<_> = std::fs::read_dir(lab.root.join("tmp")).unwrap().map(|e| e.unwrap().file_name()).collect();
            if !leftover.is_empty() || std::fs::read_dir(lab.root.join("assets")).unwrap().next().is_some() {
                failures.push(fail(format!("실패했는데 만든 것이 남았습니다: {leftover:?}")));
            }
        }
        if let (Ok(sandbox), true) = (&result, case["destroy"] == true) {
            destroyed += 1;
            lab.reset_calls();
            let outcome = destroy_created(&config, sandbox).await;
            if !matches!(outcome, DestroyOutcome::Done { down: None, images: None, work_dir: None, assets: None }) {
                failures.push(fail(format!("destroy가 실패했습니다: {outcome:?}")));
            }
            failures.extend(diff("destroy의 docker 호출", expected["destroyCalls"].as_str().unwrap(), &lab.calls()).map(&fail));
            let want: Vec<&str> = expected["destroyDisk"].as_array().unwrap().iter().map(|line| line.as_str().unwrap()).collect();
            let have = lab.disk();
            if want != have.iter().map(String::as_str).collect::<Vec<_>>() {
                failures.push(fail(format!("destroy 뒤 디스크가 다릅니다\n  Node: {want:#?}\n  Rust: {have:#?}")));
            }
        }
    }
    // 조용히 빠지는 길이 없게: 만든 사례·거절한 사례·되돌린 사례·지운 사례가 모두 있었다
    assert!(created >= 5 && refused >= 5 && rolled_back == refused && destroyed >= 5, "사례 수가 어긋났습니다: 만듦 {created}, 실패 {refused}, 되돌림 {rolled_back}, 지움 {destroyed}");
    assert!(failures.is_empty(), "Node와 다릅니다:\n{}", failures.join("\n"));
}

/// 종료 정리: Node가 띄운 명령(벡터)과 **같다**(ADR-263이 ADR-260의 두 차이를 없앴다): idle 세션에도 `compose down`을 부르고, 세션 터미널을 열 수 있는 서버면 이 컴퓨터 방식에서도 `rm --force <id>-agent`를 부른다
#[tokio::test]
async fn 종료_정리는_node의_명령과_같다() {
    let _guard = SERIAL.lock().await;
    let file: Value = serde_json::from_str(VECTORS).unwrap();
    let lab = Lab::new(file["baseEnv"].as_object().unwrap());
    let (mut idle_down, mut host_agent, mut total) = (0, 0, 0);
    for case in file["shutdowns"].as_array().unwrap() {
        let terminal = case["terminal"].as_str().unwrap();
        lab.set_process_env(&[("JANGSEUNG_TERMINAL", terminal), ("JANGSEUNG_EXPERIMENTAL", "1")]);
        let config = lab.config(&[("JANGSEUNG_TERMINAL", terminal), ("JANGSEUNG_EXPERIMENTAL", "1")]).unwrap();
        let sessions: Vec<ShutdownSession> = case["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| ShutdownSession { session_id: s["id"].as_str().unwrap().to_owned(), sandbox_id: s["sandboxId"].as_str().unwrap().to_owned(), status: s["status"].as_str().unwrap().to_owned() })
            .collect();
        let _ = std::fs::remove_dir_all(lab.bin.join("calls.d"));
        std::fs::create_dir(lab.bin.join("calls.d")).unwrap();
        let shutdown = Shutdown::new();
        let report = shutdown.run(&config, &sessions);
        for spawned in report.spawned {
            spawned.wait();
        }
        // 두 번째 호출은 아무것도 하지 않는다(Node의 `cleaning`)
        let again = shutdown.run(&config, &sessions);
        assert!(again.spawned.is_empty() && again.skipped.is_empty(), "두 번째 종료 정리가 일을 했습니다");
        let mut have: Vec<String> = std::fs::read_dir(lab.bin.join("calls.d")).unwrap().map(|e| lab.normalize(&std::fs::read_to_string(e.unwrap().path()).unwrap(), false, false)).collect();
        have.sort();

        // Node가 띄운 호출 그대로가 기대값이다
        let mut want: Vec<String> = case["calls"].as_array().unwrap().iter().map(|record| record.as_str().unwrap().to_owned()).collect();
        for record in &want {
            let args = record.lines().find_map(|line| line.strip_prefix("ARGS=")).unwrap();
            let is_down = args.starts_with("compose --project-name ") && args.contains(" down ");
            let id = if is_down { args.split(' ').nth(2).unwrap() } else { args.split(' ').nth(2).unwrap().trim_end_matches("-agent") };
            let status = case["sessions"].as_array().unwrap().iter().find(|s| s["sandboxId"] == id).unwrap()["status"].as_str().unwrap();
            if is_down && status == "idle" {
                idle_down += 1;
            }
            if !is_down && terminal == "host" {
                host_agent += 1;
            }
            total += 1;
        }
        want.sort();
        assert_eq!(want, have, "[{}] 종료 정리의 호출이 다릅니다", case["name"]);
        // 잘못된 id 세션은 아무것도 부르지 않고 나머지는 이어진다(Node의 try/catch)
        let bad: Vec<_> = sessions.iter().filter(|s| !jangseung_io::lifecycle_io::is_sandbox_id(&s.sandbox_id)).collect();
        assert_eq!(report_skipped_ids(&again_free_report(&config, &sessions)), bad.iter().map(|s| s.session_id.clone()).collect::<Vec<_>>());
    }
    assert!(idle_down > 0 && host_agent > 0 && total > 0, "Node와 같아진 두 갈래가 벡터에서 실제로 나타나지 않았습니다(idle의 down {idle_down}, 이 컴퓨터 방식의 agent {host_agent}, 전체 {total})");
}

fn again_free_report(config: &SandboxConfig, sessions: &[ShutdownSession]) -> Vec<(String, String)> {
    // 손잡이 없이 직접 부른다: 건너뛴 세션과 까닭만 본다(명령은 띄우되 곧 끝나는 가짜 docker다)
    let report = jangseung_server::engine::shutdown::shutdown_cleanup(config, sessions);
    let skipped = report.skipped.clone();
    for spawned in report.spawned {
        spawned.wait();
    }
    skipped
}

fn report_skipped_ids(skipped: &[(String, String)]) -> Vec<String> {
    skipped.iter().map(|(id, _)| id.clone()).collect()
}

// ───────────────────────── Node와 견줄 수 없는 것 ─────────────────────────

fn base_case(lab: &Lab) -> Value {
    let file: Value = serde_json::from_str(VECTORS).unwrap();
    let case = file["cases"][0].clone();
    set_up_case(lab, &case);
    case
}

#[tokio::test]
async fn compose_config가_제한_시간을_넘기면_멈추고_만든_것을_지운다() {
    let _guard = SERIAL.lock().await;
    let file: Value = serde_json::from_str(VECTORS).unwrap();
    let lab = Lab::new(file["baseEnv"].as_object().unwrap());
    let case = base_case(&lab);
    std::fs::write(lab.bin.join("config.sleep"), "6").unwrap();
    let config = lab.config(&[]).unwrap().with_config_timeout(Duration::from_millis(1500));
    let started = std::time::Instant::now();
    let error = create_sandbox(&config, &load(&lab).await, &[], &assets_of(&case)).await.unwrap_err();
    assert!(started.elapsed() < Duration::from_secs(5), "제한 시간에 멈추지 않았습니다");
    assert!(error.platform && error.message.contains("compose 설정을 읽지 못해") && error.message.contains("안에 끝나지 않았습니다"), "{}", error.message);
    assert!(std::fs::read_dir(lab.root.join("tmp")).unwrap().next().is_none(), "작업 폴더가 남았습니다");
}

#[tokio::test]
async fn 되돌리기_대상이_링크로_바뀌어도_링크_자리만_지우고_너머는_건드리지_않는다() {
    let _guard = SERIAL.lock().await;
    let file: Value = serde_json::from_str(VECTORS).unwrap();
    let lab = Lab::new(file["baseEnv"].as_object().unwrap());
    // 평가 자산이 있는 사례: 작업 폴더와 복사본 폴더가 모두 만들어진 뒤 compose config가 실패한다
    let case = file["cases"].as_array().unwrap().iter().find(|c| c["name"].as_str().unwrap().contains("평가 자산 복사본까지")).unwrap().clone();
    set_up_case(&lab, &case);
    let outside = lab.root.join("outside");
    std::fs::create_dir_all(outside.join("keep")).unwrap();
    std::fs::write(outside.join("keep/data.txt"), "남의 파일").unwrap();
    let outside2 = lab.root.join("outside2");
    std::fs::create_dir_all(&outside2).unwrap();
    std::fs::write(outside2.join("data.txt"), "남의 파일 2").unwrap();
    // `compose config`가 불리는 순간 두 자리를 링크로 바꾼다(그 뒤 실패해서 되돌리기가 돈다)
    std::fs::write(
        lab.bin.join("config.hook"),
        format!(
            "for d in \"$TMPDIR\"/b-studio-*; do rm -rf \"$d\"; ln -s '{}' \"$d\"; done\nfor d in '{}'/studio-*; do rm -rf \"$d\"; ln -s '{}' \"$d\"; done\n",
            outside.display(),
            lab.root.join("assets").display(),
            outside2.display()
        ),
    )
    .unwrap();
    let config = lab.config(&[]).unwrap();
    let error = create_sandbox(&config, &load(&lab).await, &[], &assets_of(&case)).await.unwrap_err();
    assert!(error.message.contains("boom"), "{}", error.message);
    assert_eq!(std::fs::read_to_string(outside.join("keep/data.txt")).unwrap(), "남의 파일", "링크 너머가 지워졌습니다");
    assert_eq!(std::fs::read_to_string(outside2.join("data.txt")).unwrap(), "남의 파일 2", "복사본 링크 너머가 지워졌습니다");
    assert!(std::fs::read_dir(lab.root.join("tmp")).unwrap().next().is_none(), "작업 폴더 링크가 남았습니다");
    assert!(std::fs::read_dir(lab.root.join("assets")).unwrap().next().is_none(), "복사본 링크가 남았습니다");
    assert!(error.rollback_failures.is_empty(), "{:?}", error.rollback_failures);
}

#[tokio::test]
async fn 설정을_확신할_수_없으면_만들지도_치우지도_않는다() {
    let _guard = SERIAL.lock().await;
    let file: Value = serde_json::from_str(VECTORS).unwrap();
    let lab = Lab::new(file["baseEnv"].as_object().unwrap());
    let env = |pairs: &[(&str, &str)]| Env::from_pairs(pairs.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())));
    // 설정이 상대 경로이거나 홈을 알 수 없으면 `SandboxConfig`를 만들 수 없다: 부르는 쪽이 만들기·종료 정리를 못 한다(501로 닫는다)
    assert!(SandboxConfig::from_env(&env(&[("HOME", "rel")]), process_env()).is_err());
    assert!(SandboxConfig::from_env(&env(&[("HOME", "")]), process_env()).is_err());
    assert!(SandboxConfig::from_env(&env(&[("HOME", "/h"), ("TMPDIR", "rel")]), process_env()).is_err());
    assert!(SandboxConfig::from_env(&env(&[("HOME", "/h"), ("JANGSEUNG_AGENT_GATEWAY_DIR", "rel")]), process_env()).is_err());
    assert!(lab.calls().is_empty());

    // 지금 제공자 설정이 틀리면 아무것도 만들지 않는다
    let case = base_case(&lab);
    let config = lab.config(&[("JANGSEUNG_SANDBOX_PROVIDER", "podman")]).unwrap();
    let error = create_sandbox(&config, &load(&lab).await, &[], &assets_of(&case)).await.unwrap_err();
    assert_eq!(error.message, "JANGSEUNG_SANDBOX_PROVIDER는 docker여야 합니다 (지금 값: podman)");
    assert!(lab.calls().is_empty(), "docker를 불렀습니다");
    assert!(std::fs::read_dir(lab.root.join("tmp")).unwrap().next().is_none() && std::fs::read_dir(lab.root.join("assets")).unwrap().next().is_none());

    // 종료 정리도 같다: 설정이 틀리면 그 세션들은 아무것도 부르지 않는다
    let _ = std::fs::remove_dir_all(lab.bin.join("calls.d"));
    std::fs::create_dir(lab.bin.join("calls.d")).unwrap();
    let sessions = [ShutdownSession { session_id: "s1".into(), sandbox_id: "studio-orders-aaaaaa".into(), status: "ready".into() }];
    let report = Shutdown::new().run(&config, &sessions);
    assert!(report.spawned.is_empty() && report.skipped.len() == 1, "{report:?}");
    assert_eq!(std::fs::read_dir(lab.bin.join("calls.d")).unwrap().count(), 0);
}

#[tokio::test]
async fn destroy는_여러_번_불려도_같고_id의_꼴이_아니면_아무것도_부르지_않는다() {
    let _guard = SERIAL.lock().await;
    let file: Value = serde_json::from_str(VECTORS).unwrap();
    let lab = Lab::new(file["baseEnv"].as_object().unwrap());
    let case = base_case(&lab);
    let config = lab.config(&[]).unwrap();
    let sandbox = create_sandbox(&config, &load(&lab).await, &[], &assets_of(&case)).await.unwrap();
    for _ in 0..2 {
        let outcome = destroy_created(&config, &sandbox).await;
        assert!(matches!(outcome, DestroyOutcome::Done { down: None, images: None, work_dir: None, assets: None }), "{outcome:?}");
        assert!(std::fs::read_dir(lab.root.join("tmp")).unwrap().next().is_none());
    }
    // 저장된 값이 손상돼 남의 이름을 가리키는 경우: 아무것도 부르지 않는다
    lab.reset_calls();
    let mut forged = sandbox.clone();
    forged.id = "other-project-abc123".to_owned();
    assert_eq!(destroy_created(&config, &forged).await, DestroyOutcome::InvalidId);
    assert!(lab.calls().is_empty(), "docker를 불렀습니다: {}", lab.calls());
}

// ───────────────────────── 평가 자산 복사본 ─────────────────────────

fn dir_asset(path: &str, files: &[(&str, &str)]) -> AssetContent {
    AssetContent { path: path.to_owned(), kind: AssetKind::Directory, files: files.iter().map(|(p, c)| AssetFile { path: (*p).to_owned(), content: c.as_bytes().to_vec(), executable: false }).collect() }
}

#[test]
fn 복사본_자리는_링크를_따라가지_않고_바뀐_자리에는_쓰지_않는다() {
    let temp = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(temp.path()).unwrap();
    let assets_root = root.join("assets").to_string_lossy().into_owned();
    let id = "studio-orders-abc123";
    let declared = vec!["tests/e2e".to_owned(), "seed.json".to_owned()];
    let first = [dir_asset("tests/e2e", &[("tests/e2e/a.txt", "a"), ("tests/e2e/sub/b.txt", "b")])];
    let slots = prepare_asset_copies(&declared, &assets_root, id, &first).unwrap();
    let dir = slots[0].source.clone();

    // 내용을 다시 맞춘다: 없는 파일은 지우고 폴더 자체(inode)는 그대로다
    let before = std::fs::metadata(&dir).unwrap().ino();
    let second = [dir_asset("tests/e2e", &[("tests/e2e/c.txt", "c")])];
    sync_asset_copies(&slots, root.join("assets").join(id).to_str().unwrap(), &second).unwrap();
    assert_eq!(std::fs::metadata(&dir).unwrap().ino(), before);
    let mut names: Vec<String> = std::fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
    names.sort();
    assert_eq!(names, ["c.txt"]);

    // 폴더 안의 항목이 링크로 바뀌었다: 링크 너머의 파일을 덮어쓰지 않고, 링크 자리만 바꾼다
    let outside = root.join("outside.txt");
    std::fs::write(&outside, "남의 파일").unwrap();
    std::fs::remove_file(format!("{dir}/c.txt")).unwrap();
    symlink(&outside, format!("{dir}/c.txt")).unwrap();
    sync_asset_copies(&slots, root.join("assets").join(id).to_str().unwrap(), &second).unwrap();
    assert_eq!(std::fs::read_to_string(&outside).unwrap(), "남의 파일", "링크 너머를 덮어썼습니다");
    assert_eq!(std::fs::read_to_string(format!("{dir}/c.txt")).unwrap(), "c");

    // 선언 밖·`..`가 든 경로는 거절한다
    let bad = [dir_asset("tests/e2e", &[("tests/e2e/../x.txt", "x")])];
    assert!(sync_asset_copies(&slots, root.join("assets").join(id).to_str().unwrap(), &bad).unwrap_err().contains("올바르지 않습니다"));
    let outside_decl = [dir_asset("tests/e2e", &[("other/x.txt", "x")])];
    assert!(sync_asset_copies(&slots, root.join("assets").join(id).to_str().unwrap(), &outside_decl).unwrap_err().contains("선언 경로 밖"));
    // 자리 자체가 바뀌었다(다른 폴더가 그 이름을 차지했다): 고치지 않고 멈춘다.
    // 원래 폴더를 지우지 않고 옆으로 옮겨 둔다: 지우고 다시 만들면 리눅스 파일 시스템은 같은 inode 번호를 다시 쓸 수 있어 이 확인(dev·ino)이 알아채지 못한다(트러블슈팅 382)
    std::fs::rename(&dir, format!("{dir}.moved")).unwrap();
    std::fs::create_dir(&dir).unwrap();
    assert_ne!(std::fs::metadata(&dir).unwrap().ino(), before, "새 폴더의 inode가 옛 폴더와 같으면 이 시험이 아무것도 확인하지 않습니다");
    let error = sync_asset_copies(&slots, root.join("assets").join(id).to_str().unwrap(), &second).unwrap_err();
    assert!(error.contains("자리가 바뀌었습니다"), "{error}");

    // 샌드박스 id의 꼴을 벗어나면 폴더를 정하지 못한다
    assert!(prepare_asset_copies(&declared, &assets_root, "../x", &[]).is_err());
}
