import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { StudioClient } from '../desk/client';
import type { DeskItem } from '../desk/types';
import { diffEvents } from './commands';
import { ctlMain } from './main';
import { FAKE_TOKEN, FakeStudio } from './fake-studio';

// 체크포인트의 변경이 크다는 알림(ADR-269)이 `studio status`·`events`에 보인다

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
  const err: string[] = [];
  const code = await ctlMain(args, {
    env: {},
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    timing: { enterGapMs: 10, confirmPollMs: 40, confirmMs: 500, settleMs: 120, keyGapMs: 5, readSettleMs: 60, watch: { pollMs: 50, retryMs: 20 } },
    connect: async () => new StudioClient({ origin: `http://127.0.0.1:${studio.port}`, token: FAKE_TOKEN }),
  });
  return { code, out, err };
}

describe('status', () => {
  it('크면 확인 필요에 한 줄이 있고 JSON에도 실린다(제어 문자는 거른다)', async () => {
    const session = studio.addSession({ changeSize: { files: 25, lines: 480, top: 'src/a.ts\u001b[2J\u0007' } });
    const text = (await run(['status', session.item.id])).out.join('\n');
    expect(text).toContain('확인 필요 1건');
    expect(text).toContain('최근 체크포인트의 변경이 큽니다: 파일 25개, 480줄');
    expect(text).not.toContain('\u001b');
    const json = JSON.parse((await run(['status', session.item.id, '--json'])).out[0]!);
    expect(json.changeSize).toEqual({ files: 25, lines: 480, top: expect.stringContaining('src/a.ts') });
    expect(JSON.stringify(json.changeSize)).not.toContain('\\u001b');
    expect(json.needsAttention).toEqual([expect.stringContaining('최근 체크포인트의 변경이 큽니다')]);
  });

  it('없으면 확인 필요에 들지 않는다', async () => {
    const session = studio.addSession();
    expect((await run(['status', session.item.id, '--json'])).out[0]).not.toContain('changeSize');
  });
});

describe('events의 차이', () => {
  const item = (patch: Partial<DeskItem> = {}): DeskItem => ({ kind: 'session', id: 's1', title: 't', projectName: 'p', state: 'working', lastActivityAt: '2026-12-02T10:00:00Z', gate: { state: 'passed', checkpoints: 1 }, ...patch });
  const big = (sha: string) => ({ changeSize: { sha, files: 25, lines: 30, top: 'a.ts' } });

  it('새 체크포인트가 크다고 알려질 때 한 줄을 낸다. 같은 체크포인트의 표시가 이어지면 줄을 더하지 않는다', () => {
    const first = diffEvents(undefined, [item()], 'T0');
    const second = diffEvents(first.next, [item(big('aaa'))], 'T1');
    expect(second.events).toEqual([expect.objectContaining({ type: 'change_size', session: 's1', changeSize: { files: 25, lines: 30, top: 'a.ts' } })]);
    expect(diffEvents(second.next, [item(big('aaa'))], 'T2').events).toEqual([]);
  });

  it('다음 체크포인트도 크면 다시 한 줄을 낸다. 작아져서 표시가 사라지는 것은 줄이 아니다', () => {
    let step = diffEvents(undefined, [item(big('aaa'))], 'T0');
    step = diffEvents(step.next, [item(big('bbb'))], 'T1');
    expect(step.events.map((line) => line.type)).toEqual(['change_size']);
    step = diffEvents(step.next, [item()], 'T2');
    expect(step.events).toEqual([]);
  });
});
