import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { StudioClient } from '../desk/client';
import type { DeskItem } from '../desk/types';
import { diffEvents } from './commands';
import { FAKE_TOKEN, FakeStudio } from './fake-studio';
import { ctlMain } from './main';

let studio: FakeStudio;
beforeEach(async () => {
  studio = new FakeStudio();
  await studio.start();
});
afterEach(async () => {
  await studio.close();
});

async function run(args: string[]) {
  const out: string[] = [];
  const code = await ctlMain(args, { env: {}, out: (line) => out.push(line), err: () => {}, connect: async () => new StudioClient({ origin: `http://127.0.0.1:${studio.port}`, token: FAKE_TOKEN }) });
  return { code, out };
}

const preview = (): NonNullable<DeskItem['mergePreview']> => ({
  conflicts: [{ peer: 'peer-1', peerLabel: '결제 고치기', files: ['src/a.ts', 'src/b.ts'], total: 7 }],
  unknown: [{ peer: 'peer-2', reason: '2.39은 병합 재생을 지원하지 않습니다' }],
  clean: 1,
});

describe('status는 병합 미리 재생 결과를 보인다', () => {
  it('충돌만 확인 필요에 적고 확인 못 함은 따로 적고 --json에도 싣는다. 종료 코드는 그대로 0이다', async () => {
    const session = studio.addSession({ id: 'mine', mergePreview: preview() });
    const text = await run(['status', session.item.id]);
    expect(text.code).toBe(0);
    const all = text.out.join('\n');
    expect(all).toContain('확인 필요 1건');
    expect(all).toContain('세션 결제 고치기와 합치면 충돌하는 것으로 보입니다(7개: src/a.ts, src/b.ts …)');
    // 모름은 확인 필요에 세지 않고 사람용 줄로만 남는다
    expect(all).toContain('병합 확인 못 함: 세션 peer-2(2.39은 병합 재생을 지원하지 않습니다)');
    expect(all).not.toMatch(/- .*peer-2/);
    const json = JSON.parse((await run(['status', 'mine', '--json'])).out[0]!);
    expect(json.mergePreview).toEqual(preview());
    expect(json.needsAttention).toHaveLength(1);
  });

  it('결과가 없으면 아무 줄도 더하지 않는다', async () => {
    studio.addSession({ id: 'mine' });
    const text = await run(['status', 'mine']);
    expect(text.out.join('\n')).toContain('확인 필요 없음');
    expect(JSON.parse((await run(['status', 'mine', '--json'])).out[0]!)).not.toHaveProperty('mergePreview');
  });
});

describe('events는 병합 미리 재생이 바뀔 때 merge 이벤트를 낸다', () => {
  const item = (mergePreview?: DeskItem['mergePreview']): DeskItem => ({ kind: 'session', id: 's1', title: 't', projectName: 'demo', state: 'idle', lastActivityAt: '2026-12-02T00:00:00.000Z', ...(mergePreview ? { mergePreview } : {}) });

  it('충돌이 생기면 한 번, 그대로면 없음, 풀리면 다시 한 번', () => {
    const first = diffEvents(undefined, [item()], 'T0');
    expect(first.events.map((event) => event.type)).toEqual(['snapshot']);
    const appeared = diffEvents(first.next, [item(preview())], 'T1');
    expect(appeared.events).toMatchObject([{ type: 'merge', session: 's1', conflicts: ['peer-1'], unknown: ['peer-2'] }]);
    expect(diffEvents(appeared.next, [item(preview())], 'T2').events).toEqual([]);
    const resolved = diffEvents(appeared.next, [item()], 'T3');
    expect(resolved.events).toMatchObject([{ type: 'merge', conflicts: [], unknown: [] }]);
  });
});
