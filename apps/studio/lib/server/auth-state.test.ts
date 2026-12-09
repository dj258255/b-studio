import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readRevocations, revokeSession, revokeUser } from './auth-state';

const roots: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function stateDir(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'b-studio-auth-'));
  roots.push(root);
  return path.join(root, 'auth');
}

describe('로그인 무효화 기록', () => {
  it('파일이 없으면 비어 있고, 로그아웃한 세션과 무효화한 사용자를 남기며 만료된 세션은 지운다', async () => {
    const dir = await stateDir();
    expect(readRevocations(dir)).toEqual({ sessions: {}, users: {} });

    await revokeSession({ sid: 'a'.repeat(32), expiresAt: 2_000 }, 1_000, dir);
    await revokeUser('bob', 1_500, dir);
    expect(readRevocations(dir)).toEqual({ sessions: { ['a'.repeat(32)]: 2_000 }, users: { bob: 1_500 } });
    expect((await stat(path.join(dir, 'revocations.json'))).mode & 0o777).toBe(0o600);

    await revokeSession({ sid: 'b'.repeat(32), expiresAt: 9_000 }, 3_000, dir);
    expect(readRevocations(dir)).toEqual({ sessions: { ['b'.repeat(32)]: 9_000 }, users: { bob: 1_500 } });
  });

  it('동시에 무효화해도 하나도 잃지 않는다', async () => {
    const dir = await stateDir();
    await Promise.all(Array.from({ length: 20 }, (_, i) => revokeSession({ sid: i.toString(16).padStart(32, '0'), expiresAt: 10_000 }, 0, dir)));
    expect(Object.keys(readRevocations(dir).sessions)).toHaveLength(20);
  });

  // 세션 무효화와 사용자 무효화는 같은 파일의 다른 필드다. 한 번에 들어와도 나중 쓰기가 앞의 갱신을 덮어쓰면 안 된다
  it('세션 무효화와 사용자 무효화가 동시에 들어와도 둘 다 남는다', async () => {
    const dir = await stateDir();
    const sid = 'c'.repeat(32);
    await Promise.all([revokeSession({ sid, expiresAt: 10_000 }, 0, dir), revokeUser('dave', 0, dir)]);
    expect(readRevocations(dir)).toEqual({ sessions: { [sid]: 10_000 }, users: { dave: 0 } });
  });

  it('다른 프로세스가 파일을 바꾸면 다시 읽고, 형식이 틀리면 던진다', async () => {
    const dir = await stateDir();
    await revokeUser('alice', 1, dir);
    expect(readRevocations(dir).users).toEqual({ alice: 1 });

    await writeFile(path.join(dir, 'revocations.json'), JSON.stringify({ version: 1, sessions: {}, users: { alice: 1, carol: 22 } }));
    expect(readRevocations(dir).users).toEqual({ alice: 1, carol: 22 });

    await writeFile(path.join(dir, 'revocations.json'), '{"sessions": 3}');
    expect(() => readRevocations(dir)).toThrow('revocations.json');
  });
});

describe('로그인 무효화 기록의 자리(이름 바꾸기 7단계)', () => {
  async function homeWith(files: Record<string, string>): Promise<string> {
    const home = await mkdtemp(path.join(tmpdir(), 'jangseung-auth-home-'));
    roots.push(home);
    for (const [relative, text] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(home, relative)), { recursive: true });
      await writeFile(path.join(home, relative), text);
    }
    vi.stubEnv('HOME', home);
    vi.stubEnv('JANGSEUNG_AUTH_STATE_DIR', undefined as unknown as string);
    vi.stubEnv('B_STUDIO_AUTH_STATE_DIR', undefined as unknown as string);
    return home;
  }
  const record = (sessions: Record<string, number>) => JSON.stringify({ version: 1, sessions, users: {} });

  it('옛 자리에만 있는 기록으로 쓰면 옛 자리에 쓰고, 새 자리의 기록과 합쳐 읽는다', async () => {
    const home = await homeWith({ '.cache/b-studio/auth/revocations.json': record({ old: 9_000 }) });
    await revokeSession({ sid: 'fresh', expiresAt: 9_500 }, 1_000);
    const written = JSON.parse(await readFile(path.join(home, '.cache/b-studio/auth/revocations.json'), 'utf8')) as { sessions: Record<string, number> };
    expect(written.sessions).toEqual({ old: 9_000, fresh: 9_500 });
    // 새 자리를 만들지 않았다
    await expect(stat(path.join(home, '.cache/jangseung'))).rejects.toThrow();
  });

  it('새 자리가 있으면 새 자리에 쓰되 옛 자리의 기록도 함께 담고, 옛 자리 파일은 건드리지 않는다', async () => {
    const home = await homeWith({
      '.cache/b-studio/auth/revocations.json': record({ old: 9_000 }),
      '.cache/jangseung/auth/revocations.json': record({ next: 8_000 }),
    });
    const before = await readFile(path.join(home, '.cache/b-studio/auth/revocations.json'), 'utf8');
    await revokeUser('bob', 1_000);
    const written = JSON.parse(await readFile(path.join(home, '.cache/jangseung/auth/revocations.json'), 'utf8')) as { sessions: Record<string, number>; users: Record<string, number> };
    expect(written).toMatchObject({ sessions: { old: 9_000, next: 8_000 }, users: { bob: 1_000 } });
    expect(await readFile(path.join(home, '.cache/b-studio/auth/revocations.json'), 'utf8')).toBe(before);
  });

  it('둘 다 없으면 새 자리에 쓴다', async () => {
    const home = await homeWith({});
    await revokeSession({ sid: 's', expiresAt: 9_000 }, 1_000);
    expect(JSON.parse(await readFile(path.join(home, '.cache/jangseung/auth/revocations.json'), 'utf8'))).toMatchObject({ sessions: { s: 9_000 } });
    await expect(stat(path.join(home, '.cache/b-studio'))).rejects.toThrow();
  });

  it('한쪽 자리의 기록을 읽지 못하면 던진다(다른 쪽이 멀쩡해도 인증을 건너뛰지 않는다)', async () => {
    await homeWith({ '.cache/jangseung/auth/revocations.json': record({}), '.cache/b-studio/auth/revocations.json': '{not json' });
    expect(() => readRevocations()).toThrow(/읽지 못했습니다/);
    await expect(revokeUser('bob', 1_000)).rejects.toThrow(/읽지 못했습니다/);
  });
});
