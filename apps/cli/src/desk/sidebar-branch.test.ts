import { describe, expect, it } from 'vitest';
import { stringWidth, stripAnsi } from './screen';
import { sidebarRows } from './sidebar';
import { DEFAULT_THEME } from './theme';
import type { DeskItem } from './types';

// #1675: 사이드바 세션 줄 아래에 세션의 브랜치와 바뀐 파일 개수를 보인다. 모르면 보이지 않는다(가짜 값 금지)
const NOW = Date.parse('2026-12-07T12:00:00Z');
const item = (patch: Partial<DeskItem> = {}): DeskItem => ({ kind: 'session', id: 'a', title: '주문 모듈 리팩터링', projectName: 'shop', state: 'working', backend: 'claude-code', lastActivityAt: new Date(NOW - 30_000).toISOString(), workingSince: new Date(NOW - 23 * 60_000).toISOString(), ...patch });
const rows = (target: DeskItem, width = 32) => sidebarRows([target], 0, new Map(), width, new Set(), DEFAULT_THEME, new Set(), NOW).map((row) => ({ ...row, plain: stripAnsi(row.text) }));
const detail = (target: DeskItem, width = 32) => {
  const all = rows(target, width);
  const at = all.findIndex((row) => row.item === 0);
  return { head: all[at]!, next: all[at + 1]!, all };
};

describe('사이드바: 세션의 브랜치와 바뀐 파일 개수', () => {
  it('브랜치와 바뀐 파일 개수를 세션 줄 아래에 보인다', () => {
    const { next } = detail(item({ branch: 'b-studio/shop-x4', pendingFiles: 3 }));
    expect(next.plain).toContain('b-studio/shop-x4');
    expect(next.plain).toContain('파일 3');
    expect(next.item).toBe(0);
    expect(stringWidth(next.plain)).toBe(32);
  });

  it('0개는 "변경 없음"으로 보인다(모름과 다르다)', () => {
    expect(detail(item({ branch: 'main', pendingFiles: 0 })).next.plain).toContain('변경 없음');
  });

  it('브랜치를 모르면 개수만, 개수를 모르면 브랜치만 보이고 가짜 값은 없다', () => {
    const onlyCount = detail(item({ pendingFiles: 2 })).next.plain;
    expect(onlyCount).toContain('파일 2');
    expect(onlyCount).not.toContain('?');
    const onlyBranch = detail(item({ branch: 'feat/x' })).next.plain;
    expect(onlyBranch).toContain('feat/x');
    expect(onlyBranch).not.toMatch(/파일|변경 없음|\b0\b/);
  });

  it('둘 다 모르면 줄을 더하지 않는다', () => {
    const plain = rows(item()).map((row) => row.plain);
    expect(plain.some((line) => line.includes('파일') || line.includes('변경 없음'))).toBe(false);
    expect(rows(item()).length).toBe(rows(item({ branch: 'm', pendingFiles: 1 })).length - 1);
  });

  it('좁으면 브랜치를 …로 줄이고 개수는 온전히 남긴다. 세션 줄(상태·이름)은 그대로다', () => {
    const wide = detail(item({ branch: 'b-studio/shop-abcdefghijklmnop', pendingFiles: 12 }), 50);
    for (const width of [22, 24, 28]) {
      const { head, next } = detail(item({ branch: 'b-studio/shop-abcdefghijklmnop', pendingFiles: 12 }), width);
      expect(stringWidth(next.plain)).toBe(width);
      expect(next.plain).toContain('파일 12');
      expect(next.plain).toContain('…');
      expect(head.plain).toContain('◐');
      expect(head.plain).toContain('주문');
    }
    expect(wide.next.plain).toContain('b-studio/shop-abcdefghijklmnop');
    // 브랜치가 들어갈 자리가 없을 만큼 좁으면 개수만 남는다
    const tiny = detail(item({ branch: 'b-studio/shop-abcdefghijklmnop', pendingFiles: 12 }), 16);
    expect(tiny.next.plain).toContain('파일 12');
    expect(tiny.next.plain).not.toContain('b-studio');
    expect(stringWidth(tiny.next.plain)).toBe(16);
  });

  it('한글 브랜치 이름도 폭을 넘지 않는다(한글 2칸)', () => {
    const { next } = detail(item({ branch: '기능/주문-목록-정리-작업', pendingFiles: 7 }), 22);
    expect(stringWidth(next.plain)).toBe(22);
    expect(next.plain).toContain('파일 7');
  });

  it('브랜치 이름의 제어 문자·줄바꿈은 화면에 새지 않는다', () => {
    const { next } = detail(item({ branch: 'bad\x1b[31m\nname', pendingFiles: 1 }));
    expect(next.text).not.toContain('\x1b[31m');
    expect(next.plain).not.toContain('\n');
  });

  it('서브에이전트 줄은 이 줄 아래에 이어진다', () => {
    const target = item({ branch: 'm', pendingFiles: 1, agents: [{ id: 's1', name: 'Explore', type: 'Explore', kind: 'subagent', state: 'working', tokens: { inputTokens: 1, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } }] });
    const all = rows(target);
    const at = all.findIndex((row) => row.item === 0);
    expect(all[at + 1]!.plain).toContain('파일 1');
    expect(all[at + 2]!.agent).toBe('s1');
  });
});
