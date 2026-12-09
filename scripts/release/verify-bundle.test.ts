import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkSha256File, checkVersionOutput, serverCommand, waitForHealth } from './verify-bundle.mjs';

describe('checkSha256File', () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'verify-bundle-test-'));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const digestOf = (text: string) => createHash('sha256').update(text).digest('hex');

  it('묶음과 .sha256 파일의 해시·파일 이름이 맞으면 통과한다', () => {
    const archive = path.join(dir, 'jangseung-1.0.0-darwin-arm64.tar.gz');
    writeFileSync(archive, 'bundle-bytes');
    writeFileSync(`${archive}.sha256`, `${digestOf('bundle-bytes')}  jangseung-1.0.0-darwin-arm64.tar.gz\n`);
    expect(checkSha256File(archive)).toBe(digestOf('bundle-bytes'));
  });

  it('해시가 다르면 거절한다', () => {
    const archive = path.join(dir, 'a.tar.gz');
    writeFileSync(archive, 'x');
    writeFileSync(`${archive}.sha256`, `${'0'.repeat(64)}  a.tar.gz\n`);
    expect(() => checkSha256File(archive)).toThrow(/sha256/);
  });

  it('파일 이름이 다르거나 줄 모양이 틀리면 거절한다', () => {
    const archive = path.join(dir, 'b.tar.gz');
    writeFileSync(archive, 'x');
    writeFileSync(`${archive}.sha256`, `${digestOf('x')}  other.tar.gz\n`);
    expect(() => checkSha256File(archive)).toThrow();
    writeFileSync(`${archive}.sha256`, 'garbage\n');
    expect(() => checkSha256File(archive)).toThrow();
    writeFileSync(`${archive}.sha256`, '');
    expect(() => checkSha256File(archive)).toThrow();
  });

  it('.sha256 파일이 없으면 거절한다', () => {
    const archive = path.join(dir, 'c.tar.gz');
    writeFileSync(archive, 'x');
    mkdirSync(path.join(dir, 'unused'), { recursive: true });
    expect(() => checkSha256File(archive)).toThrow();
  });
});

describe('checkVersionOutput', () => {
  it('출력이 기대 버전 한 줄과 정확히 같을 때만 통과한다', () => {
    expect(() => checkVersionOutput('0.1.0\n', '0.1.0')).not.toThrow();
    expect(() => checkVersionOutput('0.1.0', '0.1.0')).not.toThrow();
  });

  it('다른 버전·덧붙은 글·빈 출력은 거절한다', () => {
    expect(() => checkVersionOutput('0.4.0\n', '0.1.0')).toThrow();
    expect(() => checkVersionOutput('0.1.0-rc.1\n', '0.1.0')).toThrow();
    expect(() => checkVersionOutput('jangseung 0.1.0\n', '0.1.0')).toThrow();
    expect(() => checkVersionOutput('0.1.0\nextra\n', '0.1.0')).toThrow();
    expect(() => checkVersionOutput('', '0.1.0')).toThrow();
  });
});

describe('serverCommand', () => {
  it('앞단과 묶음의 node·tsx·서버 진입점을 절대 경로 인자 배열로 만든다', () => {
    const cmd = serverCommand({ bundle: '/b/jangseung', port: 4567, runDir: '/r' });
    expect(cmd.command).toBe('/b/jangseung/app/target/release/jangseung-server');
    expect(cmd.args).toEqual([
      '--hostname', '127.0.0.1', '--port', '4567', '--run-dir', '/r', '--',
      '/b/jangseung/node/bin/node',
      '/b/jangseung/app/node_modules/tsx/dist/cli.mjs',
      '--tsconfig', '/b/jangseung/app/apps/studio/tsconfig.json',
      '/b/jangseung/app/apps/studio/server/main.ts',
    ]);
  });

  it('포트가 정수가 아니거나 범위 밖이면 거절한다', () => {
    for (const port of [0, -1, 70000, 1.5, Number.NaN]) {
      expect(() => serverCommand({ bundle: '/b', port, runDir: '/r' }), String(port)).toThrow();
    }
  });
});

describe('waitForHealth', () => {
  const fast = { intervalMs: 1, timeoutMs: 200 };

  it('200이 오면 통과한다', async () => {
    let calls = 0;
    const fetchFn = async () => new Response('{}', { status: ++calls < 3 ? 503 : 200 });
    await expect(waitForHealth('http://x/api/health', { ...fast, fetchFn })).resolves.toBeUndefined();
    expect(calls).toBe(3);
  });

  it('연결이 거절돼도 기다리다가 200이 오면 통과한다', async () => {
    let calls = 0;
    const fetchFn = async () => {
      if (++calls < 2) throw new Error('ECONNREFUSED');
      return new Response('{}', { status: 200 });
    };
    await expect(waitForHealth('http://x/api/health', { ...fast, fetchFn })).resolves.toBeUndefined();
  });

  it('200이 아닌 응답만 이어지면 시간 초과로 거절한다(204도 통과가 아니다)', async () => {
    for (const status of [204, 404, 500]) {
      const fetchFn = async () => new Response(null, { status });
      await expect(waitForHealth('http://x/api/health', { ...fast, fetchFn }), String(status)).rejects.toThrow(/health/);
    }
  });

  it('서버 프로세스가 먼저 끝났다고 알리면 기다리지 않고 거절한다', async () => {
    const fetchFn = async () => {
      throw new Error('ECONNREFUSED');
    };
    await expect(waitForHealth('http://x/api/health', { intervalMs: 1, timeoutMs: 60_000, fetchFn, exited: () => 'exit 1' })).rejects.toThrow(/exit 1/);
  });
});
