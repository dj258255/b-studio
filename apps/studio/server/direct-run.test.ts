import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { isDirectRun } from './direct-run';

const temp = () => realpathSync(mkdtempSync(path.join(tmpdir(), 'direct-run-')));

describe('isDirectRun', () => {
  it('같은 파일이면 참', () => {
    const dir = temp();
    const file = path.join(dir, 'a.ts');
    writeFileSync(file, '');
    expect(isDirectRun(file, file)).toBe(true);
  });

  it('argv[1]이 링크(파일 링크나 폴더 링크)여도 풀린 경로와 같으면 참 — Homebrew·/var → /private/var 꼴', () => {
    const dir = temp();
    mkdirSync(path.join(dir, 'real'));
    const file = path.join(dir, 'real', 'a.ts');
    writeFileSync(file, '');
    symlinkSync(path.join(dir, 'real'), path.join(dir, 'dirlink'));
    symlinkSync(file, path.join(dir, 'filelink.ts'));
    expect(isDirectRun(file, path.join(dir, 'dirlink', 'a.ts'))).toBe(true);
    expect(isDirectRun(file, path.join(dir, 'filelink.ts'))).toBe(true);
    // 자기 경로(import.meta.filename) 쪽이 링크 경로여도 같다
    expect(isDirectRun(path.join(dir, 'dirlink', 'a.ts'), file)).toBe(true);
  });

  it('다른 파일, 없는 값, 풀 수 없는 경로는 거짓(실행하지 않는다)', () => {
    const dir = temp();
    const a = path.join(dir, 'a.ts');
    const b = path.join(dir, 'b.ts');
    writeFileSync(a, '');
    writeFileSync(b, '');
    expect(isDirectRun(a, b)).toBe(false);
    expect(isDirectRun(a, undefined)).toBe(false);
    expect(isDirectRun(a, '')).toBe(false);
    expect(isDirectRun(a, path.join(dir, 'missing.ts'))).toBe(false);
  });
});

describe('링크 경로로 실행한 진입점', () => {
  it('링크로 부른 gen-routes.ts --check가 조용히 끝나지 않고 검사를 한다', () => {
    const root = path.resolve(import.meta.dirname, '../../..');
    const dir = temp();
    const link = path.join(dir, 'gen-routes.ts');
    symlinkSync(path.join(import.meta.dirname, 'gen-routes.ts'), link);
    const result = spawnSync(process.execPath, [path.join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs'), '--tsconfig', path.join(root, 'apps/studio/tsconfig.json'), link, '--check'], { encoding: 'utf8', timeout: 60_000 });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('최신입니다');
  }, 60_000);
});
