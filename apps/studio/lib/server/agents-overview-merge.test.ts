import { describe, expect, it } from 'vitest';
import { cardLines } from '../../../cli/src/desk/cards';
import { stripAnsi } from '../../../cli/src/desk/screen';
import { defaultSprite } from '../../../cli/src/desk/sprite';
import { DEFAULT_THEME } from '../../../cli/src/desk/theme';
import type { DeskItem } from '../../../cli/src/desk/types';
import type { MergePreviewEntry, SessionSnapshot } from '@/lib/studio-events';
import { buildAgentOverview, mergePreviewSummary } from './agents-overview';

// 병합 미리 재생(ADR-267)의 스냅샷 항목이 /api/agents 항목과 desk 카드까지 가는지 본다. 알림만이라 상태·확인 필요에는 영향이 없다
const NOW = Date.parse('2026-12-02T10:01:00.000Z');

function entry(over: Partial<MergePreviewEntry>): MergePreviewEntry {
  return { peer: 'bbbb', mine: 'a'.repeat(40), theirs: 'b'.repeat(40), state: 'clean', at: '2026-12-02T10:00:00.000Z', ...over };
}

function snapshot(mergePreview?: MergePreviewEntry[], status: SessionSnapshot['status'] = 'ready'): SessionSnapshot {
  return { id: 's1', projectId: 'orders', projectName: 'orders', workDir: '/tmp/orders', status, mode: 'claude-code', running: true, services: [], checkpoints: [], ...(mergePreview ? { mergePreview } : {}) };
}

function served(mergePreview?: MergePreviewEntry[], status: SessionSnapshot['status'] = 'ready'): DeskItem {
  const built = buildAgentOverview({ sessions: [{ snapshot: snapshot(mergePreview, status), recent: [], updatedAt: '2026-12-02T10:00:00.000Z', lastRequest: '주문' }], plans: [], fleets: [], now: NOW }).items[0]!;
  return JSON.parse(JSON.stringify(built)) as DeskItem;
}

describe('mergePreviewSummary', () => {
  it('충돌과 모름만 알리고 깨끗한 것만 있으면 없다', () => {
    expect(mergePreviewSummary(snapshot([entry({})]))).toBeUndefined();
    expect(mergePreviewSummary(snapshot())).toBeUndefined();
    expect(mergePreviewSummary(snapshot([]))).toBeUndefined();
    const files = Array.from({ length: 12 }, (_, i) => `f${i}.ts`);
    expect(mergePreviewSummary(snapshot([entry({ state: 'conflict', files, total: 12, peerLabel: '결제' }), entry({ peer: 'cccc', state: 'unknown', reason: '시간 초과' }), entry({ peer: 'dddd' })]))).toEqual({
      conflicts: [{ peer: 'bbbb', peerLabel: '결제', files: files.slice(0, 5), total: 12 }],
      unknown: [{ peer: 'cccc', reason: '시간 초과' }],
      clean: 1,
    });
  });

  it('멈춘 세션에는 낡은 표시를 보이지 않는다', () => {
    expect(mergePreviewSummary(snapshot([entry({ state: 'conflict', files: ['a'], total: 1 })], 'stopped'))).toBeUndefined();
  });
});

describe('목록 항목과 desk 카드', () => {
  it('충돌이 있어도 상태·확인 필요(attention)는 그대로다', () => {
    const plain = served();
    const conflicting = served([entry({ state: 'conflict', files: ['a.ts'], total: 1 })]);
    expect(conflicting.mergePreview).toEqual({ conflicts: [{ peer: 'bbbb', files: ['a.ts'], total: 1 }], unknown: [], clean: 0 });
    expect({ ...conflicting, mergePreview: undefined }).toEqual({ ...plain, mergePreview: undefined });
    expect(conflicting.attention).toBeUndefined();
  });

  it('카드 줄에 병합 충돌 수를 적고, 확인하지 못한 것은 충돌과 다르게 적는다', () => {
    const draw = (item: DeskItem) => cardLines({ item, selected: false, flagged: false, withLimits: false, sprite: defaultSprite('claude-code') }, 90, DEFAULT_THEME, NOW).map(stripAnsi).join('\n');
    expect(draw(served([entry({ state: 'conflict', files: ['a.ts'], total: 1 })]))).toContain('병합 충돌 1');
    const unknown = draw(served([entry({ state: 'unknown', reason: '시간 초과' })]));
    expect(unknown).toContain('병합 확인 못 함 1');
    expect(unknown).not.toContain('병합 충돌');
    expect(draw(served([entry({})]))).not.toContain('병합');
  });
});
