import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { INSTALL_MARKER_FILE } from './install-mode';
import { autoCheckEnabled, autoNotice, cachedNotice } from './update-runtime';
import type { LatestResult } from './update-check';

let root: string;
let home: string;
let app: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'update-runtime-'));
  home = path.join(root, 'home');
  app = path.join(root, 'app');
  await mkdir(home);
  await mkdir(path.join(app, 'apps', 'cli'), { recursive: true });
  await writeFile(path.join(app, 'apps', 'cli', 'package.json'), JSON.stringify({ version: '0.1.0' }));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const install = () => writeFile(path.join(app, INSTALL_MARKER_FILE), JSON.stringify({ version: '0.1.0', arch: 'arm64', node: '22.12.0' }));
const config = async (value: unknown) => {
  await mkdir(path.join(home, '.config', 'b-studio'), { recursive: true });
  await writeFile(path.join(home, '.config', 'b-studio', 'desk.json'), JSON.stringify(value));
};
function fake(response: LatestResult) {
  const calls = { n: 0 };
  return { calls, over: { now: () => 5_000, fetchLatest: async () => (calls.n++, response) } };
}
const env = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({ HOME: home, ...extra });

describe('자동 확인(launch·desk가 쓰는 길)', () => {
  it('설치본이면 새 판을 알리고 기록을 HOME의 상태 폴더에 남긴다', async () => {
    await install();
    const f = fake({ ok: true, version: '0.2.0' });
    expect(await autoNotice(env(), app, f.over)).toBe('새 판 0.2.0이 나왔습니다(지금 0.1.0). 받으려면 jangseung update');
    expect(f.calls.n).toBe(1);
    // 같은 날 두 번째는 네트워크 없이 같은 알림, desk가 읽는 캐시 길도 같은 줄
    expect(await autoNotice(env(), app, f.over)).toContain('0.2.0');
    expect(f.calls.n).toBe(1);
    expect(cachedNotice(env(), app, f.over)).toContain('0.2.0');
  });

  it('개발 모드(표지 없음)는 기본으로 확인하지 않는다 — 네트워크를 부르지 않는다', async () => {
    const f = fake({ ok: true, version: '9.9.9' });
    expect(autoCheckEnabled(env(), app)).toBe(false);
    expect(await autoNotice(env(), app, f.over)).toBeUndefined();
    expect(cachedNotice(env(), app, f.over)).toBeUndefined();
    expect(f.calls.n).toBe(0);
  });

  it('개발 모드도 desk.json의 updateCheck:true면 확인한다', async () => {
    await config({ updateCheck: true });
    const f = fake({ ok: true, version: '9.9.9' });
    expect(await autoNotice(env(), app, f.over)).toContain('9.9.9');
  });

  it('desk.json의 updateCheck:false로 끈다(설치본에서도)', async () => {
    await install();
    await config({ updateCheck: false });
    const f = fake({ ok: true, version: '0.2.0' });
    expect(await autoNotice(env(), app, f.over)).toBeUndefined();
    expect(f.calls.n).toBe(0);
  });

  it('환경 변수로 끈다(설정이 켜도 앞선다)', async () => {
    await install();
    await config({ updateCheck: true });
    for (const name of ['JANGSEUNG_NO_UPDATE_CHECK', 'JANGSEUNG_NO_UPDATE_CHECK']) {
      const f = fake({ ok: true, version: '0.2.0' });
      expect(await autoNotice(env({ [name]: '1' }), app, f.over)).toBeUndefined();
      expect(f.calls.n).toBe(0);
    }
  });

  it('확인에 실패하면 알림이 없고 던지지 않는다', async () => {
    await install();
    const f = fake({ ok: false, reason: '시간 초과' });
    expect(await autoNotice(env(), app, f.over)).toBeUndefined();
    const throwing = { ...f.over, fetchLatest: async () => { throw new Error('boom'); } };
    await rm(path.join(home, '.cache'), { recursive: true, force: true });
    expect(await autoNotice(env(), app, throwing)).toBeUndefined();
  });

  it('이미 새 판으로 올렸으면(기록의 판 ≤ 지금 판) 알리지 않는다', async () => {
    await install();
    const f = fake({ ok: true, version: '0.1.0' });
    expect(await autoNotice(env(), app, f.over)).toBeUndefined();
  });
});
