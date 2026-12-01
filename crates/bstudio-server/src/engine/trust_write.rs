//! (시험 먼저: 형태만 있는 뼈대. 구현은 다음 커밋에서 채운다)
use std::path::Path;

use bstudio_guard::js_json::JsValue;

use crate::auth::Env;

pub struct Options<'a> {
    pub max_attempts: usize,
    pub before_commit: Option<&'a dyn Fn()>,
    pub temp_suffix: Option<&'a str>,
}

impl Default for Options<'_> {
    fn default() -> Self {
        Options { max_attempts: 5, before_commit: None, temp_suffix: None }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Undo {
    pub key: String,
    pub before: Option<JsValue>,
    pub after: JsValue,
}

#[derive(Debug, Clone, PartialEq)]
pub enum TrustWrite {
    Done { changed: bool, undo: Vec<Undo> },
    Refused { reason: String, missing: bool },
    Unknown { reason: String },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SourceTrust {
    Trusted,
    NotTrusted { reason: String, missing: bool, not_trusted: bool },
    Unknown { reason: String },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ExecSurface {
    Same,
    Changed(String),
    Unreadable(String),
    Unknown(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TerminalGate {
    pub terminal_allowed: bool,
    pub mode_host: bool,
    pub cli_is_claude: bool,
    pub self_agent: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Account {
    Default,
    ConfigDir(String),
    Failed(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FolderTrustState {
    Recorded,
    NotRecorded { reason: String },
}

pub struct RecordRequest<'a> {
    pub env: &'a Env,
    pub sessions_root: &'a str,
    pub gate: TerminalGate,
    pub seeded: bool,
    pub account: Account,
    pub pairs: &'a [(String, String)],
}

#[derive(Debug, Clone, PartialEq)]
pub struct RecordOutcome {
    pub folder_trust: Option<FolderTrustState>,
    pub notice: Option<String>,
    pub undo: Vec<Undo>,
    pub unknown: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ForgetOutcome {
    pub logs: Vec<String>,
    pub unknown: Option<String>,
}

pub fn terminal_gate(_terminal_allowed: bool, _mode_host: bool, _backend: &str, _experimental: bool, _model_proxy_ready: bool) -> TerminalGate {
    TerminalGate { terminal_allowed: false, mode_host: false, cli_is_claude: false, self_agent: false }
}

pub fn trust_session_folder(_file: &Path, _folder: &str, _sessions_root: &str, _options: &Options) -> TrustWrite {
    TrustWrite::Unknown { reason: "아직 없음".into() }
}

pub fn untrust_recorded(_file: &Path, _undo: &[Undo], _options: &Options) -> TrustWrite {
    TrustWrite::Unknown { reason: "아직 없음".into() }
}

pub fn source_folder_trusted(_file: &Path, _source_root: &str) -> SourceTrust {
    SourceTrust::Unknown { reason: "아직 없음".into() }
}

pub fn exec_surface_change(_work: &Path, _source: &Path) -> ExecSurface {
    ExecSurface::Unknown("아직 없음".into())
}

pub fn record_folder_trust(_request: &RecordRequest, _options: &Options) -> RecordOutcome {
    RecordOutcome { folder_trust: None, notice: None, undo: vec![], unknown: Some("아직 없음".into()) }
}

pub fn forget_folder_trust(_env: &Env, _account: &Account, _workspace_local: bool, _undo: &[Undo], _options: &Options) -> ForgetOutcome {
    ForgetOutcome { logs: vec![], unknown: Some("아직 없음".into()) }
}
