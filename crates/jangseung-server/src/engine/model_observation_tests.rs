//! 관측 기록의 조건과 파일 쓰기 방식. 진짜 TS와의 글자 견주기는 `tests/engine_close_text.rs`(벡터)가 한다
use std::os::unix::fs::{MetadataExt, PermissionsExt};

use super::*;

fn obs(model: &str, passed: bool) -> Observation {
    Observation { model_id: model.to_owned(), passed, latency_ms: 10.0, cost_usd: None }
}

#[test]
fn 조건_셋이_모두_맞을_때만_기록_대상이다() {
    // 상태 × 게이트 × 플랫폼 실패 × 모델의 모든 조합
    for status in ["done", "failed", "cancelled", "error", "awaiting_input", ""] {
        for gate in [false, true] {
            for platform in [None, Some(""), Some("docker")] {
                for model in [None, Some(""), Some("local-cli:x"), Some("sonnet")] {
                    let got = observation_for(gate, status, platform, model, 5.0);
                    let expect_passed = match status {
                        "done" => Some(true),
                        "failed" if platform.is_none_or(str::is_empty) => Some(false),
                        _ => None,
                    };
                    let expected = (gate && model == Some("sonnet")).then_some(expect_passed).flatten();
                    assert_eq!(got.map(|o| o.passed), expected, "{status} {gate} {platform:?} {model:?}");
                }
            }
        }
    }
}

#[test]
fn 쓰기는_0600_파일_0700_폴더이고_임시_파일을_남기지_않는다() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("cache/b-studio/obs.json");
    record_observation(&path, &obs("sonnet", true)).unwrap();
    assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
    assert_eq!(fs::metadata(path.parent().unwrap()).unwrap().permissions().mode() & 0o777, 0o700);
    let names: Vec<_> = fs::read_dir(path.parent().unwrap()).unwrap().map(|e| e.unwrap().file_name()).collect();
    assert_eq!(names.len(), 1, "{names:?}");
}

#[test]
fn 이름_바꾸기로_갈아_끼운다_옛_파일을_제자리에서_고치지_않는다() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("obs.json");
    record_observation(&path, &obs("a", true)).unwrap();
    // 같은 inode를 가리키는 하드 링크가 옛 글을 그대로 쥐고 있어야 한다
    let held = dir.path().join("held.json");
    fs::hard_link(&path, &held).unwrap();
    let old = fs::read_to_string(&held).unwrap();
    record_observation(&path, &obs("b", false)).unwrap();
    assert_eq!(fs::read_to_string(&held).unwrap(), old);
    assert_ne!(fs::metadata(&path).unwrap().ino(), fs::metadata(&held).unwrap().ino());
    assert_eq!(read_observations(&path).unwrap().len(), 2);
}

#[test]
fn 항목은_마지막_오천_개만_남는다() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("obs.json");
    let items: Vec<JsValue> = (0..LIMIT).map(|i| to_value(&obs(&format!("m{i}"), true))).collect();
    fs::write(&path, js_json::stringify_indent(&JsValue::Arr(items), 2, &|s: &str| js::json_quote(s))).unwrap();
    record_observation(&path, &obs("new", false)).unwrap();
    let list = read_observations(&path).unwrap();
    assert_eq!(list.len(), LIMIT);
    assert_eq!(list[0].prop("modelId").and_then(JsValue::as_str), Some("m1"));
    assert_eq!(list[LIMIT - 1].prop("modelId").and_then(JsValue::as_str), Some("new"));
}

#[test]
fn 관측_파일_자리가_링크면_링크를_갈아_끼우고_너머의_파일은_덮지_않는다() {
    let dir = tempfile::tempdir().unwrap();
    let decoy = dir.path().join("decoy.json");
    fs::write(&decoy, r#"[{"modelId":"old","passed":true,"latencyMs":1}]"#).unwrap();
    let link = dir.path().join("obs.json");
    std::os::unix::fs::symlink(&decoy, &link).unwrap();
    record_observation(&link, &obs("new", true)).unwrap();
    // 너머의 파일은 그대로다
    assert_eq!(fs::read_to_string(&decoy).unwrap(), r#"[{"modelId":"old","passed":true,"latencyMs":1}]"#);
    // 링크 자리는 정규 파일이 됐고 읽어 온 옛 항목 위에 새 항목이 붙었다(Node와 같다)
    assert!(!fs::symlink_metadata(&link).unwrap().file_type().is_symlink());
    let list = read_observations(&link).unwrap();
    assert_eq!(list.len(), 2);
    assert_eq!(list[1].prop("modelId").and_then(JsValue::as_str), Some("new"));
}

#[test]
fn 상한을_넘는_파일은_읽지도_쓰지도_않는다() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("obs.json");
    let file = fs::File::create(&path).unwrap();
    file.set_len(MAX_READ_BYTES + 1).unwrap();
    drop(file);
    assert!(read_observations(&path).is_err());
    assert!(record_observation(&path, &obs("a", true)).is_err());
    assert_eq!(fs::metadata(&path).unwrap().len(), MAX_READ_BYTES + 1);
}

#[test]
fn 정규_파일이_아닌_자리는_멈추지_않고_거절한다() {
    let dir = tempfile::tempdir().unwrap();
    let folder = dir.path().join("as-dir");
    fs::create_dir(&folder).unwrap();
    assert!(record_observation(&folder, &obs("a", true)).is_err());
    let fifo = dir.path().join("fifo");
    let c = std::ffi::CString::new(fifo.to_str().unwrap()).unwrap();
    assert_eq!(unsafe { libc::mkfifo(c.as_ptr(), 0o600) }, 0);
    assert!(record_observation(&fifo, &obs("a", true)).is_err());
}

#[test]
fn 유효하지_않은_값은_쓰지_않는다() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("obs.json");
    for latency in [f64::NAN, -1.0, f64::INFINITY] {
        assert!(record_observation(&path, &Observation { latency_ms: latency, ..obs("a", true) }).is_err());
    }
    assert!(record_observation(&path, &Observation { cost_usd: Some(-0.5), ..obs("a", true) }).is_err());
    assert!(!path.exists());
}

#[test]
fn 쓰지_못해도_던지지_않고_거짓을_돌려준다() {
    let dir = tempfile::tempdir().unwrap();
    let blocker = dir.path().join("file");
    fs::write(&blocker, "x").unwrap();
    // 폴더 자리에 파일이 있어 폴더를 만들 수 없다
    let env = Env::from_pairs([(ENV_FILE, blocker.join("obs.json").to_str().unwrap())]);
    assert!(!record_terminal_observation(&env, true, "done", None, Some("sonnet"), 5.0));
    // 기록 대상이 아니면 아무것도 하지 않는다
    assert!(!record_terminal_observation(&env, false, "done", None, Some("sonnet"), 5.0));
}

#[test]
fn 쓴_파일을_라우터가_읽어_모델별로_모은다() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("obs.json");
    let env = Env::from_pairs([(ENV_FILE, path.to_str().unwrap())]);
    assert!(record_terminal_observation(&env, true, "done", None, Some("sonnet"), 100.0));
    assert!(record_terminal_observation(&env, true, "failed", None, Some("sonnet"), 300.0));
    assert!(record_terminal_observation(&env, true, "done", None, Some("opus"), 50.0));
    // 플랫폼 실패·취소는 남지 않는다
    assert!(!record_terminal_observation(&env, true, "failed", Some("docker"), Some("opus"), 1.0));
    assert!(!record_terminal_observation(&env, true, "cancelled", None, Some("opus"), 1.0));
    let stats = jangseung_guard::model_router::aggregate_model_stats(&fs::read_to_string(&path).unwrap()).unwrap();
    let stats = js_json::parse(&stats).unwrap();
    let sonnet = stats.prop("sonnet").unwrap();
    assert_eq!(sonnet.prop("runs"), Some(&JsValue::Num(2.0)));
    assert_eq!(sonnet.prop("passes"), Some(&JsValue::Num(1.0)));
    assert_eq!(sonnet.prop("totalLatencyMs"), Some(&JsValue::Num(400.0)));
    assert_eq!(stats.prop("opus").unwrap().prop("runs"), Some(&JsValue::Num(1.0)));
}

#[test]
fn 동시에_기록해도_항목을_잃지_않는다() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("obs.json");
    let handles: Vec<_> = (0..8)
        .map(|worker| {
            let path = path.clone();
            std::thread::spawn(move || {
                for index in 0..10 {
                    record_observation(&path, &obs(&format!("w{worker}-{index}"), true)).unwrap();
                }
            })
        })
        .collect();
    for handle in handles {
        handle.join().unwrap();
    }
    assert_eq!(read_observations(&path).unwrap().len(), 80);
}
