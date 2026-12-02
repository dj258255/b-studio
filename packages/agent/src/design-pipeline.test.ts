import { describe, expect, it } from 'vitest';
import {
  checkDesignApproval,
  DesignDocRecordSchema,
  designPipelineDocPath,
  designPipelineSidecarPath,
  reviewIndependence,
  type DesignDocRecord,
} from './design-pipeline';

describe('designPipelineDocPath · designPipelineSidecarPath', () => {
  it('경로는 docs/design/NN-제목.md이다', () => {
    expect(designPipelineDocPath(1, '채팅 입력 설계')).toBe('docs/design/01-채팅-입력-설계.md');
  });

  it('사이드카 경로는 .meta.json으로 바꾼다', () => {
    expect(designPipelineSidecarPath('docs/design/01-a.md')).toBe('docs/design/01-a.meta.json');
  });
});

function design(overrides: Partial<DesignDocRecord> = {}): DesignDocRecord {
  return {
    path: 'docs/design/01-a.md',
    number: 1,
    title: '채팅 입력',
    requirementIds: ['R1', 'R2'],
    bundles: [],
    status: 'draft',
    createdAt: '2026-01-01T00:00:00.000Z',
    createdBy: 'tester',
    ...overrides,
  };
}

describe('DesignDocRecordSchema', () => {
  it('유효한 레코드를 받아들인다', () => {
    expect(() => DesignDocRecordSchema.parse(design())).not.toThrow();
  });

  it('status가 draft·approved가 아니면 거부한다', () => {
    expect(() => DesignDocRecordSchema.parse({ ...design(), status: 'done' })).toThrow();
  });
});

describe('checkDesignApproval', () => {
  it('요청에 언급된 요구사항을 다루는 설계가 없으면 막지 않는다(옵트인)', () => {
    const result = checkDesignApproval(['R9'], [design()]);
    expect(result.blocked).toBe(false);
  });

  it('요청 안의 요구사항 id가 승인되지 않은 설계에 걸리면 막는다', () => {
    const result = checkDesignApproval(['R1'], [design({ status: 'draft' })]);
    expect(result.blocked).toBe(true);
    expect(result.blockingDocs).toHaveLength(1);
  });

  it('그 설계가 승인됐으면 막지 않는다', () => {
    const result = checkDesignApproval(['R1'], [design({ status: 'approved', approvedBy: 'owner', approvedAt: '2026-01-02T00:00:00.000Z' })]);
    expect(result.blocked).toBe(false);
  });

  it('요청에 요구사항 id가 전혀 없으면 막지 않는다', () => {
    expect(checkDesignApproval([], [design()]).blocked).toBe(false);
  });
});

describe('reviewIndependence', () => {
  it('같은 계열이면 same-family', () => {
    expect(reviewIndependence('claude', 'claude')).toBe('same-family');
  });
  it('다른 계열이면 independent', () => {
    expect(reviewIndependence('claude', 'openai')).toBe('independent');
  });
  it('어느 한쪽이라도 모르면 unknown', () => {
    expect(reviewIndependence('claude', 'unknown')).toBe('unknown');
    expect(reviewIndependence('unknown', 'openai')).toBe('unknown');
  });
});

