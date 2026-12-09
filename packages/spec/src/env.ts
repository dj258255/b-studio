/**
 * 환경 변수 이름 바꾸기(이름 바꾸기 6단계): `B_STUDIO_*`를 `JANGSEUNG_*`로 바꾸되 옛 이름도 한동안 읽는다.
 * 환경 변수를 읽는 자리는 모두 이 파일의 `readEnv`를 거친다. 옛 이름을 아는 자리는 여기뿐이다
 * (자식 환경을 걷어 내는 거부 목록의 `isOwnEnvName`, 접두사로 모으는 자리의 `ENV_PREFIXES` 포함).
 */

/** 새 접두사 */
export const ENV_PREFIX = 'JANGSEUNG_';
/** 옛 접두사. 한동안 읽기만 한다 */
export const LEGACY_ENV_PREFIX = 'B_STUDIO_';
/** 두 접두사. 접두사로 환경 변수를 모으거나 걷는 자리가 쓴다 */
export const ENV_PREFIXES: readonly string[] = [ENV_PREFIX, LEGACY_ENV_PREFIX];

/** 새 이름(`JANGSEUNG_X`)에 대응하는 옛 이름(`B_STUDIO_X`). 새 접두사로 시작하지 않으면 undefined */
export function legacyEnvName(name: string): string | undefined {
  return name.startsWith(ENV_PREFIX) ? LEGACY_ENV_PREFIX + name.slice(ENV_PREFIX.length) : undefined;
}

/** 이 이름이 제품 내부 변수인가(새 접두사든 옛 접두사든). 자식 환경에서 걷어 내는 거부 목록은 이것으로 거른다 */
export function isOwnEnvName(name: string): boolean {
  return name.startsWith(ENV_PREFIX) || name.startsWith(LEGACY_ENV_PREFIX);
}

/**
 * 환경 변수 하나를 읽는다. `name`은 새 이름(`JANGSEUNG_X`)이고, 없으면(undefined) 옛 이름(`B_STUDIO_X`)을 읽는다.
 * 새 이름이 있으면 빈 문자열이어도 새 이름이 이긴다("없음"의 뜻은 부르는 쪽이 정한다. 여기서는 undefined만 없음이다).
 */
export function readEnv(env: Readonly<Record<string, string | undefined>>, name: string): string | undefined {
  const value = env[name];
  if (value !== undefined) return value;
  const legacy = legacyEnvName(name);
  return legacy === undefined ? undefined : env[legacy];
}

/** `process.env`에서 읽는다 */
export function readProcessEnv(name: string): string | undefined {
  return readEnv(process.env, name);
}
