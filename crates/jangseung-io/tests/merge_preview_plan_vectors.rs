//! 병합 미리보기 계획(`jangseung_io::merge_preview_plan`, H6d-3b, ADR-323)의 차등 시험. 진짜 TS(`previewAfterCheckpoint`·`MergePreviewBook`·`plainText`·`forgetPeer`)가 낸 값
//! (`vectors/merge-preview-plan-vectors.json`, 생성기 `vectors/gen-merge-preview-plan-vectors.ts`)과 Rust의 값을 견준다.
//! 글 정리는 규칙 목록을 베끼지 않고 **모든 코드 포인트**에 돌려 본 결과(`?`로 바뀌는 구간 목록)와 견준다.
//! 재생은 가짜다(진짜 git 재생은 `merge_preview.rs`의 시험이 한다). 파일·git·docker·3000번 포트를 쓰지 않는다. 기계에 달린 값은 없다.

use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex};

use jangseung_io::merge_preview::{MergePreview, Side};
use jangseung_io::merge_preview_plan::{forget_peer, plain_text, preview_after_checkpoint, Alternatives, BoxFut, Book, Entry, Head, Limiter, PreviewInput, PreviewParty, Replay, ReplayResult, CONCURRENCY, PEER_LIMIT};
use serde_json::{json, Value};

const VECTORS: &str = include_str!("vectors/merge-preview-plan-vectors.json");

fn vectors() -> Value {
    serde_json::from_str(VECTORS).unwrap()
}

fn result_of(value: &Value) -> ReplayResult {
    match value["kind"].as_str().unwrap() {
        "clean" => MergePreview::Clean,
        "conflict" => MergePreview::Conflict { files: value["files"].as_array().unwrap().iter().map(|file| file.as_str().unwrap().to_owned()).collect(), total: value["total"].as_u64().unwrap() as usize },
        "unknown" => MergePreview::Unknown { reason: value["reason"].as_str().unwrap().to_owned() },
        other => panic!("모르는 결과 {other}"),
    }
}

fn result_json(result: &ReplayResult) -> Value {
    match result {
        MergePreview::Clean => json!({ "kind": "clean" }),
        MergePreview::Conflict { files, total } => json!({ "kind": "conflict", "files": files, "total": total }),
        MergePreview::Unknown { reason } => json!({ "kind": "unknown", "reason": reason }),
    }
}

#[test]
fn 글_정리가_모든_코드_포인트에서_진짜_ts와_같다() {
    let vectors = vectors();
    let expected: Vec<(u32, u32)> = vectors["plainRanges"].as_array().unwrap().iter().map(|range| (range[0].as_u64().unwrap() as u32, range[1].as_u64().unwrap() as u32)).collect();
    assert!(!expected.is_empty());
    let mut got: Vec<(u32, u32)> = Vec::new();
    let mut open: Option<u32> = None;
    let mut last = 0u32;
    for cp in 0..=0x10FFFFu32 {
        let Some(c) = char::from_u32(cp) else {
            if let Some(start) = open.take() {
                got.push((start, last));
            }
            continue;
        };
        let out = plain_text(&c.to_string());
        let replaced = out == "?" && c != '?';
        assert!(replaced || out == c.to_string(), "U+{cp:04X}: 바꾸지도 그대로 두지도 않았습니다 {out:?}");
        match (replaced, open) {
            (true, None) => open = Some(cp),
            (false, Some(start)) => {
                got.push((start, cp - 1));
                open = None;
            }
            _ => {}
        }
        last = cp;
    }
    if let Some(start) = open {
        got.push((start, last));
    }
    assert_eq!(got, expected);
}

#[test]
fn 글_자르기와_섞인_글이_진짜_ts와_같다() {
    let vectors = vectors();
    let cases = vectors["plain"].as_array().unwrap();
    assert!(cases.len() >= 20, "벡터가 비었습니다");
    for case in cases {
        let input = case["input"].as_str().unwrap();
        assert_eq!(plain_text(input), case["expected"].as_str().unwrap(), "사례 {}", case["name"]);
    }
}

#[test]
fn 쌍_키가_진짜_ts와_같다() {
    for case in vectors()["pairKeys"].as_array().unwrap() {
        assert_eq!(Book::pair_key(case["a"].as_str().unwrap(), case["b"].as_str().unwrap()), case["expected"].as_str().unwrap(), "{case}");
    }
}

#[test]
fn 기억과_알림_기록의_상한이_진짜_ts와_같다() {
    let vectors = vectors();
    let ops = vectors["book"]["ops"].as_array().unwrap();
    let expected = vectors["book"]["expected"].as_array().unwrap();
    assert!(ops.len() > 5000);
    let book = Book::new();
    for (index, op) in ops.iter().enumerate() {
        let key = op["key"].as_str().unwrap();
        let got = match op["op"].as_str().unwrap() {
            "remember" => {
                book.remember(key, &result_of(&op["result"]));
                Value::Null
            }
            "result" => book.result(key).map_or(Value::Null, |result| result_json(&result)),
            "tell" => json!(book.tell(key)),
            other => panic!("{other}"),
        };
        assert_eq!(got, expected[index], "단계 {index} {op}");
    }
}

// ── 시나리오 ─────────────────────────────────────────────────────────

struct PartyState {
    alive: bool,
    head: Option<Head>,
    entries: Vec<Entry>,
}

#[derive(Default)]
struct World {
    parties: Mutex<BTreeMap<String, PartyState>>,
    notices: Mutex<Vec<(String, String)>>,
    writes: Mutex<BTreeMap<String, usize>>,
    calls: Mutex<Vec<Vec<String>>>,
}

struct Fake {
    id: String,
    project_id: String,
    owner: Option<String>,
    label: Option<String>,
    git_dir: String,
    world: Arc<World>,
}

impl Fake {
    fn with<T>(&self, read: impl FnOnce(&mut PartyState) -> T) -> T {
        read(self.world.parties.lock().unwrap().get_mut(&self.id).unwrap())
    }
}

impl PreviewParty for Fake {
    fn id(&self) -> &str {
        &self.id
    }
    fn project_id(&self) -> Option<&str> {
        Some(&self.project_id)
    }
    fn owner(&self) -> Option<&str> {
        self.owner.as_deref()
    }
    fn label(&self) -> Option<&str> {
        self.label.as_deref()
    }
    fn git_dir(&self) -> &str {
        &self.git_dir
    }
    fn head(&self) -> Option<Head> {
        self.with(|state| state.head.clone())
    }
    fn alive(&self) -> bool {
        self.with(|state| state.alive)
    }
    fn entries(&self) -> Vec<Entry> {
        self.with(|state| state.entries.clone())
    }
    fn set_entries(&self, entries: Vec<Entry>) {
        *self.world.writes.lock().unwrap().entry(self.id.clone()).or_default() += 1;
        self.with(|state| state.entries = entries);
    }
    fn notice(&self, text: &str) {
        self.world.notices.lock().unwrap().push((self.id.clone(), text.to_owned()));
    }
}

struct FakeReplay {
    world: Arc<World>,
    table: Mutex<HashMap<String, ReplayResult>>,
    effects: HashMap<String, Vec<Value>>,
}

impl Replay for FakeReplay {
    fn replay<'a>(&'a self, a: Side<'a>, b: Side<'a>) -> BoxFut<'a, ReplayResult> {
        Box::pin(async move {
            let key = format!("{}|{}", a.head, b.head);
            self.world.calls.lock().unwrap().push(vec![a.git_dir.to_owned(), a.head.to_owned(), b.git_dir.to_owned(), b.head.to_owned()]);
            for effect in self.effects.get(&key).into_iter().flatten() {
                let mut parties = self.world.parties.lock().unwrap();
                let target = parties.get_mut(effect["id"].as_str().unwrap()).unwrap();
                match effect["op"].as_str().unwrap() {
                    "kill" => target.alive = false,
                    "head" => target.head = Some(Head { sha: effect["sha"].as_str().unwrap().to_owned(), at: effect["at"].as_str().unwrap().to_owned() }),
                    other => panic!("{other}"),
                }
            }
            self.table.lock().unwrap().get(&key).cloned().unwrap_or_else(|| MergePreview::Unknown { reason: format!("시험 재생 결과가 없습니다: {key}") })
        })
    }
}

fn pairs(value: Option<&Value>) -> Vec<(String, String)> {
    value.and_then(Value::as_array).map(|list| list.iter().map(|pair| (pair[0].as_str().unwrap().to_owned(), pair[1].as_str().unwrap().to_owned())).collect()).unwrap_or_default()
}

fn has_pair(list: &[(String, String)], a: &str, b: &str) -> bool {
    list.iter().any(|(x, y)| (x == a && y == b) || (x == b && y == a))
}

#[tokio::test]
async fn 시나리오가_진짜_ts와_같다() {
    let vectors = vectors();
    let now = vectors["now"].as_str().unwrap().to_owned();
    let scenarios = vectors["scenarios"].as_array().unwrap();
    assert!(scenarios.len() >= 25, "벡터가 비었습니다");
    for scenario in scenarios {
        let name = scenario["name"].as_str().unwrap();
        let world = Arc::new(World::default());
        let mut fakes: Vec<Arc<dyn PreviewParty>> = Vec::new();
        for spec in scenario["parties"].as_array().unwrap() {
            let id = spec["id"].as_str().unwrap().to_owned();
            let head = spec.get("head").map(|head| Head { sha: head["sha"].as_str().unwrap().to_owned(), at: head["at"].as_str().unwrap().to_owned() });
            let entries = spec.get("entries").and_then(Value::as_array).map(|list| list.iter().map(|entry| Entry::from_json(entry).unwrap_or_else(|| panic!("{name}: 항목을 읽지 못했습니다 {entry}"))).collect()).unwrap_or_default();
            world.parties.lock().unwrap().insert(id.clone(), PartyState { alive: spec.get("alive").and_then(Value::as_bool).unwrap_or(true), head, entries });
            fakes.push(Arc::new(Fake {
                git_dir: format!("/git/{id}"),
                id,
                project_id: spec["projectId"].as_str().unwrap().to_owned(),
                owner: spec.get("owner").and_then(Value::as_str).filter(|owner| !owner.is_empty()).map(str::to_owned),
                label: spec.get("label").and_then(Value::as_str).filter(|label| !label.is_empty()).map(str::to_owned),
                world: world.clone(),
            }));
        }
        let replay = FakeReplay {
            world: world.clone(),
            table: Mutex::new(scenario.get("replays").and_then(Value::as_object).map(|map| map.iter().map(|(key, value)| (key.clone(), result_of(value))).collect()).unwrap_or_default()),
            effects: scenario.get("effects").and_then(Value::as_object).map(|map| map.iter().map(|(key, value)| (key.clone(), value.as_array().unwrap().clone())).collect()).unwrap_or_default(),
        };
        let alternatives = pairs(scenario.get("alternatives"));
        let throwing = pairs(scenario.get("alternativesThrow"));
        let lookup = move |a: &str, b: &str| -> Result<bool, String> {
            if has_pair(&throwing, a, b) {
                return Err("조회 실패".to_owned());
            }
            Ok(has_pair(&alternatives, a, b))
        };
        let has_lookup = scenario.get("alternatives").is_some() || scenario.get("alternativesThrow").is_some();
        let book = Book::new();
        let limiter = Limiter::new(CONCURRENCY);
        let limit = scenario.get("limit").and_then(Value::as_u64).map_or(PEER_LIMIT, |limit| limit as usize);
        for (step_index, step) in scenario["steps"].as_array().unwrap().iter().enumerate() {
            match step["op"].as_str().unwrap() {
                "preview" => {
                    let me = fakes.iter().find(|party| party.id() == step["me"].as_str().unwrap()).unwrap().clone();
                    let step_now = step.get("now").and_then(Value::as_str).unwrap_or(&now).to_owned();
                    let now_fn = move || step_now.clone();
                    let alternatives: Alternatives<'_> = if has_lookup { Some(&lookup) } else { None };
                    preview_after_checkpoint(PreviewInput { me: me.as_ref(), all: &fakes, book: &book, replay: &replay, limit, now: &now_fn, limiter: &limiter, alternatives }).await;
                }
                "head" => world.parties.lock().unwrap().get_mut(step["id"].as_str().unwrap()).unwrap().head = Some(Head { sha: step["sha"].as_str().unwrap().to_owned(), at: step["at"].as_str().unwrap().to_owned() }),
                "noHead" => world.parties.lock().unwrap().get_mut(step["id"].as_str().unwrap()).unwrap().head = None,
                "kill" => world.parties.lock().unwrap().get_mut(step["id"].as_str().unwrap()).unwrap().alive = false,
                "replay" => {
                    replay.table.lock().unwrap().insert(step["key"].as_str().unwrap().to_owned(), result_of(&step["result"]));
                }
                "forget" => forget_peer(&fakes, step["id"].as_str().unwrap()),
                other => panic!("{other}"),
            }
            let expected = &scenario["expected"][step_index];
            let at = format!("사례 {name} 단계 {step_index}");
            let calls: Vec<Value> = std::mem::take(&mut *world.calls.lock().unwrap()).into_iter().map(|call| json!(call)).collect();
            assert_eq!(Value::Array(calls), expected["replayCalls"], "재생 호출, {at}");
            let notices: Vec<Value> = std::mem::take(&mut *world.notices.lock().unwrap()).into_iter().map(|(party, text)| json!({ "party": party, "text": text })).collect();
            assert_eq!(Value::Array(notices), expected["notices"], "알림, {at}");
            let writes = std::mem::take(&mut *world.writes.lock().unwrap());
            let expected_writes: BTreeMap<String, usize> = expected["entriesWrites"].as_object().unwrap().iter().map(|(key, value)| (key.clone(), value.as_u64().unwrap() as usize)).collect();
            assert_eq!(writes, expected_writes, "항목을 쓴 횟수, {at}");
            // 키 순서까지 같아야 하므로 글로 견준다
            let entries: BTreeMap<String, String> = world.parties.lock().unwrap().iter().map(|(id, state)| (id.clone(), Value::Array(state.entries.iter().map(Entry::to_json).collect()).to_string())).collect();
            let expected_entries: BTreeMap<String, String> = expected["entries"].as_object().unwrap().iter().map(|(id, list)| (id.clone(), list.to_string())).collect();
            assert_eq!(entries, expected_entries, "항목, {at}");
        }
    }
}
