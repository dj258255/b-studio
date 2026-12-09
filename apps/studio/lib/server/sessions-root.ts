import { homedir } from 'node:os';
import path from 'node:path';
import { pickCachePath } from '@jangseung/spec/data-dirs';
import { readEnv } from '@jangseung/spec/env';

/**
 * 세션 저장 폴더. 환경 변수(`JANGSEUNG_SESSIONS_DIR`)로 직접 준 값이 있으면 그것, 아니면 `~/.cache/{jangseung|b-studio}/sessions`를
 * 자리 고르기 규칙(이름 바꾸기 7단계)으로 고른다: 새 자리가 있으면 새 자리, 없고 옛 자리가 있으면 옛 자리, 둘 다 없으면 새 자리.
 * Rust `engine::serve::sessions_root`와 같은 답을 낸다(`crates/jangseung-server/tests/vectors/data-dirs-vectors.json`)
 */
export function sessionsRoot(): string {
  return path.resolve(readEnv(process.env, 'JANGSEUNG_SESSIONS_DIR') ?? pickCachePath(homedir(), 'sessions'));
}
