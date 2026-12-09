//! 데이터 자리 고르기·무효화 기록 합치기의 TS·Rust 차등 벡터(이름 바꾸기 7단계, #1746). 같은 벡터 파일(`tests/vectors/data-dirs-vectors.json`)을
//! TS 시험(`packages/spec/src/data-dirs-vectors.test.ts`, `apps/studio/lib/server/data-dirs-vectors.test.ts`)도 읽는다.
//! 같은 사례를 임시 HOME에 만들어 두 쪽이 같은 답을 내야 한다. 이 기계의 실제 `~/.cache`·`~/.config`는 읽지도 쓰지도 않는다.
use std::collections::HashMap;
use std::path::Path;

use jangseung_server::auth::{self, Env};
use jangseung_server::engine::{serve, terminal_prompt};
use serde_json::Value;

const VECTORS: &str = include_str!("vectors/data-dirs-vectors.json");

fn materialize(home: &Path, layout: &[Value]) {
    for entry in layout {
        let target = home.join(entry["path"].as_str().unwrap());
        match entry["kind"].as_str().unwrap() {
            "dir" => std::fs::create_dir_all(&target).unwrap(),
            kind => {
                std::fs::create_dir_all(target.parent().unwrap()).unwrap();
                if kind == "file" {
                    std::fs::write(&target, entry["text"].as_str().unwrap_or("")).unwrap();
                } else {
                    std::os::unix::fs::symlink(entry["target"].as_str().unwrap(), &target).unwrap();
                }
            }
        }
    }
}

fn env_for(home: &str, case: &Value) -> Env {
    let mut pairs: Vec<(String, String)> = vec![("HOME".to_owned(), home.to_owned())];
    if let Some(extra) = case["env"].as_object() {
        for (key, value) in extra {
            pairs.push((key.clone(), value.as_str().unwrap().replace("$HOME", home)));
        }
    }
    Env::from_pairs(pairs)
}

fn expected_revocations(expect: &Value) -> auth::Revocations {
    let map = |records: &Value| -> HashMap<String, f64> { records.as_object().unwrap().iter().map(|(key, value)| (key.clone(), value.as_f64().unwrap())).collect() };
    auth::Revocations { sessions: map(&expect["ok"]["sessions"]), users: map(&expect["ok"]["users"]) }
}

#[test]
fn 벡터가_ts와_같은_답을_낸다() {
    let vectors: Value = serde_json::from_str(VECTORS).unwrap();
    let cases = vectors["cases"].as_array().unwrap();
    assert!(cases.len() >= 50, "사례가 줄었다: {}", cases.len());
    let mut seen: HashMap<String, usize> = HashMap::new();
    for case in cases {
        let name = case["name"].as_str().unwrap();
        let op = case["op"].as_str().unwrap();
        *seen.entry(op.to_owned()).or_default() += 1;
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().to_str().unwrap().to_owned();
        materialize(dir.path(), case["layout"].as_array().unwrap());
        let env = env_for(&home, case);
        let expect = &case["expect"];
        let want_path = |expect: &Value| format!("{home}/{}", expect.as_str().unwrap());
        match op {
            "pick" => {
                let args = &case["args"];
                let base = jangseung_guard::node_path::join(&[&home, args["base"].as_str().unwrap()]);
                let got = jangseung_guard::data_dir::pick(&base, args["rel"].as_str().unwrap(), args["dotted"].as_bool().unwrap());
                assert_eq!(got, want_path(expect), "{name}");
            }
            "localTokenPath" => assert_eq!(auth::local_token_path(&env).unwrap().to_str().unwrap(), want_path(expect), "{name}"),
            "authStateDir" => assert_eq!(auth::state_dir(&env).unwrap().to_str().unwrap(), want_path(expect), "{name}"),
            "sessionsRoot" => assert_eq!(serve::sessions_root(&env).unwrap().to_str().unwrap(), want_path(expect), "{name}"),
            "usageDir" => assert_eq!(terminal_prompt::usage_dir(&env).unwrap().to_str().unwrap(), want_path(expect), "{name}"),
            "revocations" => {
                let result = auth::file_loader(&env)();
                if expect == "error" {
                    assert!(result.is_err(), "{name}: 닫혀야 한다: {result:?}");
                } else {
                    assert_eq!(result.unwrap_or_else(|error| panic!("{name}: {error:?}")), expected_revocations(expect), "{name}");
                }
            }
            other => panic!("모르는 op: {other}"),
        }
    }
    for op in ["pick", "localTokenPath", "authStateDir", "sessionsRoot", "usageDir", "revocations"] {
        assert!(seen.get(op).copied().unwrap_or(0) > 0, "{op} 사례가 없다");
    }
}
