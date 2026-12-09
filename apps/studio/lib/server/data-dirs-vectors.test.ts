import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authStateDir, readRevocations } from './auth-state';
import { localTokenPath } from './local-token';
import { sessionsRoot } from './sessions-root';
import { usageStateDir } from './usage-state';

/**
 * 데이터 자리 고르기·무효화 기록 합치기의 TS·Rust 차등 벡터(이름 바꾸기 7단계, #1746). 같은 벡터 파일
 * (`crates/jangseung-server/tests/vectors/data-dirs-vectors.json`)을 Rust 시험(`crates/jangseung-server/tests/data_dirs_vectors.rs`)도 읽는다.
 * 같은 사례를 임시 HOME에 만들어 두 쪽이 같은 답을 내야 한다. 이 기계의 실제 `~/.cache`·`~/.config`는 읽지도 쓰지도 않는다(HOME을 임시 폴더로 바꾼다).
 * `pick` 사례(자리를 고르는 함수 자체)는 `packages/spec/src/data-dirs-vectors.test.ts`가 본다
 */
interface Entry {
  path: string;
  kind: 'dir' | 'file' | 'symlink';
  text?: string;
  target?: string;
}
interface Case {
  name: string;
  op: string;
  layout: Entry[];
  env?: Record<string, string>;
  expect: string | { ok: { sessions: Record<string, number>; users: Record<string, number> } };
}

const vectors = JSON.parse(readFileSync(new URL('../../../../crates/jangseung-server/tests/vectors/data-dirs-vectors.json', import.meta.url), 'utf8')) as { cases: Case[] };
const roots: string[] = [];
beforeEach(() => {
  for (const name of ['JANGSEUNG_AUTH_STATE_DIR', 'B_STUDIO_AUTH_STATE_DIR', 'JANGSEUNG_SESSIONS_DIR', 'B_STUDIO_SESSIONS_DIR', 'JANGSEUNG_USAGE_DIR', 'B_STUDIO_USAGE_DIR', 'JANGSEUNG_LOCAL_TOKEN_FILE', 'B_STUDIO_LOCAL_TOKEN_FILE']) vi.stubEnv(name, undefined as unknown as string);
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeHome(layout: Entry[]): string {
  const home = mkdtempSync(path.join(tmpdir(), 'jangseung-data-dirs-'));
  roots.push(home);
  for (const entry of layout) {
    const target = path.join(home, entry.path);
    if (entry.kind === 'dir') mkdirSync(target, { recursive: true });
    else {
      mkdirSync(path.dirname(target), { recursive: true });
      if (entry.kind === 'file') writeFileSync(target, entry.text ?? '');
      else symlinkSync(entry.target!, target);
    }
  }
  return home;
}

function envFor(home: string, extra: Record<string, string> = {}): Record<string, string> {
  return Object.fromEntries(Object.entries(extra).map(([key, value]) => [key, value.replaceAll('$HOME', home)]));
}

function setProcessEnv(home: string, extra: Record<string, string>): void {
  vi.stubEnv('HOME', home);
  for (const [key, value] of Object.entries(envFor(home, extra))) vi.stubEnv(key, value);
}

describe('서버 자리 고르기 벡터(Rust와 같은 사례)', () => {
  const ops: Record<string, (home: string, extra: Record<string, string>) => string> = {
    localTokenPath: (home, extra) => localTokenPath({ HOME: home, ...envFor(home, extra) }),
    authStateDir: (home, extra) => (setProcessEnv(home, extra), authStateDir()),
    sessionsRoot: (home, extra) => (setProcessEnv(home, extra), sessionsRoot()),
    usageDir: (home, extra) => (setProcessEnv(home, extra), usageStateDir()),
  };
  for (const testCase of vectors.cases.filter((item) => item.op in ops)) {
    it(testCase.name, () => {
      const home = makeHome(testCase.layout);
      expect(ops[testCase.op]!(home, testCase.env ?? {})).toBe(path.join(home, testCase.expect as string));
    });
  }
});

describe('무효화 기록 합치기 벡터(Rust와 같은 사례)', () => {
  for (const testCase of vectors.cases.filter((item) => item.op === 'revocations')) {
    it(testCase.name, () => {
      const home = makeHome(testCase.layout);
      setProcessEnv(home, testCase.env ?? {});
      const expected = testCase.expect;
      if (typeof expected === 'string') {
        expect(expected).toBe('error');
        expect(() => readRevocations()).toThrow();
      } else {
        expect(readRevocations()).toEqual(expected.ok);
      }
    });
  }
});
