//! 사용자 기기의 데이터 자리 고르기(이름 바꾸기 7단계, #1746). TS `packages/spec/src/data-dirs.ts`의 `pickDataPath`와 같은 답을 낸다.
//!
//! `~/.cache/b-studio/…`·`~/.config/b-studio/…`·`~/.b-studio/…`를 `jangseung`으로 바꾸되 옛 자리도 계속 쓴다.
//! 자리마다(하위 폴더나 파일 하나마다) 따로 고른다: 새 자리가 있으면 새 자리, 없고 옛 자리가 있으면 옛 자리, 둘 다 없으면 새 자리.
//! 최상위 폴더 하나로 고르지 않는다(무관한 기능이 새 폴더를 먼저 만들었다고 옛 폴더의 무효화 기록·토큰을 버리면 안 된다).
//! "있다"는 lstat 기준이다. 링크는 끊어졌어도 있는 것으로 보고 링크 너머를 따라가 판정하지 않는다. 옮기거나 복사하거나 지우지 않는다.
//! 없는지 아닌지 알 수 없는 오류(권한 등)는 있는 것으로 센다: 그 자리를 골라 읽기·쓰기가 그 오류로 드러나게 한다.
//! 두 쪽이 같은 답을 내는지는 `crates/jangseung-server/tests/vectors/data-dirs-vectors.json`을 함께 읽는 시험이 본다.

use crate::node_path;

/// 새 이름
pub const DATA_NAME: &str = "jangseung";
/// 옛 이름
pub const LEGACY_DATA_NAME: &str = "b-studio";

/// 이 자리가 있는가(lstat). 없음(ENOENT·ENOTDIR)이 아닌 오류는 있는 것으로 센다
pub fn present(target: &str) -> bool {
    match std::fs::symlink_metadata(target) {
        Ok(_) => true,
        Err(error) => !matches!(error.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory),
    }
}

/// 새 자리와 옛 자리의 후보. `dotted`면 이름 앞에 점이 붙는다(`~/.jangseung`·`~/.b-studio`)
pub fn candidates(base: &str, rel: &str, dotted: bool) -> (String, String) {
    let prefix = if dotted { "." } else { "" };
    (node_path::join(&[base, &format!("{prefix}{DATA_NAME}"), rel]), node_path::join(&[base, &format!("{prefix}{LEGACY_DATA_NAME}"), rel]))
}

/// `base` 아래 `rel` 자리의 새 자리와 옛 자리 중 쓸 쪽
pub fn pick(base: &str, rel: &str, dotted: bool) -> String {
    let (next, legacy) = candidates(base, rel, dotted);
    if present(&next) {
        return next;
    }
    if present(&legacy) {
        return legacy;
    }
    next
}

/// `$HOME/.cache` 아래. 홈이 빈 문자열이면 상대 경로(`.cache/…`)다(Node의 `path.join('', '.cache')`와 같다)
pub fn pick_cache(home: &str, rel: &str) -> String {
    pick(&node_path::join(&[home, ".cache"]), rel, false)
}
