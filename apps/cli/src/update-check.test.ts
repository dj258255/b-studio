import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readdir, rm, stat, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { cachedUpdate, checkUpdate, compareSemver, fetchLatestVersion, parseSemver, readUpdateState, updateCheckEnabled, updateNoticeLine, writeUpdateState, CHECK_INTERVAL_MS, FAILURE_BACKOFF_MS, type CheckDeps, type LatestResult } from './update-check';

const REPO = 'acme/tool';
const cmp = (a: string, b: string) => compareSemver(parseSemver(a)!, parseSemver(b)!);

describe('semver', () => {
  it('엄격한 꼴만 받는다', () => {
    for (const ok of ['0.0.0', '1.2.3', '10.20.30', '1.0.0-rc.1', '1.0.0-0.3.7', '1.0.0-x-y-z.--', '1.0.0-alpha']) expect(parseSemver(ok), ok).toBeDefined();
    for (const bad of ['', 'v1.2.3', '1.2', '1.2.3.4', '01.2.3', '1.02.3', '1.2.3+build', '1.2.3-', '1.2.3-01', '1.2.3-a..b', '1.2.3 ', ' 1.2.3', '1.2.3\n', '99999999999999999999.0.0', '1.2.3-rc.1/../x']) expect(parseSemver(bad), JSON.stringify(bad)).toBeUndefined();
  });

  it('semver 2.0.0 우선순위를 따른다(사전 배포 판은 안정판보다 낮다)', () => {
    const order = ['1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-alpha.beta', '1.0.0-beta', '1.0.0-beta.2', '1.0.0-beta.11', '1.0.0-rc.1', '1.0.0', '1.0.1', '1.1.0', '2.0.0'];
    for (let i = 0; i < order.length; i += 1) {
      expect(cmp(order[i]!, order[i]!)).toBe(0);
      for (let j = i + 1; j < order.length; j += 1) {
        expect(cmp(order[i]!, order[j]!), `${order[i]} < ${order[j]}`).toBeLessThan(0);
        expect(cmp(order[j]!, order[i]!)).toBeGreaterThan(0);
      }
    }
    // 숫자는 크기로 비교한다(문자열 비교가 아니다)
    expect(cmp('0.10.0', '0.9.0')).toBeGreaterThan(0);
  });
});

describe('fetchLatestVersion(로컬 http 서버)', () => {
  let server: Server;
  let origin: string;
  let handler: (url: string, res: import('node:http').ServerResponse) => void;
  const hits: string[] = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      hits.push(`${req.method} ${req.url}`);
      handler(req.url ?? '', res);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  beforeEach(() => {
    hits.length = 0;
  });

  const redirectTo = (location: string, status = 302) => (_url: string, res: import('node:http').ServerResponse) => {
    res.writeHead(status, { location });
    res.end();
  };
  const latest = (timeoutMs = 2_000) => fetchLatestVersion({ origin, repo: REPO, timeoutMs });

  it('릴리스 태그로 넘기는 Location에서 판을 읽고, 리다이렉트를 따라가지 않는다', async () => {
    handler = redirectTo(`/${REPO}/releases/tag/v1.4.2`);
    expect(await latest()).toEqual({ ok: true, version: '1.4.2' });
    // 요청은 /releases/latest 하나뿐(태그 페이지로 따라가지 않았다)
    expect(hits).toEqual([`GET /${REPO}/releases/latest`]);
  });

  it('절대 주소의 Location도 같은 출처면 받고, 사전 배포 태그도 읽는다', async () => {
    handler = redirectTo(`${origin}/${REPO}/releases/tag/v2.0.0-rc.1`, 301);
    expect(await latest()).toEqual({ ok: true, version: '2.0.0-rc.1' });
  });

  it('리다이렉트가 없으면(200·404) 모른다', async () => {
    handler = (_url, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html>' + 'x'.repeat(100_000));
    };
    const ok200 = await latest();
    expect(ok200.ok).toBe(false);
    handler = (_url, res) => {
      res.writeHead(404);
      res.end();
    };
    expect((await latest()).ok).toBe(false);
  });

  it('릴리스가 없어 /releases로 넘기면 모른다(최신으로 읽지 않는다)', async () => {
    handler = redirectTo(`/${REPO}/releases`);
    expect((await latest()).ok).toBe(false);
  });

  it('이상한 태그·다른 출처·다른 저장소·덧붙은 경로는 모른다', async () => {
    const bad = [
      `/${REPO}/releases/tag/v1.2`,
      `/${REPO}/releases/tag/1.2.3`,
      `/${REPO}/releases/tag/v1.2.3+build`,
      `/${REPO}/releases/tag/v01.2.3`,
      `/${REPO}/releases/tag/latest`,
      `/${REPO}/releases/tag/v1.2.3/extra`,
      `/${REPO}/releases/tag/v1.2.3?x=1`,
      `/${REPO}/releases/tag/v1.2.3%2F..`,
      `/${REPO}/releases/tag/v1.2.3#frag`,
      `/other/repo/releases/tag/v1.2.3`,
      `https://evil.example/${REPO}/releases/tag/v1.2.3`,
      `//evil.example/${REPO}/releases/tag/v1.2.3`,
      `/${REPO}/releases/tag/v1.2.3-${'a'.repeat(400)}`,
      '',
    ];
    for (const location of bad) {
      handler = location === '' ? (_url, res) => { res.writeHead(302); res.end(); } : redirectTo(location);
      const result = await latest();
      expect(result.ok, location.slice(0, 80)).toBe(false);
    }
  });

  it('응답이 상한 시간 안에 오지 않으면 시간 초과로 모른다', async () => {
    handler = () => {
      // 응답하지 않는다
    };
    const started = Date.now();
    const result = await latest(80);
    expect(result.ok).toBe(false);
    expect(Date.now() - started).toBeLessThan(1_500);
    expect((result as { reason: string }).reason).toMatch(/안에 오지 않음/);
  });

  it('연결이 거절되면 모른다', async () => {
    const result = await fetchLatestVersion({ origin: 'http://127.0.0.1:1', repo: REPO, timeoutMs: 1_000 });
    expect(result.ok).toBe(false);
  });
});

describe('checkUpdate(시계·가짜 응답)', () => {
  let dir: string;
  let file: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'update-check-'));
    file = path.join(dir, 'state', 'update-check.json');
  });
  afterEach(async () => {
    // 이 시험이 만든 고유 임시 폴더만 지운다
    await rm(dir, { recursive: true, force: true });
  });

  function make(current: string | undefined, responses: LatestResult[], clock = { t: 1_000_000 }) {
    const fetches: number[] = [];
    const deps: CheckDeps = {
      current,
      stateFile: file,
      now: () => clock.t,
      fetchLatest: async () => {
        fetches.push(clock.t);
        return responses.shift() ?? { ok: false, reason: '응답 없음' };
      },
    };
    return { deps, fetches, clock };
  }
  const ok = (version: string): LatestResult => ({ ok: true, version });

  it('새 판이 있으면 newer, 같거나 낮으면 current', async () => {
    expect(await checkUpdate(make('0.1.0', [ok('0.2.0')]).deps)).toMatchObject({ status: 'newer', current: '0.1.0', latest: '0.2.0', fromCache: false });
    expect(await checkUpdate(make('0.2.0', [ok('0.2.0')]).deps)).toMatchObject({ status: 'current' });
    expect(await checkUpdate(make('0.3.0', [ok('0.2.0')]).deps)).toMatchObject({ status: 'current' });
  });

  it('사전 배포 판 규칙: 0.2.0-rc.1은 0.2.0보다 낮아 새 판이 있고, 0.2.0은 0.2.0-rc.1에 알리지 않는다', async () => {
    expect(await checkUpdate(make('0.2.0-rc.1', [ok('0.2.0')]).deps)).toMatchObject({ status: 'newer' });
    expect(await checkUpdate(make('0.2.0', [ok('0.2.0-rc.1')]).deps)).toMatchObject({ status: 'current' });
  });

  it('하루 한 번: 24시간 안에는 네트워크를 쓰지 않고 기록으로 답한다', async () => {
    const h = make('0.1.0', [ok('0.2.0'), ok('0.3.0')]);
    await checkUpdate(h.deps);
    h.clock.t += CHECK_INTERVAL_MS - 1;
    expect(await checkUpdate(h.deps)).toMatchObject({ status: 'newer', latest: '0.2.0', fromCache: true });
    expect(h.fetches).toHaveLength(1);
    h.clock.t += 1;
    expect(await checkUpdate(h.deps)).toMatchObject({ status: 'newer', latest: '0.3.0', fromCache: false });
    expect(h.fetches).toHaveLength(2);
  });

  it('force는 기록이 신선해도 다시 묻는다', async () => {
    const h = make('0.1.0', [ok('0.2.0'), ok('0.2.1')]);
    await checkUpdate(h.deps);
    expect(await checkUpdate(h.deps, { force: true })).toMatchObject({ latest: '0.2.1', fromCache: false });
    expect(h.fetches).toHaveLength(2);
  });

  it('시계가 뒤로 가서 기록이 미래면 신선하지 않은 것으로 다시 확인한다', async () => {
    const h = make('0.1.0', [ok('0.2.0'), ok('0.2.0')]);
    await checkUpdate(h.deps);
    h.clock.t -= 10_000;
    await checkUpdate(h.deps);
    expect(h.fetches).toHaveLength(2);
  });

  it('실패는 "모름"이고, 최신으로 적지 않으며, 알림을 내지 않는다', async () => {
    const h = make('0.1.0', [{ ok: false, reason: '네트워크 오류(x)' }, ok('0.2.0')]);
    const first = await checkUpdate(h.deps);
    expect(first).toEqual({ status: 'unknown', current: '0.1.0', reason: '네트워크 오류(x)' });
    expect(updateNoticeLine(first)).toBeUndefined();
    // 기록에는 실패 시각만 있고 판은 없다
    expect(readUpdateState(file)).toEqual({ failedAt: 1_000_000 });
    // 실패 뒤 잠깐 쉬고, 쉬는 시간이 지나면 다시 확인한다(하루를 기다리지 않는다)
    h.clock.t += FAILURE_BACKOFF_MS - 1;
    expect(await checkUpdate(h.deps)).toMatchObject({ status: 'unknown', reason: expect.stringContaining('쉬는 중') });
    expect(h.fetches).toHaveLength(1);
    h.clock.t += 1;
    expect(await checkUpdate(h.deps)).toMatchObject({ status: 'newer', latest: '0.2.0' });
    expect(h.fetches).toHaveLength(2);
  });

  it('실패가 이전 성공 기록(새 판)을 지우지 않고, force일 때는 모름으로 정직하게 답한다', async () => {
    const h = make('0.1.0', [ok('0.2.0'), { ok: false, reason: '시간 초과' }, { ok: false, reason: '시간 초과' }]);
    await checkUpdate(h.deps);
    h.clock.t += CHECK_INTERVAL_MS;
    expect(await checkUpdate(h.deps)).toMatchObject({ status: 'newer', latest: '0.2.0', fromCache: true });
    expect(readUpdateState(file)).toMatchObject({ latest: '0.2.0' });
    expect(await checkUpdate(h.deps, { force: true })).toEqual({ status: 'unknown', current: '0.1.0', reason: '시간 초과' });
  });

  it('실패 기록은 "최신"으로 읽히지 않는다(current가 아니라 unknown)', async () => {
    const h = make('0.1.0', [{ ok: false, reason: 'x' }]);
    await checkUpdate(h.deps);
    expect(cachedUpdate(h.deps)).toBeUndefined();
    const again = await checkUpdate(h.deps);
    expect(again.status).toBe('unknown');
  });

  it('지금 판을 읽지 못했거나 semver가 아니면 모른다(네트워크를 쓰지 않는다)', async () => {
    const a = make(undefined, [ok('0.2.0')]);
    expect((await checkUpdate(a.deps)).status).toBe('unknown');
    const b = make('dev', [ok('0.2.0')]);
    expect((await checkUpdate(b.deps)).status).toBe('unknown');
    expect(a.fetches.length + b.fetches.length).toBe(0);
  });

  it('깨진·낯선 모양의 기록은 확인한 적 없는 것으로 본다', async () => {
    const h = make('0.1.0', [ok('0.2.0')]);
    for (const text of ['not json', '[]', 'null', '{"checkedAt":"x","latest":"0.9.0"}', '{"checkedAt":1,"latest":"v9"}', '{"checkedAt":-1,"latest":"9.0.0"}']) {
      await writeFile(file, text).catch(async () => {
        await import('node:fs/promises').then((fs) => fs.mkdir(path.dirname(file), { recursive: true }));
        await writeFile(file, text);
      });
      expect(readUpdateState(file), text).toEqual({});
    }
    expect(cachedUpdate(h.deps)).toBeUndefined();
  });

  it('기록 파일은 0600이고 임시 파일이 남지 않는다', async () => {
    const h = make('0.1.0', [ok('0.2.0')]);
    await checkUpdate(h.deps);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await readdir(path.dirname(file))).toEqual(['update-check.json']);
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ checkedAt: 1_000_000, latest: '0.2.0' });
  });

  it('기록을 쓰지 못해도(폴더 자리에 파일이 있음) 확인 결과는 돌려준다', async () => {
    await writeFile(path.join(dir, 'state'), 'file');
    const h = make('0.1.0', [ok('0.2.0')]);
    expect(await checkUpdate(h.deps)).toMatchObject({ status: 'newer' });
    expect(writeUpdateState(file, { checkedAt: 1, latest: '0.2.0' })).toBe(false);
  });
});

describe('끄기와 알림 문구', () => {
  it('환경 변수가 어떤 설정보다 앞서 끈다(새 이름·옛 이름 모두)', () => {
    for (const name of ['JANGSEUNG_NO_UPDATE_CHECK', 'B_STUDIO_NO_UPDATE_CHECK']) {
      expect(updateCheckEnabled({ env: { [name]: '1' }, configured: true, installed: true })).toBe(false);
      expect(updateCheckEnabled({ env: { [name]: 'true' }, configured: undefined, installed: true })).toBe(false);
      for (const off of ['', '0', 'false', 'no', 'off', ' OFF ']) expect(updateCheckEnabled({ env: { [name]: off }, configured: undefined, installed: true }), `${name}=${off}`).toBe(true);
    }
  });

  it('설정(updateCheck)이 기본값보다 앞선다', () => {
    expect(updateCheckEnabled({ env: {}, configured: false, installed: true })).toBe(false);
    expect(updateCheckEnabled({ env: {}, configured: true, installed: false })).toBe(true);
  });

  it('설정이 없으면 설치본에서만 켠다(개발 모드는 확인하지 않는다)', () => {
    expect(updateCheckEnabled({ env: {}, configured: undefined, installed: true })).toBe(true);
    expect(updateCheckEnabled({ env: {}, configured: undefined, installed: false })).toBe(false);
  });

  it('알림 문구는 새 판일 때만 한 줄이고 ADR 번호가 없다', () => {
    expect(updateNoticeLine({ status: 'newer', current: '0.1.0', latest: '0.2.0', fromCache: false })).toBe('새 판 0.2.0이 나왔습니다(지금 0.1.0). 받으려면 jangseung update');
    expect(updateNoticeLine({ status: 'current', current: '0.1.0', latest: '0.1.0', fromCache: false })).toBeUndefined();
    expect(updateNoticeLine({ status: 'unknown', current: '0.1.0', reason: 'x' })).toBeUndefined();
    expect(updateNoticeLine(undefined)).toBeUndefined();
  });
});
