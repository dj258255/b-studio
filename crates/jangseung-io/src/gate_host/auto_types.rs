//! 자동 화면 확인(H6c-3b, ADR-318)이 효과 trait에 주고받는 값. 상한·숨긴 이름·링크 처리·판정은 호스트(`auto.rs`)가 한다. 효과는 읽기만 한다.
//!
//! 모든 경로는 프로젝트 루트 기준 상대 경로이고 `/`로 이은 글이다(루트 자신은 `"."`). **효과는 경로의 어느 조각도 링크를 따라가지 않아야 한다**:
//! 중간 조각이 링크면 `Err`(없음이 아닌 실패)로 돌려준다. 호스트는 효과가 따라갔는지 알 수 없으므로 이 약속을 믿고 "링크 너머는 읽지 않았다"고 적는다.

/// 경로가 가리키는 것의 종류(마지막 조각도 링크를 따라가지 않은 종류다)
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AutoNode {
    Missing,
    File,
    Dir,
    Link,
    /// 소켓·FIFO·장치 등
    Other,
}

/// 폴더의 직계 항목 하나. 이름은 파일 시스템이 저장한 그대로다(숨긴 이름도 걸러 돌려주지 않는다: 거르는 것은 호스트다)
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AutoDirEntry {
    pub name: String,
    pub kind: AutoNode,
}

/// 파일 하나를 읽은 결과. `Bytes`는 상한 안에서 끝까지 읽은 내용이다(읽는 동안 크기가 달라졌으면 `Irregular`)
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AutoFileRead {
    Bytes(Vec<u8>),
    Missing,
    /// 일반 파일이 아니거나(링크 포함) 상한보다 크거나 읽지 못한 이유(글)
    Irregular(String),
}
