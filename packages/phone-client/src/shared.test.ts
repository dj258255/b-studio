import { describe, expect, it } from 'vitest';
import { keyBytes, markOf, pasteText, PHASE_LABEL, phaseOf, reacted, typeBlock, type PhaseItem } from './shared';

const item = (patch: Partial<PhaseItem> = {}): PhaseItem => ({ id: 'a', state: 'idle', lastActivityAt: '2026-11-30T00:00:00Z', terminal: { cli: 'up' }, ...patch });

describe('추정 상태(ADR-304)', () => {
  const working = (terminal: PhaseItem['terminal']) => item({ state: 'working', terminal });

  it('작업 중이고 서버가 끊긴 듯하다고 알리면 interrupted다. 라벨은 추정임을 밝힌다', () => {
    expect(phaseOf(working({ cli: 'up', inferred: 'interrupted' }))).toBe('interrupted');
    expect(PHASE_LABEL.interrupted).toBe('끊긴 듯함(추정)');
    expect(phaseOf(working({ cli: 'up' }))).toBe('working');
  });

  it('사람을 기다리는 창·오류·끝남이 추정보다 앞서고, 작업 중이 아닌 세션에는 걸리지 않는다', () => {
    expect(phaseOf(working({ cli: 'up', waiting: 'permission', inferred: 'interrupted' }))).toBe('permission');
    expect(phaseOf(item({ state: 'error', terminal: { cli: 'up', inferred: 'interrupted' } }))).toBe('error');
    expect(phaseOf(item({ state: 'stopped', terminal: { cli: 'up', inferred: 'interrupted' } }))).toBe('done');
    expect(phaseOf(item({ state: 'idle', terminal: { cli: 'up', inferred: 'interrupted' } }))).toBe('idle');
  });

  it('추정에서 작업 중으로 돌아간 것은 보낸 글에 CLI가 반응한 것이다(훅이 표시를 지웠다)', () => {
    const before = markOf(working({ cli: 'up', inferred: 'interrupted' }));
    expect(reacted(before, working({ cli: 'up', inferred: 'interrupted' }))).toBe(false);
    expect(reacted(before, working({ cli: 'up' }))).toBe(true);
  });
});

describe('입력 규칙(CLI의 send·keys와 같은 규칙)', () => {
  it('권한·질문·입력 요구 창에서는 글을 막고 키는 허용한다', () => {
    for (const waiting of ['permission', 'question', 'input'] as const) {
      const waiter = item({ terminal: { cli: 'up', waiting } });
      expect(typeBlock(waiter, 'text')).toBe(waiting === 'permission' ? 'permission' : 'input');
      expect(typeBlock(waiter, 'keys')).toBeUndefined();
    }
    expect(typeBlock(item(), 'text')).toBeUndefined();
  });

  it('끝난 세션과 CLI가 없는 터미널(셸일 수 있다, 모르면 막는다)에는 아무것도 보내지 않는다', () => {
    expect(typeBlock(item({ state: 'done' }), 'keys')).toBe('ended');
    expect(typeBlock(item({ terminal: { cli: 'down' } }), 'text')).toBe('no-cli');
    expect(typeBlock(item({ terminal: undefined }), 'keys')).toBe('no-cli');
  });

  it('붙여넣기 표지와 제어 글자는 글에서 지운다', () => {
    expect(pasteText('a\x1b[201~b\x1b[200~c\x1b[31md\x00e\r\nf')).toBe('abc[31mde\nf');
  });

  it('키 이름: 모르는 이름은 undefined, 한 글자는 그대로', () => {
    expect(keyBytes('Enter')).toBe('\r');
    expect(keyBytes('esc')).toBe('\x1b');
    expect(keyBytes('Up')).toBe('\x1b[A');
    expect(keyBytes('1')).toBe('1');
    expect(keyBytes('엔터')).toBeUndefined();
    expect(keyBytes('nope')).toBeUndefined();
  });

  it('상태 판정과 반응 확인', () => {
    expect(phaseOf(item({ state: 'working', terminal: { cli: 'up', waiting: 'permission' } }))).toBe('permission');
    const before = markOf(item({ state: 'working', workingSince: 't1' }));
    expect(reacted(before, item({ state: 'working', workingSince: 't1' }))).toBe(false);
    expect(reacted(before, item({ state: 'working', workingSince: 't2' }))).toBe(true);
    // 이미 작업 중이었어도 권한·질문·입력 창으로 넘어가면 반응이다
    for (const waiting of ['permission', 'question', 'input'] as const) expect(reacted(before, item({ state: 'working', workingSince: 't1', terminal: { cli: 'up', waiting } }))).toBe(true);
  });
});

describe('React Native에서 도는 코드는 Node 전용 부품을 쓰지 않는다', () => {
  it('시험이 아닌 소스에 Buffer·node: 불러오기가 없다', async () => {
    const { readdirSync, readFileSync } = await import('node:fs');
    const dir = new URL('.', import.meta.url);
    for (const name of readdirSync(dir).filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts'))) {
      const text = readFileSync(new URL(name, dir), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      expect(text, name).not.toMatch(/\bBuffer\b|from 'node:|require\(/);
    }
  });
});
