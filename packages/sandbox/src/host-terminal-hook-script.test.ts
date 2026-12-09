import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AGENT_HOOK_SCRIPT } from './docker/agent-terminal';

/**
 * 훅 스크립트 본문은 Rust 파일(`crates/jangseung-session/src/terminal/b-studio-hook.mjs`)이 한 곳에서 만든다(ADR-274, #1593). Rust 엔진은 그 파일을 `include_str!`로 관문 폴더에 쓰고,
 * 감시는 그 바이트로 "쓴 그대로인가"를 견준다. 이 TS 상수는 아직 템플릿 문자열로 남아 있어(컨테이너 방식과 Node 서버가 쓴다) 두 쪽이 같은 바이트인지 이 시험이 지킨다.
 * 실패하면 TS 상수를 고친 쪽이 아래 명령으로 Rust 파일을 다시 만든다(둘 중 어느 쪽이 맞는지 사람이 본 뒤).
 *
 *   pnpm exec tsx --tsconfig apps/studio/tsconfig.json -e "import {writeFileSync} from 'node:fs'; import {AGENT_HOOK_SCRIPT} from './packages/sandbox/src/docker/agent-terminal'; writeFileSync('crates/jangseung-session/src/terminal/b-studio-hook.mjs', AGENT_HOOK_SCRIPT)"
 */
const RUST_HOOK = path.resolve(import.meta.dirname, '../../../crates/jangseung-session/src/terminal/b-studio-hook.mjs');

describe('훅 스크립트 본문: Rust 파일과 TS 상수', () => {
  it('같은 바이트다', () => {
    expect(readFileSync(RUST_HOOK, 'utf8')).toBe(AGENT_HOOK_SCRIPT);
  });
});
