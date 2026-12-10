import { describe, expect, it } from 'vitest';
import { photoText, startFrontTarget, startNodeTarget, startRustTarget, type Target, type World } from './harness';
import { baselinePath, readBaseline } from './run-scenario';
import { runTerminalRouteScenario, terminalRouteScenarios } from './terminal-route-scenarios';

/**
 * 세션 터미널 라우트가 터미널을 열지 않는 요청에 내는 답의 기준 사진(ADR-278, #1601). 사진(`__baselines__/terminal-route-*.json`)은 Node 서버(앞단 + Node)가 낸 값으로 고정하고,
 * 같은 시나리오를 Rust 엔진(`--engine rust`, Node 없음)에 돌려 **같은 사진 파일과 글자까지 같아야** 통과한다. Rust 엔진은 건너뛰는 길이 없다.
 * 열기(`action:'open'`)의 성공 길은 이 컴퓨터 방식 시나리오(`opens:true`)만 사진에 있다. 이 시나리오는 관문 폴더를 만들므로 `disk.changed`가 비지 않는 것이 맞고 그 목록도 사진에 든다. 나머지 시나리오는 아무것도 만들지 않는다.
 * Node 쪽 사진을 새로 만들거나 갱신하는 것은 `pnpm test:baseline:update`다. 그때도 Rust 엔진은 방금 쓴 사진과 견준다.
 */
const startNode: (world: World) => Promise<Target> = process.env.STUDIO_BASELINE_TARGET === 'node' ? startNodeTarget : startFrontTarget;

describe('세션 터미널 라우트의 거절·구독 시나리오', () => {
  it('시나리오 이름은 하나씩이고 terminal-route-로 시작한다', () => {
    const names = terminalRouteScenarios.map((scenario) => scenario.name);
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) expect(name).toMatch(/^terminal-route-[a-z-]+$/);
  });

  describe.each(terminalRouteScenarios.map((scenario) => [scenario.name, scenario] as const))('%s', (_name, scenario) => {
    it(
      `${scenario.covers}`,
      async ({ expect }) => {
        const node = await runTerminalRouteScenario(scenario, startNode);
        // 터미널 요청은 세계의 파일을 바꾸지 않고 docker를 부르지 않는다. 사진과 별개로 먼저 본다
        // 열기 시나리오는 관문 폴더를 만들므로 `disk.changed`가 비지 않는다(목록은 사진에 든다). docker는 어느 시나리오도 부르지 않는다
        if (!scenario.opens) expect(node.disk).toEqual({ changed: [] });
        expect(node.docker).toMatchObject({ unknown: [], mutating: [], atShutdown: [] });
        await expect(photoText(node)).toMatchFileSnapshot(baselinePath(scenario.name));

        const rust = await runTerminalRouteScenario(scenario, startRustTarget);
        // 열기 시나리오는 관문 폴더를 만들므로 `disk.changed`가 비지 않는다(목록은 사진에 든다). docker는 어느 시나리오도 부르지 않는다
        if (!scenario.opens) expect(rust.disk).toEqual({ changed: [] });
        expect(rust.docker).toMatchObject({ unknown: [], mutating: [], atShutdown: [] });
        // Rust 엔진의 사진은 Node 서버가 낸 사진 파일과 같아야 한다
        expect(photoText(rust)).toBe(await readBaseline(scenario.name));
      },
      360_000,
    );
  });
});
