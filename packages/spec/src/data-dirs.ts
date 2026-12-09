/**
 * 사용자 기기의 데이터 자리 이름 바꾸기(이름 바꾸기 7단계, #1746): `~/.cache/b-studio/…`·`~/.config/b-studio/…`·`~/.b-studio/…`를
 * `jangseung`으로 바꾸되 옛 자리도 계속 쓴다. 데이터 자리를 정하는 곳은 모두 이 파일의 `pickDataPath`를 거친다
 * (Rust는 `jangseung_guard::data_dir`. 두 쪽이 같은 답을 내는지는 `crates/jangseung-server/tests/vectors/data-dirs-vectors.json`을 함께 읽는 시험이 본다).
 *
 * 규칙: 자리마다(하위 폴더나 파일 하나마다) 따로 고른다. 새 자리가 있으면 새 자리, 없고 옛 자리가 있으면 옛 자리, 둘 다 없으면 새 자리.
 * 최상위 폴더 하나로 고르지 않는다: 무관한 기능이 새 폴더를 먼저 만들었다고 옛 폴더의 무효화 기록·토큰을 버리면 안 된다.
 * "있다"는 lstat 기준이다. 링크는 끊어졌어도 있는 것으로 보고 링크 너머를 따라가 판정하지 않는다. 옮기거나 복사하거나 지우지 않는다.
 * 없는지 아닌지 알 수 없는 오류(권한 등)는 있는 것으로 센다: 그 자리를 골라 읽기·쓰기가 그 오류로 드러나게 한다.
 */
import { lstatSync } from 'node:fs';
import path from 'node:path';

/** 새 이름 */
export const DATA_NAME = 'jangseung';
/** 옛 이름. 한동안 읽기만 하는 자리가 아니라 새 자리가 없을 때 그대로 쓰는 자리다 */
export const LEGACY_DATA_NAME = 'b-studio';

/** 이 자리가 있는가(lstat). 없음(ENOENT·ENOTDIR)이 아닌 오류는 있는 것으로 센다 */
export function dataPathPresent(target: string): boolean {
  try {
    lstatSync(target);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return !(code === 'ENOENT' || code === 'ENOTDIR');
  }
}

/** 새 자리와 옛 자리의 후보. `dotted`면 이름 앞에 점이 붙는다(`~/.jangseung`·`~/.b-studio`) */
export function dataPathCandidates(base: string, rel: string, dotted = false): { next: string; legacy: string } {
  const prefix = dotted ? '.' : '';
  return { next: path.join(base, prefix + DATA_NAME, rel), legacy: path.join(base, prefix + LEGACY_DATA_NAME, rel) };
}

/** `base` 아래 `rel` 자리(하위 폴더나 파일 하나)의 새 자리와 옛 자리 중 쓸 쪽. 위 규칙 */
export function pickDataPath(base: string, rel: string, dotted = false): string {
  const { next, legacy } = dataPathCandidates(base, rel, dotted);
  if (dataPathPresent(next)) return next;
  if (dataPathPresent(legacy)) return legacy;
  return next;
}

/** `$HOME/.cache` 아래 */
export function pickCachePath(home: string, rel: string): string {
  return pickDataPath(path.join(home, '.cache'), rel);
}

/**
 * 이미 새 이름 폴더(`<base>/jangseung`)로 정한 `dir` 안의 `rel` 자리. `dir`의 이름이 새 이름이면 옆의 옛 폴더(`<base>/b-studio`)도 보고
 * `pickDataPath(<base>, rel)`로 자리마다 고른다. 다른 이름의 폴더(시험의 임시 폴더, 환경 변수로 준 폴더)면 그 안의 자리 그대로다.
 * 폴더 하나를 `dir`로 돌려 쓰는 설정 폴더(desk 설정·배치·쓰던 글·의견·그림·원격 쿠키)가 파일마다 따로 고르는 데 쓴다
 */
export function pickDataPathIn(dir: string, rel: string): string {
  const resolved = path.resolve(dir);
  if (path.basename(resolved) !== DATA_NAME) return path.join(dir, rel);
  return pickDataPath(path.dirname(resolved), rel);
}
