import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';

/**
 * 저장 파일 하나의 모양이 틀려도 그 세션만 건너뛰고 다른 세션은 복구된다(#1510, 트러블슈팅 359·360).
 * 모양이 틀린 세션 앞뒤(폴더 이름순)에 멀쩡한 세션을 두고, 틀린 모양마다 세션 하나씩 둔다.
 * 확인하는 것: 멀쩡한 세션은 목록과 스냅샷에 나온다 / 틀린 세션은 표에 없다 / 목록이 던지지 않는다 / 저장 파일은 바이트까지 그대로다
 * / 틀린 파일의 id로 샌드박스·터미널을 치우지 않는다 / 로그에 세션 폴더와 까닭이 남는다.
 *
 * 따로 둔 까닭: `recoverSessions()`는 프로세스마다 한 번만 디스크를 읽는다(sessions-recover-record.test.ts와 같다)
 */
const fake = vi.hoisted(() => ({ cleaned: [] as string[], disposed: [] as Array<[string, string]> }));

vi.mock('@jangseung/sandbox', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@jangseung/sandbox')>();
  return {
    ...actual,
    providerFromEnv: () => ({
      name: 'fake',
      isolation: undefined,
      create: async () => {
        throw new Error('이 테스트는 샌드박스를 만들지 않는다');
      },
      cleanup: async (sandboxId: string) => {
        fake.cleaned.push(sandboxId);
      },
    }),
  };
});
vi.mock('./session-terminal', () => ({
  disposeSessionTerminal: async (sessionId: string, sandboxId: string) => {
    fake.disposed.push([sessionId, sandboxId]);
  },
  interruptSessionTerminal: () => {},
  noteSessionTerminalCli: () => {},
  removeTerminalLeftovers: async () => {},
}));
// 예상 밖으로 던지는 세션 하나를 만든다(모양 확인이 걸러 내지 못한 것): id가 이 값이면 보관 스냅샷을 만들다 던진다
vi.mock('./session-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./session-store')>();
  return {
    ...actual,
    archivedSnapshot: (data: Parameters<typeof actual.archivedSnapshot>[0], error?: string) => {
      if (data.snapshot.id === 'boom000') throw new Error('예상 밖의 오류');
      return actual.archivedSnapshot(data, error);
    },
  };
});

import { getSnapshot, listSessions, recoverSessions } from './sessions';

const saved = { sessions: process.env.JANGSEUNG_SESSIONS_DIR };
afterAll(() => {
  if (saved.sessions === undefined) delete process.env.JANGSEUNG_SESSIONS_DIR;
  else process.env.JANGSEUNG_SESSIONS_DIR = saved.sessions;
});

// b-studio가 만든 샌드박스 id의 꼴(`studio-<이름>-<16진수 6자>`)이어야 터미널 정리까지 돈다
const sandboxIdOf = (id: string): string => `studio-proj-${Buffer.from(id).toString('hex').slice(0, 6)}`;

type Body = { savedAt: unknown; snapshot: Record<string, unknown>; sandbox: Record<string, unknown> } & Record<string, unknown>;

async function persisted(root: string, name: string, id: string, pid: number, mutate: (body: Body) => void = () => {}, status = 'ready'): Promise<string> {
  const dir = path.join(root, name, '.git', 'b-studio');
  await mkdir(dir, { recursive: true });
  const body: Body = {
    version: 1,
    savedAt: '2026-01-01T00:00:00.000Z',
    owner: { pid },
    snapshot: { id, projectId: 'proj', projectName: 'proj', workDir: path.join(root, name), status, mode: 'claude-code', running: false, services: [], checkpoints: [] },
    history: [{ type: 'run_started', runId: 'r', request: `요청 ${id}` }],
    conversation: [],
    demoIndex: 0,
    sourceDirtyFiles: 0,
    sandbox: { id: sandboxIdOf(id), provider: 'fake' },
  };
  mutate(body);
  const file = path.join(dir, 'session.json');
  await writeFile(file, JSON.stringify(body));
  return file;
}

describe('저장 모양이 틀린 세션', () => {
  it('그 세션만 건너뛰고 앞뒤의 멀쩡한 세션은 복구되며 목록이 던지지 않는다', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'b-studio-recover-malformed-'));
    process.env.JANGSEUNG_SESSIONS_DIR = root;
    const dead = spawnSync('true').pid!;
    const files: Record<string, string> = {};
    const bad: Record<string, (body: Body) => void> = {
      'b1-services-missing': (body) => delete body.snapshot.services,
      'b2-services-text': (body) => (body.snapshot.services = 'web'),
      'b3-checkpoints-missing': (body) => delete body.snapshot.checkpoints,
      'b4-checkpoints-null': (body) => (body.snapshot.checkpoints = null),
      'b5-sandbox-id-number': (body) => (body.sandbox.id = 5),
      'b6-saved-at-number': (body) => (body.savedAt = 7),
      'b7-saved-at-null': (body) => (body.savedAt = null),
      'b8-id-number': (body) => (body.snapshot.id = 12),
    };
    await persisted(root, 'a-ok', 'aaa111', dead, () => {}, 'stopped');
    for (const [name, mutate] of Object.entries(bad)) files[name] = await persisted(root, name, name.slice(0, 2), dead, mutate);
    await persisted(root, 'c-boom', 'boom000', dead);
    await persisted(root, 'm-ok', 'mmm222', dead);
    await persisted(root, 'z-ok', 'zzz999', dead, () => {}, 'stopped');
    const before = new Map<string, Buffer>();
    for (const [name, file] of Object.entries(files)) before.set(name, await readFile(file));

    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(recoverSessions()).resolves.toBeUndefined();
    const listed = await listSessions();

    expect(listed.map((summary) => summary.id).sort()).toEqual(['aaa111', 'mmm222', 'zzz999']);
    for (const id of ['aaa111', 'mmm222', 'zzz999']) expect(getSnapshot(id)?.status).toBe('stopped');
    for (const id of [...Object.keys(bad).map((name) => name.slice(0, 2)), 'boom000']) expect(getSnapshot(id)).toBeUndefined();
    // 저장 파일은 지우지도 고쳐 쓰지도 않는다
    for (const [name, file] of Object.entries(files)) expect((await readFile(file)).equals(before.get(name)!), name).toBe(true);
    // 모양이 틀린 파일의 id를 믿고 컨테이너를 지우지 않는다. 멀쩡한 끼어든 세션(mmm222)만 치운다
    await vi.waitFor(() => expect(fake.disposed.length).toBeGreaterThan(0));
    expect(fake.cleaned).toEqual([sandboxIdOf('mmm222')]);
    expect(fake.disposed.map(([sessionId]) => sessionId)).toEqual(['mmm222']);
    // 실패를 삼키지 않는다: 건너뛴 세션마다 세션 폴더와 까닭이 로그에 남는다
    const lines = errors.mock.calls.map((call) => call.map(String).join(' '));
    // 모양 확인이 걸러 낸 것과 예상 밖으로 던진 것(뒷받침)은 로그 글이 다르다
    for (const name of Object.keys(bad)) expect(lines.some((line) => line.includes(path.join(root, name)) && line.includes('저장 모양이 맞지 않아')), name).toBe(true);
    expect(lines.some((line) => line.includes(path.join(root, 'c-boom')) && line.includes('복구하지 못해'))).toBe(true);
    expect(lines.some((line) => line.includes('예상 밖의 오류'))).toBe(true);
    errors.mockRestore();
  });
});
