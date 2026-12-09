import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { dataPathCandidates, pickCachePath, pickDataPath, pickDataPathIn } from './data-dirs';

/**
 * 데이터 자리 고르기의 TS·Rust 차등 벡터(이름 바꾸기 7단계, #1746). 같은 벡터 파일(`crates/jangseung-server/tests/vectors/data-dirs-vectors.json`)을
 * Rust 시험(`crates/jangseung-server/tests/data_dirs_vectors.rs`)도 읽는다. 둘 다 같은 사례를 임시 HOME에 만들어 같은 답을 내야 한다.
 * 이 파일은 `pick` 사례만 본다(자리를 고르는 함수 자체). 서버 쪽 함수(로컬 토큰·무효화 기록 등)는 `apps/studio/lib/server/data-dirs-vectors.test.ts`가 본다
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
  args?: { base: string; rel: string; dotted: boolean };
  expect: string;
}

const vectors = JSON.parse(readFileSync(new URL('../../../crates/jangseung-server/tests/vectors/data-dirs-vectors.json', import.meta.url), 'utf8')) as { cases: Case[] };
const roots: string[] = [];
afterEach(() => {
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

describe('pickDataPath 벡터(Rust와 같은 사례)', () => {
  for (const testCase of vectors.cases.filter((item) => item.op === 'pick')) {
    it(testCase.name, () => {
      const home = makeHome(testCase.layout);
      const { base, rel, dotted } = testCase.args!;
      expect(pickDataPath(path.join(home, base), rel, dotted)).toBe(path.join(home, testCase.expect));
    });
  }
});

describe('pickCachePath·pickDataPathIn', () => {
  it('pickCachePath는 홈의 .cache 아래에서 고른다', () => {
    const home = makeHome([{ path: '.cache/b-studio/sessions', kind: 'dir' }]);
    expect(pickCachePath(home, 'sessions')).toBe(path.join(home, '.cache/b-studio/sessions'));
    expect(pickCachePath(home, 'usage')).toBe(path.join(home, '.cache/jangseung/usage'));
  });

  it('후보는 새 자리와 옛 자리(점 붙은 이름 포함)다', () => {
    expect(dataPathCandidates('/h/.cache', 'auth')).toEqual({ next: '/h/.cache/jangseung/auth', legacy: '/h/.cache/b-studio/auth' });
    expect(dataPathCandidates('/h', 'accounts', true)).toEqual({ next: '/h/.jangseung/accounts', legacy: '/h/.b-studio/accounts' });
  });

  it('pickDataPathIn: 새 이름 폴더면 옆의 옛 폴더도 보고 파일마다 따로 고른다', () => {
    const home = makeHome([
      { path: '.config/b-studio/desk.json', kind: 'file', text: '{}' },
      { path: '.config/jangseung/desk-state.json', kind: 'file', text: '{}' },
    ]);
    const dir = path.join(home, '.config/jangseung');
    expect(pickDataPathIn(dir, 'desk.json')).toBe(path.join(home, '.config/b-studio/desk.json'));
    expect(pickDataPathIn(dir, 'desk-state.json')).toBe(path.join(home, '.config/jangseung/desk-state.json'));
    expect(pickDataPathIn(dir, 'desk-drafts.json')).toBe(path.join(home, '.config/jangseung/desk-drafts.json'));
  });

  it('pickDataPathIn: 다른 이름의 폴더(시험의 임시 폴더, 직접 준 폴더)는 그 안의 자리 그대로다', () => {
    const home = makeHome([{ path: '.config/b-studio/desk.json', kind: 'file', text: '{}' }]);
    expect(pickDataPathIn(path.join(home, 'custom'), 'desk.json')).toBe(path.join(home, 'custom/desk.json'));
  });
});
