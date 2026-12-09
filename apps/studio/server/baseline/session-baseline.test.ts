import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { createWorld, firstDirWith, photoText, readDisk, startFrontTarget, startNodeTarget, type Target, type World } from './harness';
import { baselinePath, runScenario } from './run-scenario';
import { agentScenarios, deskScenarios, terminalScenarios } from './scenarios';

/**
 * 세션 경로의 바깥 동작 기준 사진(ADR-195 4f F0). 시나리오마다 진짜 studio 서버(앞단 + Node)를 임시 HOME·임시 세션 폴더·임시 프로젝트로 띄우고,
 * 가짜 docker·가짜 claude CLI로 실행을 몰아 HTTP 응답·SSE 이벤트 열·디스크(session.json, git 기록, refs)·docker 호출을 `__baselines__/<이름>.json`과 견준다.
 *
 * 기준 사진은 지금의 Node 구현이 낸 값이다("옳은 값"이 아니라 "옮기는 동안 바뀌면 안 되는 값"). 일부러 동작을 바꾸는 PR은 `pnpm test:baseline:update`로 갱신하고 diff를 리뷰한다.
 * STUDIO_BASELINE_TARGET=node면 앞단 없이 Node 서버만 띄워 같은 기준 사진과 견준다(앞단이 결과를 바꾸지 않는지).
 */
const startTarget: (world: World) => Promise<Target> = process.env.STUDIO_BASELINE_TARGET === 'node' ? startNodeTarget : startFrontTarget;

describe('시험 장치', () => {
  it('서버의 PATH에서 `docker`와 `claude`를 이름으로 찾으면 가짜 bin 폴더의 것이 잡힌다', async () => {
    const world = await createWorld();
    try {
      expect(await firstDirWith('docker', world.env.PATH)).toBe(world.binDir);
      expect(await firstDirWith('claude', world.env.PATH)).toBe(world.binDir);
      // 서버는 호스트의 HOME·사용자 폴더를 보지 않는다
      expect(world.env.HOME).toBe(world.home);
      expect(world.env.JANGSEUNG_SESSIONS_DIR?.startsWith(world.root)).toBe(true);
    } finally {
      await world.cleanup();
    }
  });

  it('session.json의 키 순서가 달라도(값이 도착한 순서) 사진은 같다. 배열의 순서는 그대로 둔다 (#1175)', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'baseline-keys-'));
    try {
      // 시험 장치의 git과 같이 사용자의 git 설정(전역 훅·서명)을 읽지 않는다
      const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
      await promisify(execFile)('git', ['init', '-q', dir], { env });
      await promisify(execFile)('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'init'], { env });
      await mkdir(path.join(dir, '.git', 'b-studio'), { recursive: true });
      const write = (json: string) => writeFile(path.join(dir, '.git', 'b-studio', 'session.json'), json);
      // 사용량 타이머가 먼저 온 경우와 토큰 이벤트가 먼저 온 경우
      await write('{"version":1,"snapshot":{"id":"s","usage":{"services":[{"service":"b"},{"service":"a"}]},"tokens":{"outputTokens":5,"inputTokens":20}}}');
      const usageFirst = JSON.stringify((await readDisk({ workDir: dir })).sessionJson);
      await write('{"snapshot":{"tokens":{"inputTokens":20,"outputTokens":5},"id":"s","usage":{"services":[{"service":"b"},{"service":"a"}]}},"version":1}');
      const tokensFirst = JSON.stringify((await readDisk({ workDir: dir })).sessionJson);
      expect(tokensFirst).toBe(usageFirst);
      // 배열은 순서가 뜻이다(기록, 서비스 목록). 정렬하지 않는다
      expect(usageFirst).toContain('[{"service":"b"},{"service":"a"}]');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('사진 글자(#1514)', () => {
  it('HTTP 본문과 이벤트는 키를 대입한 순서가 달라도 같은 글자가 되고, 배열의 순서는 그대로다', () => {
    const disk = { commits: [], refs: [], status: [], files: {}, sessionJson: null };
    const docker = { mutating: [], atShutdown: [], readKinds: [], unknown: [] };
    const one = { http: [{ status: 200, body: { id: 's', checkpoints: [{ b: 1, a: 2 }, { a: 3 }] } }], events: { run: [{ type: 'status', status: 'ready' }] }, disk, docker };
    const other = { http: [{ body: { checkpoints: [{ a: 2, b: 1 }, { a: 3 }], id: 's' }, status: 200 }], events: { run: [{ status: 'ready', type: 'status' }] }, disk, docker };
    expect(photoText(other as never)).toBe(photoText(one as never));
    // 값이 다르거나 배열의 순서가 다르면 다른 사진이다
    expect(photoText({ ...one, http: [{ status: 200, body: { id: 's', checkpoints: [{ a: 3 }, { b: 1, a: 2 }] } }] } as never)).not.toBe(photoText(one as never));
    expect(photoText({ ...one, events: { run: [{ type: 'status', status: 'idle' }] } } as never)).not.toBe(photoText(one as never));
    // 맨 위 네 부분의 자리와 끝 줄바꿈은 그대로다
    expect(Object.keys(JSON.parse(photoText(one as never)) as object)).toEqual(['http', 'events', 'disk', 'docker']);
    expect(photoText(one as never).endsWith('}\n')).toBe(true);
  });
});

describe.concurrent.each([
  ['세션 터미널 경로 기준 사진(훅 호출)', terminalScenarios],
  ['desk 흐름 기준 사진(C1a: 만들기·멈추기·다시 켜기·목록·훅)', deskScenarios],
  ['스스로 훅을 부르는 가짜 CLI 기준 사진(#1358: Fleet·작업 분해의 터미널 레인)', agentScenarios],
] as const)('%s', (_name, list) => {
  for (const scenario of list) {
    it(
      `${scenario.name}: ${scenario.covers}`,
      async ({ expect }) => {
        const snapshot = await runScenario(scenario, startTarget);
        // 가짜 docker가 모르는 호출을 받았으면 시나리오가 빠뜨린 것이다 — 조용히 지나치지 않는다
        expect(snapshot.docker).toMatchObject({ unknown: [] });
        // 사진은 지금 값만 고정한다. 옳은 동작을 적은 시나리오는 그 기대를 먼저 본다
        expect(scenario.check?.(snapshot) ?? []).toEqual([]);
        await expect(photoText(snapshot)).toMatchFileSnapshot(baselinePath(scenario.name));
      },
      240_000,
    );
  }
});
