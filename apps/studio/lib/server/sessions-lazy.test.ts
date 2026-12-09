import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Sandbox } from '@jangseung/sandbox';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

/** 가짜 제공자·프로젝트가 쓰는 상태. vi.mock 팩토리에서 쓰려고 hoisted로 둔다 */
const fake = vi.hoisted(() => ({
  root: '',
  startCalls: 0,
  startError: undefined as string | undefined,
  /** 시작에 실패한 컨테이너에 남은 로그 줄. logs()가 돌려준다 */
  logLines: [] as { service: string; text: string; at: Date }[],
  logCalls: [] as { tail?: number; follow?: boolean }[],
}));

// 샌드박스(Docker)를 띄우지 않는다. providerFromEnv만 가짜로 바꾸고 나머지는 그대로 쓴다
vi.mock('@jangseung/sandbox', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@jangseung/sandbox')>();
  const sandbox = {
    id: 'studio-lazy-fake',
    name: 'fake',
    async start() {
      fake.startCalls += 1;
      if (fake.startError) throw new Error(fake.startError);
      return [];
    },
    async restart(service: string) {
      return { service, containerPort: 8080, url: 'http://127.0.0.1:1' };
    },
    async sync() {
      return { elapsedMs: 0, checks: 1 };
    },
    async endpoint(service: string) {
      return { service, containerPort: 8080, url: 'http://127.0.0.1:1' };
    },
    async state() {
      return 'running';
    },
    async stats() {
      return [];
    },
    async *logs(options: { tail?: number; follow?: boolean } = {}) {
      fake.logCalls.push({ tail: options.tail, follow: options.follow });
      yield* fake.logLines;
    },
    async exec() {
      return { exitCode: 0, stdout: '', stderr: '' };
    },
    async execToFile() {
      return { exitCode: 0, stdout: '', stderr: '' };
    },
    async execFromFile() {
      return { exitCode: 0, stdout: '', stderr: '' };
    },
    redact: (text: string) => text,
    findSecrets: () => [],
    async callExternal() {
      return { decision: 'deny' as const, status: 404, body: '', masked: 0 };
    },
    async destroy() {},
  } as unknown as Sandbox;
  return { ...actual, providerFromEnv: () => ({ name: 'fake', isolation: undefined, create: async () => sandbox }) };
});

// 프로젝트 탐색만 임시 폴더의 studio.yaml로 바꾼다(작업 복사본·체크포인트·기동 흐름은 실제 코드가 돈다)
vi.mock('./projects', () => ({
  findProject: async () => (await import('@jangseung/spec')).loadProject(fake.root),
}));

import { bootSession, createSession, getSnapshot, stopSession, subscribe } from './sessions';

let root: string;
const saved = { mode: process.env.JANGSEUNG_MODE, backend: process.env.JANGSEUNG_BACKENDS, sessions: process.env.JANGSEUNG_SESSIONS_DIR };

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'b-studio-lazy-session-'));
  await mkdir(path.join(root, 'project', 'api'), { recursive: true });
  await writeFile(
    path.join(root, 'project', 'studio.yaml'),
    `version: 1
name: lazyproj
services:
  api: { source: managed, template: spring-boot, path: api, port: 8080, preview: openapi }
`,
  );
  await writeFile(path.join(root, 'project', 'compose.yaml'), 'services:\n  api: { build: ./api }\n');
  fake.root = path.join(root, 'project');
  fake.startCalls = 0;
  fake.startError = undefined;
  fake.logLines = [];
  fake.logCalls = [];
  process.env.JANGSEUNG_MODE = 'api';
  process.env.JANGSEUNG_AUTH = 'none';
  process.env.JANGSEUNG_SESSIONS_DIR = path.join(root, 'sessions');
  delete process.env.JANGSEUNG_BACKENDS;
  // 체크포인트를 남기는 git 커밋이 서명 없이도 되게 한다
  Object.assign(process.env, { GIT_AUTHOR_NAME: 'lazy', GIT_AUTHOR_EMAIL: 'lazy@example.com', GIT_COMMITTER_NAME: 'lazy', GIT_COMMITTER_EMAIL: 'lazy@example.com' });
});

afterAll(() => {
  for (const [key, value] of [['JANGSEUNG_MODE', saved.mode], ['JANGSEUNG_BACKENDS', saved.backend], ['JANGSEUNG_SESSIONS_DIR', saved.sessions]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function waitForReady(id: string, timeoutMs = 10_000): Promise<string> {
  const started = Date.now();
  for (;;) {
    const status = getSnapshot(id)?.status ?? 'missing';
    if (status === 'ready' || status === 'failed' || status === 'stopped') return status;
    if (Date.now() - started > timeoutMs) throw new Error(`세션이 준비되지 않았습니다 (${status})`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('샌드박스 지연 기동', () => {
  it('on-demand로 만들면 샌드박스를 켜지 않고 idle로 시작한다(서비스도 꺼짐)', async () => {
    const snapshot = await createSession('lazyproj', 'kim', 'copy', { boot: 'on-demand' });
    const created = snapshot.id;

    expect(snapshot.status).toBe('idle');
    expect(fake.startCalls).toBe(0);
    expect(snapshot.services.every((service) => service.state === 'stopped')).toBe(true);
    // 잠깐 기다려도 켜지지 않는다(지연 기동)
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(getSnapshot(created)?.status).toBe('idle');
    await stopSession(created).catch(() => {});
  });

  it('boot API로 켜면 ready가 되고, 동시에 두 번 불러도 한 번만 켠다', async () => {
    const created = (await createSession('lazyproj', 'kim', 'copy', { boot: 'on-demand' })).id;

    const [first, second] = await Promise.all([bootSession(created), bootSession(created)]);

    expect(first.status).toBe('ready');
    expect(second.status).toBe('ready');
    expect(fake.startCalls).toBe(1);
    expect(getSnapshot(created)?.status).toBe('ready');
    await stopSession(created).catch(() => {});
  });

  it('기본(eager)은 지금처럼 만들 때 켠다', async () => {
    const created = (await createSession('lazyproj', 'kim', 'copy')).id;

    expect(await waitForReady(created)).toBe('ready');
    expect(fake.startCalls).toBe(1);
    await stopSession(created).catch(() => {});
  });

  it('켜기 실패는 세션을 failed로 두지만, 다시 켜면 캐시된 이유를 돌려주지 않고 실제로 다시 시도한다', async () => {
    fake.startError = '이미지 빌드 실패';
    const created = (await createSession('lazyproj', 'kim', 'copy', { boot: 'on-demand' })).id;

    await expect(bootSession(created)).rejects.toThrow(/이미지 빌드 실패/);
    expect(getSnapshot(created)?.status).toBe('failed');
    expect(fake.startCalls).toBe(1);

    // 콜리마 등 Docker 데몬이 죽어 있다가 돌아온 상황을 흉내 낸다. 데몬은 이미 살아 있는데
    // 세션이 옛 실패를 캐시해 뒀다면 start를 다시 부르지 않고 같은 옛 오류만 즉시 돌려줄 것이다
    fake.startError = undefined;
    const second = await bootSession(created);

    expect(second.status).toBe('ready');
    // start가 실제로 다시 불렸어야 한다(캐시된 실패를 그냥 돌려준 게 아니다)
    expect(fake.startCalls).toBe(2);
    expect(getSnapshot(created)?.status).toBe('ready');
    await stopSession(created).catch(() => {});
  });

  it('시작에 실패하면 죽은 컨테이너의 마지막 로그를 실행 탭 로그에 남긴다(준비된 뒤에만 붙는 로그 구독에 기대지 않는다, #718)', async () => {
    fake.startError = '앱이 켜지다가 종료됐습니다 (컨테이너 exited)';
    fake.logLines = [
      { service: 'web', text: 'Error [TurbopackInternalError]: Too many open files (os error 24)', at: new Date('2026-10-16T00:00:01Z') },
      { service: 'web', text: ' ELIFECYCLE  Command failed with exit code 1.', at: new Date('2026-10-16T00:00:02Z') },
    ];
    const created = (await createSession('lazyproj', 'kim', 'copy', { boot: 'on-demand' })).id;

    await expect(bootSession(created)).rejects.toThrow(/종료됐습니다/);
    expect(getSnapshot(created)?.status).toBe('failed');

    const logs: string[] = [];
    subscribe(created, (event) => {
      if (event.type === 'log') logs.push(`${event.service} ${event.text}`);
    })();
    expect(logs).toContain('web Error [TurbopackInternalError]: Too many open files (os error 24)');
    expect(logs).toContain('web  ELIFECYCLE  Command failed with exit code 1.');
    // 따라가지 않고 지금까지의 줄만 한 번 읽는다(끝나지 않는 구독을 남기지 않는다)
    expect(fake.logCalls).toEqual([{ tail: expect.any(Number), follow: false }]);
    await stopSession(created).catch(() => {});
  });

});
