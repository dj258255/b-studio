import type { LoadedProject } from '@jangseung/spec';
import { describe, expect, it } from 'vitest';
import { checkDesignApproval, type DesignDocRecord } from './design-pipeline';
import { judge, toPageCheckSteps, type QaActionRecord, type QaDiagnostics, type QaReview } from './explore-qa';
import { buildContractSystem } from './lane-contracts';
import { routeModel, type ModelProfile } from './model-router';
import { servicesForFiles } from './services';

/**
 * Rust로 옮긴 순수 판정 다섯 개의 "옛 TS와 견주지 않는" 성질 시험. 옛 TS를 시험 안에 복사해 새 구현과 견주던 차등 시험
 * (`docs`(문서 템플릿은 #1560에서 지움)·`budget-routing`·`design-pipeline`·`explore-qa`·`plan-brief`·`services`의 `*-differential.test.ts`)은 #1347에서 지웠고,
 * 그 안에서 옛 구현과 무관하게 새 구현만 확인하던 시험을 여기에 옮겼다. 옛 구현과 견주던 기대값은 각 `*-vectors.test.ts`가 맡는다.
 */

describe('model-router: 참조 동일성', () => {
  it('참조 동일성: 고른 모델과 후보의 model은 입력 배열의 같은 객체다', () => {
    const profiles: ModelProfile[] = [
      { id: 'a', provider: 'anthropic', model: 'a', label: 'A', capabilities: ['tools'], contextWindow: 100000, pricing: { inputPerMillion: 1, outputPerMillion: 2 }, baselineQuality: 0.5, baselineLatencyMs: 1000, extra: { keep: 'me' } } as ModelProfile,
      { id: 'b', provider: 'openai', model: 'b', label: 'B', capabilities: ['tools'], contextWindow: 100000, pricing: { inputPerMillion: 1, outputPerMillion: 2 }, baselineQuality: 0.4, baselineLatencyMs: 1000 },
    ];
    const decision = routeModel(profiles, { prompt: 'hello', intent: 'build' });
    expect(decision.selected).toBe(profiles[0]);
    expect(decision.candidates.map((candidate) => candidate.model)).toEqual(profiles);
    expect(decision.candidates[0]!.model).toBe(profiles[0]);
    expect((decision.selected as unknown as { extra: unknown }).extra).toEqual({ keep: 'me' });
  });
});

describe('design-pipeline: 입력을 바꾸지 않는다', () => {
  it('입력으로 쓴 설계 기록 객체는 껍데기가 바꾸지 않고, 막는 기록은 같은 객체로 돌려준다', () => {
    const doc = { path: 'docs/design/01-a.md', number: 1, title: 't', requirementIds: ['R-1'], bundles: [], status: 'draft', createdAt: 'x', createdBy: 'y' } as unknown as DesignDocRecord;
    const before = JSON.stringify(doc);
    const result = checkDesignApproval(['R-1'], [doc]);
    expect(result.blockingDocs[0]).toBe(doc);
    expect(JSON.stringify(doc)).toBe(before);
  });
});

describe('explore-qa: 던지는 입력', () => {
  it('문자열로 바꿀 수 없는 text·key, 배열이 아닌 findings는 던진다(옛 구현도 던졌다)', () => {
    const bomb = { toString: () => { throw new Error('boom'); } };
    const fill = { index: 1, tool: 'qa_fill', ok: true, stableSelector: 'x', input: { text: bomb } } as unknown as QaActionRecord;
    const click = { index: 1, tool: 'qa_click', ok: true, stableSelector: 'x', input: { text: bomb } } as unknown as QaActionRecord;
    const failed = { index: 1, tool: 'qa_fill', ok: false, stableSelector: 'x', input: { text: bomb } } as unknown as QaActionRecord;
    expect(() => toPageCheckSteps([fill])).toThrow();
    // 쓰지 않는 자리의 값은 건드리지 않는다
    expect(() => toPageCheckSteps([click])).not.toThrow();
    expect(() => toPageCheckSteps([failed])).not.toThrow();
    const broken = { findings: undefined, stoppedBy: 'finish' } as unknown as QaReview;
    const clean = { consoleErrors: [], pageErrors: [], failedRequests: [], blockedRequests: [], horizontalOverflowPx: 0, accessibilityViolations: [] } as QaDiagnostics;
    expect(() => judge({}, clean, '', broken)).toThrow();
  });
});

describe('lane-contracts: 던지는 입력', () => {
  it('서비스 정의가 없는 프로젝트는 던진다(옛 구현도 던졌다)', () => {
    const broken = { spec: { name: 'x' }, managed: [['web', undefined]] } as unknown as LoadedProject;
    expect(() => buildContractSystem(broken)).toThrow();
  });
});

describe('services: 참조 동일성', () => {
  it('참조 동일성: unmatched는 입력 파일의 같은 문자열이다(짝 없는 서로게이트 이름도 그대로)', () => {
    const lone = 'zz/\ud800';
    const project = { managed: [['s', { path: 'a' }]], root: '/p', composePath: '/p/compose.yaml' } as unknown as LoadedProject;
    expect(servicesForFiles(project, [lone, 'a/x'])).toEqual({ services: ['s'], unmatched: [lone] });
  });
});
