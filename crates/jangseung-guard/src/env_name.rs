//! 환경 변수 이름 바꾸기(이름 바꾸기 6단계): `B_STUDIO_*`를 `JANGSEUNG_*`로 바꾸되 옛 이름도 한동안 읽는다.
//! Rust에서 환경 변수를 읽는 자리는 모두 여기의 조회 함수(또는 이를 쓰는 `Env::get`)를 거친다.
//! 옛 이름을 아는 자리는 이 파일과, 거부 목록(`is_own_env_name`)뿐이다. TS 쪽 짝은 `packages/spec/src/env.ts`다.

/// 새 접두사
pub const ENV_PREFIX: &str = "JANGSEUNG_";
/// 옛 접두사. 한동안 읽기만 한다
pub const LEGACY_ENV_PREFIX: &str = "B_STUDIO_";

/// 새 이름(`JANGSEUNG_X`)에 대응하는 옛 이름(`B_STUDIO_X`). 새 접두사로 시작하지 않으면 None
pub fn legacy_env_name(name: &str) -> Option<String> {
    name.strip_prefix(ENV_PREFIX).map(|rest| format!("{LEGACY_ENV_PREFIX}{rest}"))
}

/// 이 이름이 제품 내부 변수인가(새 접두사든 옛 접두사든). 자식 환경에서 걷어 내거나 사용자가 넘기려는 이름을 거절하는 거부 목록이 쓴다
pub fn is_own_env_name(name: &str) -> bool {
    name.starts_with(ENV_PREFIX) || name.starts_with(LEGACY_ENV_PREFIX)
}

/// `name`(새 이름)을 `get`으로 찾고, 없으면(None) 옛 이름으로 찾는다. 새 이름이 있으면 빈 문자열이어도 새 이름이 이긴다
pub fn lookup_env<T>(name: &str, get: impl Fn(&str) -> Option<T>) -> Option<T> {
    get(name).or_else(|| legacy_env_name(name).and_then(|legacy| get(&legacy)))
}

/// (이름, 값) 쌍 목록에서 찾는다. 같은 이름이 여러 번 있으면 처음 것이다
pub fn lookup_env_pairs<'a>(pairs: &'a [(String, String)], name: &str) -> Option<&'a str> {
    lookup_env(name, |wanted| pairs.iter().find(|(key, _)| key == wanted).map(|(_, value)| value.as_str()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pairs(items: &[(&str, &str)]) -> Vec<(String, String)> {
        items.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect()
    }

    #[test]
    fn new_name_only() {
        assert_eq!(lookup_env_pairs(&pairs(&[("JANGSEUNG_MODE", "codex")]), "JANGSEUNG_MODE"), Some("codex"));
    }

    #[test]
    fn legacy_name_only() {
        assert_eq!(lookup_env_pairs(&pairs(&[("B_STUDIO_MODE", "api")]), "JANGSEUNG_MODE"), Some("api"));
    }

    #[test]
    fn both_names_new_wins() {
        assert_eq!(lookup_env_pairs(&pairs(&[("B_STUDIO_MODE", "api"), ("JANGSEUNG_MODE", "codex")]), "JANGSEUNG_MODE"), Some("codex"));
        assert_eq!(lookup_env_pairs(&pairs(&[("B_STUDIO_MODE", "api"), ("JANGSEUNG_MODE", "")]), "JANGSEUNG_MODE"), Some(""));
    }

    #[test]
    fn neither_and_non_prefixed() {
        assert_eq!(lookup_env_pairs(&pairs(&[]), "JANGSEUNG_MODE"), None);
        assert_eq!(lookup_env_pairs(&pairs(&[("HOME", "/h")]), "HOME"), Some("/h"));
        assert_eq!(legacy_env_name("HOME"), None);
    }

    #[test]
    fn own_names_cover_both_prefixes() {
        assert!(is_own_env_name("JANGSEUNG_AUTH_SECRET"));
        assert!(is_own_env_name("B_STUDIO_AUTH_SECRET"));
        assert!(!is_own_env_name("HOME"));
    }
}
