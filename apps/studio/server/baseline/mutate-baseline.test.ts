import { describe, expect, it } from 'vitest';
import { photoText, startFrontTarget, startNodeTarget, startRustTarget, type Target, type World } from './harness';
import { baselinePath, readBaseline } from './run-scenario';
import { mutateScenarios, runMutateScenario } from './mutate-scenarios';

/**
 * 보관 세션을 바꾸는 기준 사진(ADR-257, #1520). 멈춘 세션이 든 세션 폴더로 시작한 서버에 이름 바꾸기·멈추기·지우기를 보낸다.
 * 사진(`__baselines__/mutate-*.json`, `delete-*.json`)은 Node 서버(앞단 + Node)가 낸 값으로 고정하고, 같은 시나리오를 Rust 엔진(`--engine rust`, Node 없음)에 돌려 **같은 사진 파일과 글자까지 같아야** 통과한다.
 * Rust 엔진은 건너뛰는 길이 없다: 바이너리를 빌드하지 못하거나 뜨지 못하면 시험이 실패한다.
 * Node 쪽 사진을 새로 만들거나 갱신하는 것은 `pnpm test:baseline:update`다. 그때도 Rust 엔진은 방금 쓴 사진과 견준다.
 * 신뢰 기록 때문에 Rust 엔진이 501로 답하는 경우와 413은 Node와 다르거나 견줄 수 없어 사진이 아니라 `crates/jangseung-server/tests/engine_mutate.rs`가 맡는다.
 */
const startNode: (world: World) => Promise<Target> = process.env.STUDIO_BASELINE_TARGET === 'node' ? startNodeTarget : startFrontTarget;

describe('보관 세션을 바꾸는 시나리오', () => {
  it('시나리오 이름은 하나씩이고 mutate- 또는 delete-로 시작한다', () => {
    const names = mutateScenarios.map((scenario) => scenario.name);
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) expect(name).toMatch(/^(mutate|delete)-[a-z-]+$/);
  });

  describe.each(mutateScenarios.map((scenario) => [scenario.name, scenario] as const))('%s', (_name, scenario) => {
    it(
      `${scenario.covers}`,
      async ({ expect }) => {
        const node = await runMutateScenario(scenario, startNode);
        // 사진과 별개로 먼저 본다: docker를 하나도 부르지 않는다
        expect(node.docker).toMatchObject({ unknown: [], mutating: [], atShutdown: [] });
        await expect(photoText(node)).toMatchFileSnapshot(baselinePath(scenario.name));

        const rust = await runMutateScenario(scenario, startRustTarget);
        expect(rust.docker).toMatchObject({ unknown: [], mutating: [], atShutdown: [] });
        // Rust 엔진의 사진은 Node 서버가 낸 사진 파일과 같아야 한다
        expect(photoText(rust)).toBe(await readBaseline(scenario.name));
      },
      240_000,
    );
  });
});
