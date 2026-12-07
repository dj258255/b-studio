import { lstat, mkdir, mkdtemp, readdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { cliVersion, ensureExamples, INSTALL_MARKER_FILE, readInstallMarker } from './install-mode';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'install-mode-'));
});

const marker = { version: '0.1.0', arch: 'arm64', node: '22.12.0' };

describe('readInstallMarker', () => {
  it('표지 파일이 있으면 읽는다', async () => {
    await writeFile(path.join(dir, INSTALL_MARKER_FILE), JSON.stringify(marker));
    expect(readInstallMarker(dir)).toEqual(marker);
  });

  it('표지가 없으면 설치본이 아니다(개발 모드)', () => {
    expect(readInstallMarker(dir)).toBeUndefined();
  });

  it('깨졌거나 모양이 틀린 표지는 설치본으로 치지 않는다', async () => {
    const file = path.join(dir, INSTALL_MARKER_FILE);
    for (const content of ['not json', '[]', 'null', JSON.stringify({ ...marker, arch: 'ppc' }), JSON.stringify({ ...marker, version: '' }), JSON.stringify({ ...marker, version: '../x' }), JSON.stringify({ arch: 'x64', node: '22.0.0' })]) {
      await writeFile(file, content);
      expect(readInstallMarker(dir), content).toBeUndefined();
    }
  });

  it('표지가 링크이면 따라가지 않는다', async () => {
    const elsewhere = await mkdtemp(path.join(tmpdir(), 'install-mode-else-'));
    await writeFile(path.join(elsewhere, 'marker.json'), JSON.stringify(marker));
    await symlink(path.join(elsewhere, 'marker.json'), path.join(dir, INSTALL_MARKER_FILE));
    expect(readInstallMarker(dir)).toBeUndefined();
  });
});

describe('cliVersion', () => {
  it('설치본이면 표지의 버전, 아니면 apps/cli/package.json의 버전', async () => {
    await mkdir(path.join(dir, 'apps', 'cli'), { recursive: true });
    await writeFile(path.join(dir, 'apps', 'cli', 'package.json'), JSON.stringify({ version: '0.4.0' }));
    expect(cliVersion(dir)).toBe('0.4.0');
    await writeFile(path.join(dir, INSTALL_MARKER_FILE), JSON.stringify({ ...marker, version: '1.2.3' }));
    expect(cliVersion(dir)).toBe('1.2.3');
  });

  it('둘 다 읽지 못하면 undefined', () => {
    expect(cliVersion(dir)).toBeUndefined();
  });
});

describe('ensureExamples', () => {
  async function makeSource(): Promise<string> {
    const source = path.join(dir, 'source');
    await mkdir(path.join(source, 'orders', 'src'), { recursive: true });
    await writeFile(path.join(source, 'orders', 'studio.yaml'), 'name: orders\n');
    await writeFile(path.join(source, 'orders', 'src', 'a.txt'), 'A');
    await mkdir(path.join(source, 'lint'));
    await writeFile(path.join(source, 'lint', 'studio.yaml'), 'name: lint\n');
    return source;
  }

  it('처음이면 예제 폴더를 통째로 복사하고 임시 폴더를 남기지 않는다', async () => {
    const source = await makeSource();
    const dest = path.join(dir, 'data', 'examples');
    await ensureExamples(source, dest);
    expect(await readFile(path.join(dest, 'orders', 'src', 'a.txt'), 'utf8')).toBe('A');
    expect((await readdir(dest)).sort()).toEqual(['lint', 'orders']);
  });

  it('이미 있는 예제는 덮지 않고, 새로 생긴 예제만 더한다', async () => {
    const source = await makeSource();
    const dest = path.join(dir, 'data', 'examples');
    await ensureExamples(source, dest);
    await writeFile(path.join(dest, 'orders', 'src', 'a.txt'), '사용자가 고침');
    await mkdir(path.join(source, 'fresh'));
    await writeFile(path.join(source, 'fresh', 'studio.yaml'), 'name: fresh\n');
    await writeFile(path.join(source, 'orders', 'src', 'a.txt'), '새 판');

    await ensureExamples(source, dest);
    expect(await readFile(path.join(dest, 'orders', 'src', 'a.txt'), 'utf8')).toBe('사용자가 고침');
    expect((await readdir(dest)).sort()).toEqual(['fresh', 'lint', 'orders']);
  });

  it('같은 때에 여러 번 불려도 같은 결과다', async () => {
    const source = await makeSource();
    const dest = path.join(dir, 'data', 'examples');
    await Promise.all([ensureExamples(source, dest), ensureExamples(source, dest), ensureExamples(source, dest)]);
    expect((await readdir(dest)).sort()).toEqual(['lint', 'orders']);
  });

  it('원본에 링크가 있으면 거절하고 복사본을 남기지 않는다', async () => {
    const source = await makeSource();
    await symlink('/etc', path.join(source, 'orders', 'src', 'etc-link'));
    const dest = path.join(dir, 'data', 'examples');
    await expect(ensureExamples(source, dest)).rejects.toThrow(/링크/);
    expect((await readdir(dest)).filter((name) => name === 'orders')).toEqual([]);
    expect((await readdir(dest)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('목적지 폴더가 링크이면 거절하고 링크 너머에 쓰지 않는다', async () => {
    const source = await makeSource();
    const target = path.join(dir, 'victim');
    await mkdir(target);
    const dest = path.join(dir, 'examples-link');
    await symlink(target, dest);
    await expect(ensureExamples(source, dest)).rejects.toThrow(/링크/);
    expect(await readdir(target)).toEqual([]);
  });

  it('같은 이름이 링크로 있으면 덮지 않고 그대로 둔다', async () => {
    const source = await makeSource();
    const dest = path.join(dir, 'data', 'examples');
    await mkdir(dest, { recursive: true });
    const target = path.join(dir, 'mine');
    await mkdir(target);
    await symlink(target, path.join(dest, 'orders'));
    await ensureExamples(source, dest);
    expect((await lstat(path.join(dest, 'orders'))).isSymbolicLink()).toBe(true);
    expect(await readdir(target)).toEqual([]);
  });
});
