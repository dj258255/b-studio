import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * 묶음의 실행 스크립트(`bin/jangseung`, sh). 링크(`/opt/homebrew/bin/jangseung` → Caskroom 안 파일)를 따라가 자기 실제 위치를 찾고
 * 묶음의 node로 묶음의 bin/jangseung.mjs를 돌린다. 시험은 임시 폴더에 묶음 모양을 만들고, node는 인자를 찍는 가짜를 쓴다
 */
const script = path.join(import.meta.dirname, 'jangseung');

function makeBundle(): { root: string; elsewhere: string } {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'jangseung-sh-')));
  const root = path.join(base, 'Caskroom', 'jangseung', '0.1.0', 'jangseung');
  mkdirSync(path.join(root, 'bin'), { recursive: true });
  mkdirSync(path.join(root, 'node', 'bin'), { recursive: true });
  mkdirSync(path.join(root, 'app', 'bin'), { recursive: true });
  copyFileSync(script, path.join(root, 'bin', 'jangseung'));
  chmodSync(path.join(root, 'bin', 'jangseung'), 0o755);
  writeFileSync(path.join(root, 'node', 'bin', 'node'), '#!/bin/sh\nprintf "%s\\n" "$@"\n');
  chmodSync(path.join(root, 'node', 'bin', 'node'), 0o755);
  writeFileSync(path.join(root, 'app', 'bin', 'jangseung.mjs'), '');
  const elsewhere = path.join(base, 'prefix', 'bin');
  mkdirSync(elsewhere, { recursive: true });
  return { root, elsewhere };
}

const run = (file: string, args: string[], cwd: string) => spawnSync('/bin/sh', [file, ...args], { cwd, encoding: 'utf8' });

describe('묶음의 실행 스크립트', () => {
  it('직접 불러도 묶음의 node로 묶음의 jangseung.mjs를 돌리고 인자를 그대로 넘긴다', () => {
    const { root } = makeBundle();
    const result = run(path.join(root, 'bin', 'jangseung'), ['--version', 'a b'], tmpdir());
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.split('\n').filter(Boolean)).toEqual([path.join(root, 'app', 'bin', 'jangseung.mjs'), '--version', 'a b']);
  });

  it('절대 경로 링크를 따라가 자기 위치를 찾는다', () => {
    const { root, elsewhere } = makeBundle();
    symlinkSync(path.join(root, 'bin', 'jangseung'), path.join(elsewhere, 'jangseung'));
    const result = run(path.join(elsewhere, 'jangseung'), ['x'], elsewhere);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(path.join(root, 'app', 'bin', 'jangseung.mjs'));
  });

  it('상대 경로 링크와 링크의 링크도 따라간다', () => {
    const { root, elsewhere } = makeBundle();
    const rel = path.relative(elsewhere, path.join(root, 'bin', 'jangseung'));
    symlinkSync(rel, path.join(elsewhere, 'first'));
    symlinkSync('first', path.join(elsewhere, 'second'));
    const result = run(path.join(elsewhere, 'second'), [], tmpdir());
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(path.join(root, 'app', 'bin', 'jangseung.mjs'));
  });

  it('경로에 공백이 있어도 돈다', () => {
    const { root } = makeBundle();
    const spaced = path.join(path.dirname(path.dirname(root)), 'with space');
    symlinkSync(root, spaced);
    const result = run(path.join(spaced, 'bin', 'jangseung'), ['v'], tmpdir());
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('jangseung.mjs');
  });

  it('작업 폴더를 바꾸지 않는다(사용자가 친 폴더에서 돈다)', () => {
    const { root } = makeBundle();
    writeFileSync(path.join(root, 'node', 'bin', 'node'), '#!/bin/sh\npwd\n');
    const cwd = realpathSync(mkdtempSync(path.join(tmpdir(), 'jangseung-cwd-')));
    const result = run(path.join(root, 'bin', 'jangseung'), [], cwd);
    expect(result.stdout.trim()).toBe(cwd);
  });
});
