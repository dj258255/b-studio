import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { StudioClient } from '../desk/client';
import { ctlMain } from './main';
import { FAKE_TOKEN, FakeStudio } from './fake-studio';

// 세션이 일하는 브랜치가 `ls`·`status`에 실린다(#1674 지침의 "결과는 git에서 읽음")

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
  const code = await ctlMain(args, {
    env: {},
    out: (line) => out.push(line),
    err: () => {},
    connect: async () => new StudioClient({ origin: `http://127.0.0.1:${studio.port}`, token: FAKE_TOKEN }),
  });
  return { code, out };
}

describe('브랜치', () => {
  it('ls·status의 JSON과 사람용 글에 실리고, 제어 문자는 거른다', async () => {
    const session = studio.addSession({ branch: 'studio/s1-주문\u001b[2J' });
    const list = JSON.parse((await run(['ls', '--json'])).out[0]!);
    expect(list[0].branch).toBe('studio/s1-주문');
    const json = JSON.parse((await run(['status', session.item.id, '--json'])).out[0]!);
    expect(json.branch).toBe('studio/s1-주문');
    const text = (await run(['status', session.item.id])).out.join('\n');
    expect(text).toContain('브랜치 studio/s1-주문');
    expect(text).not.toContain('\u001b');
  });

  it('모르면(옛 서버) 싣지 않는다', async () => {
    const session = studio.addSession();
    expect((await run(['status', session.item.id, '--json'])).out[0]).not.toContain('"branch"');
    expect((await run(['status', session.item.id])).out.join('\n')).not.toContain('브랜치');
  });
});
