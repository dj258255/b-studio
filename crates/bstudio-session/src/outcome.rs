//! 세션 터미널의 닫기가 쓰는 끝 상태(`FinishedStatus`)와 닫을 때 할 일(`Action`).
//! 옛 채팅식 요청 실행(`execute`)의 끝 결정·단계 순서(ADR-208, 4f B3b)는 채팅 경로와 함께 지웠다(#1493). 터미널의 닫기 판정은 `terminal`·`close`가 한다.

/// `run_finished`의 상태
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FinishedStatus {
    Done,
    Failed,
    AwaitingInput,
    Error,
    Cancelled,
}

impl FinishedStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Done => "done",
            Self::Failed => "failed",
            Self::AwaitingInput => "awaiting_input",
            Self::Error => "error",
            Self::Cancelled => "cancelled",
        }
    }
}

/// 결과가 나온 뒤에 할 일
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Action {
    None,
    /// 지문을 견줘 체크포인트를 저장한다(지문이 다르면 되돌린다)
    Save,
    /// 마지막 체크포인트로 되돌리고 서비스를 다시 띄운다
    Revert,
    /// 켜지 않은 세션: 작업 복사본만 되돌린다
    RevertHostOnly,
    /// 샌드박스 쪽 실패라 되돌리지 않고 체크포인트도 남기지 않았다는 알림(ADR-131)
    NoticePlatform,
    /// 샌드박스가 켜지지 않아 바뀐 파일이 그대로 남았다는 알림
    NoticeKept,
}

impl Action {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Save => "save",
            Self::Revert => "revert",
            Self::RevertHostOnly => "revert_host_only",
            Self::NoticePlatform => "notice_platform",
            Self::NoticeKept => "notice_kept",
        }
    }
}
