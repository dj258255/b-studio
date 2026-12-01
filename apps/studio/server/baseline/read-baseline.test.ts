import { describe, expect, it } from 'vitest';
import { photoText, startFrontTarget, startNodeTarget, startRustTarget, type Target, type World } from './harness';
import { baselinePath, readBaseline } from './run-scenario';
import { readScenarios, runReadScenario } from './read-scenarios';

/**
 * 읽기 기준 사진(ADR-255, #1515). 저장된 세션 폴더로 시작한 서버에 읽기 요청만 보낸다.
 * 사진(`__baselines__/read-*.json`)은 Node 서버(앞단 + Node)가 낸 값으로 고정하고, 같은 시나리오를 Rust 엔진(`--engine rust`, Node 없음)에 돌려 **같은 사진 파일과 글자까지 같아야** 통과한다.
 * Rust 엔진은 건너뛰는 길이 없다: 바이너리를 빌드하지 못하거나 뜨지 못하면 시험이 실패한다.
 * Node 쪽 사진을 새로 만들거나 갱신하는 것은 `pnpm test:baseline:update`다. 그때도 Rust 엔진은 방금 쓴 사진과 견준다.
 */
const startNode: (world: World) => Promise<Target> = process.env.STUDIO_BASELINE_TARGET === 'node' ? startNodeTarget : startFrontTarget;

describe('읽기 시나리오', () => {
  it('시나리오 이름은 하나씩이고 read-로 시작한다', () => {
    const names = readScenarios.map((scenario) => scenario.name);
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) expect(name).toMatch(/^read-[a-z-]+$/);
  });

  describe.concurrent.each(readScenarios.map((scenario) => [scenario.name, scenario] as const))('%s', (_name, scenario) => {
    it(
      `${scenario.covers}`,
      async ({ expect }) => {
        const node = await runReadScenario(scenario, startNode);
        // 읽기만 하므로 docker를 부르지 않고, 세션 폴더에 쓰지 않는다. 이 둘을 사진과 별개로 먼저 본다
        expect(node.docker).toMatchObject({ unknown: [], mutating: [], atShutdown: [] });
        expect(node.disk).toMatchObject({ changed: [] });
        await expect(photoText(node)).toMatchFileSnapshot(baselinePath(scenario.name));

        const rust = await runReadScenario(scenario, startRustTarget);
        expect(rust.docker).toMatchObject({ unknown: [], mutating: [], atShutdown: [] });
        // Rust 엔진의 사진은 Node 서버가 낸 사진 파일과 같아야 한다
        expect(photoText(rust)).toBe(await readBaseline(scenario.name));
      },
      240_000,
    );
  });
});
