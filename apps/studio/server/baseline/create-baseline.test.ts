import { describe, expect, it } from 'vitest';
import { photoText, startFrontTarget, startNodeTarget, startRustTarget, type Target, type World } from './harness';
import { baselinePath, readBaseline } from './run-scenario';
import { createScenarios, runCreateScenario } from './create-scenarios';

/**
 * 세션 만들기가 요청을 거절하는 갈래의 기준 사진(ADR-258, #1525). 사진(`__baselines__/create-*.json`)은 Node 서버(앞단 + Node)가 낸 값으로 고정하고,
 * 같은 시나리오를 Rust 엔진(`--engine rust`, Node 없음)에 돌려 **같은 사진 파일과 글자까지 같아야** 통과한다. Rust 엔진은 건너뛰는 길이 없다:
 * 바이너리를 빌드하지 못하거나 뜨지 못하면 시험이 실패한다.
 * 모든 단계가 세션을 만들지 못하고 끝나므로(성공하는 요청은 Node가 세션을 만들고 Rust 엔진은 501이라 견줄 수 없다) 임시 세계에 바뀐 파일과 docker 호출이 없어야 한다.
 * 성공 길(만들기가 시작될 자리까지 오는 요청)의 501과 디스크·docker 불변은 `crates/jangseung-server/tests/engine_create.rs`가 고정한다.
 * Node 쪽 사진을 새로 만들거나 갱신하는 것은 `pnpm test:baseline:update`다. 그때도 Rust 엔진은 방금 쓴 사진과 견준다.
 */
const startNode: (world: World) => Promise<Target> = process.env.STUDIO_BASELINE_TARGET === 'node' ? startNodeTarget : startFrontTarget;

describe('세션 만들기의 거절 시나리오', () => {
  it('시나리오 이름은 하나씩이고 create-로 시작한다', () => {
    const names = createScenarios.map((scenario) => scenario.name);
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) expect(name).toMatch(/^create-[a-z-]+$/);
  });

  describe.each(createScenarios.map((scenario) => [scenario.name, scenario] as const))('%s', (_name, scenario) => {
    it(
      `${scenario.covers}`,
      async ({ expect }) => {
        const node = await runCreateScenario(scenario, startNode);
        // 사진과 별개로 먼저 본다: 바뀐 파일이 없고 docker를 하나도 부르지 않는다. 세션을 만든 단계가 있으면 여기서 걸린다
        expect(node.disk).toEqual({ changed: [] });
        expect(node.docker).toMatchObject({ unknown: [], mutating: [], atShutdown: [] });
        await expect(photoText(node)).toMatchFileSnapshot(baselinePath(scenario.name));

        const rust = await runCreateScenario(scenario, startRustTarget);
        expect(rust.disk).toEqual({ changed: [] });
        expect(rust.docker).toMatchObject({ unknown: [], mutating: [], atShutdown: [] });
        // Rust 엔진의 사진은 Node 서버가 낸 사진 파일과 같아야 한다
        expect(photoText(rust)).toBe(await readBaseline(scenario.name));
      },
      240_000,
    );
  });
});
