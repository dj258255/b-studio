import { describe, expect, it } from 'vitest';
import { photoText, startFrontTarget, startNodeTarget, startRustTarget, type Target, type World } from './harness';
import { baselinePath, readBaseline } from './run-scenario';
import { recoverScenarios, runRecoverScenario } from './recover-scenarios';

/**
 * 복구가 치우는 기준 사진(ADR-256, #1518). 이전 서버가 남긴 세션(ready·idle)이 든 세션 폴더로 시작한 서버가 정리하는 것을 고정한다.
 * 읽기 사진(`read-baseline.test.ts`)은 읽기만 하는 서버를 전제로 `mutating: []`·`disk.changed: []`를 강제하므로 쓰는 시나리오는 이 파일에 따로 둔다.
 * 사진(`__baselines__/recover-*.json`)은 Node 서버(앞단 + Node)가 낸 값으로 고정하고, 같은 시나리오를 Rust 엔진(`--engine rust`, Node 없음)에 돌려 **같은 사진 파일과 글자까지 같아야** 통과한다.
 * Rust 엔진은 건너뛰는 길이 없다: 바이너리를 빌드하지 못하거나 뜨지 못하면 시험이 실패한다.
 * Node 쪽 사진을 새로 만들거나 갱신하는 것은 `pnpm test:baseline:update`다. 그때도 Rust 엔진은 방금 쓴 사진과 견준다.
 */
const startNode: (world: World) => Promise<Target> = process.env.STUDIO_BASELINE_TARGET === 'node' ? startNodeTarget : startFrontTarget;

describe('복구가 치우는 시나리오', () => {
  it('시나리오 이름은 하나씩이고 recover-로 시작한다', () => {
    const names = recoverScenarios.map((scenario) => scenario.name);
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) expect(name).toMatch(/^recover-[a-z-]+$/);
  });

  describe.each(recoverScenarios.map((scenario) => [scenario.name, scenario] as const))('%s', (_name, scenario) => {
    it(
      `${scenario.covers}`,
      async ({ expect }) => {
        const node = await runRecoverScenario(scenario, startNode);
        // 사진과 별개로 먼저 본다: 서버가 다시 쓰는 저장 파일, docker를 부르는지, 알 수 없는 docker 호출이 없는지
        const disk = node.disk as { changed: string[] };
        expect(disk.changed).toEqual(scenario.expect.rewrites);
        const docker = node.docker as { unknown: string[]; mutating: string[]; atShutdown: string[] };
        expect(docker.unknown).toEqual([]);
        expect(docker.atShutdown).toEqual([]);
        expect(docker.mutating.length > 0).toBe(scenario.expect.callsDocker);
        await expect(photoText(node)).toMatchFileSnapshot(baselinePath(scenario.name));

        const rust = await runRecoverScenario(scenario, startRustTarget);
        // Rust 엔진의 사진은 Node 서버가 낸 사진 파일과 같아야 한다
        expect(photoText(rust)).toBe(await readBaseline(scenario.name));
      },
      240_000,
    );
  });
});
