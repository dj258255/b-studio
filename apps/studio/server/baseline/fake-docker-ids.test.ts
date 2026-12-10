import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';

const run = promisify(execFile);
const FAKE = path.join(import.meta.dirname, 'fake-docker.mjs');

// #1774: `compose ps --quiet`가 id 파일을 다시 쓰는 동안 겹친 `inspect`가 빈 파일을 읽어 JSON 해석에 실패했다(리눅스 CI의 기준 사진에 "Unexpected end of JSON input"이 찍힘)
describe('가짜 docker의 컨테이너 id 기록', () => {
  let dir: string | undefined;
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('id를 다시 적는 호출과 inspect가 겹쳐도 inspect가 실패하지 않는다', async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'bsb-ids-'));
    await writeFile(path.join(dir, 'docker-scenario.json'), '{}');
    const id = createHash('sha256').update('p/app').digest('hex');
    const docker = (...args: string[]) => run(process.execPath, [FAKE, dir!, ...args], { timeout: 20_000 });
    await docker('compose', '--project-name', 'p', 'ps', '--quiet');
    const failures: string[] = [];
    for (let round = 0; round < 20; round++) {
      const calls = Array.from({ length: 24 }, (_, i) =>
        i % 2 === 0
          ? docker('compose', '--project-name', 'p', 'ps', '--quiet').then(() => undefined)
          : docker('inspect', id).then(({ stdout }) => {
              const [row] = JSON.parse(stdout) as Array<{ Name: string }>;
              if (row.Name !== '/p-app-1') failures.push(`이름이 다릅니다: ${row.Name}`);
            }),
      );
      for (const result of await Promise.allSettled(calls)) {
        if (result.status === 'rejected') failures.push(String((result.reason as { stderr?: string }).stderr ?? result.reason).slice(0, 300));
      }
    }
    expect(failures).toEqual([]);
  }, 120_000);
});
