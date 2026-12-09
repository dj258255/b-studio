import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createWorld, readDockerCalls, sortedKeys, summarizeDocker, type BaselineSnapshot, type Target, type World, type WorldOptions } from './harness';
import { normalizer } from './normalize';
import { ReadDriver, readTree, writeFixture, deadPid } from './read-scenarios';

/**
 * 복구가 치우는 시나리오(ADR-256, #1518): 이전 서버가 멈춰 남긴 세션(`ready`·`idle`)이 든 세션 폴더로 시작한 서버가 샌드박스를 내리고, 터미널 찌꺼기를 치우고,
 * 성공했을 때만 저장 파일을 다시 쓰는지를 기준 사진으로 고정한다. 읽기 시나리오(`read-scenarios.ts`)와 달리 **쓴다**: 세션 파일과 관문 폴더가 바뀌고 docker를 부른다.
 * 그래서 읽기 사진 시험(`mutating: []`·`disk.changed: []`를 강제한다)과 따로 둔다.
 *
 * 정리는 응답이 기다리지 않는 뒤의 일이라(Node의 `entry.cleanup`), 사진이 "정리하는 중"과 "정리했습니다" 사이에서 흔들리지 않도록 시나리오가 **끝났다는 신호**를 기다린 뒤에 읽는다:
 * 저장 파일의 `savedAt` 변화, 가짜 docker의 호출 기록, 관문 폴더가 사라짐, 스냅샷의 `error` 변화. 두 엔진에 똑같이 통하는 신호만 쓴다.
 * 신호를 기다린 뒤 잠깐 더 기다려, 끝난 줄 알았는데 뒤늦게 오는 효과(하지 않아야 할 docker 호출)도 사진에 들어가게 한다.
 */
export interface RecoverScenario {
  name: string;
  covers: string;
  options?: WorldOptions;
  /** 사진과 별개로 먼저 보는 기대: 서버가 다시 쓰는 저장 파일(세션 폴더 기준 경로)과 docker를 부르는지 */
  expect: { rewrites: string[]; callsDocker: boolean };
  /** 세션 폴더와 관문 폴더에 고정물을 쓴다. 서버를 띄우기 전에 한 번 돈다 */
  fixtures: (world: World) => Promise<void>;
  run: (driver: RecoverDriver) => Promise<void>;
}

/** 복구가 "정리하는 중"이라고 두는 글(`recoverOne`). 이 글이 아니게 되면 정리가 끝난 것이다 */
const CLEANING = '스튜디오 서버가 다시 시작돼 이전 샌드박스를 정리하는 중입니다.';

/** 관문 설정 폴더의 위치: 시험 환경은 `JANGSEUNG_AGENT_GATEWAY_DIR`을 주지 않으므로 `<HOME>/.cache/jangseung/agent-gateway`다 */
export const gatewayRoot = (world: World) => path.join(world.home, '.cache/jangseung/agent-gateway');

/** 관문 폴더 하나에 두 방식이 남기는 파일을 둔다(이 컴퓨터 방식의 이름과 컨테이너 방식의 이름이 섞여 있다) */
async function plantGateway(world: World, dirName: string, files = ['b-studio-gateway.json', 'b-studio-hook.mjs', 'settings.json', 'bin/claude', 'codex.env', 'codex-etc/requirements.toml']): Promise<void> {
  const dir = path.join(gatewayRoot(world), dirName);
  for (const file of files) {
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await writeFile(path.join(dir, file), '토큰이 든 설정\n');
  }
}

const RUN_DONE = [
  { type: 'notice', at: '2026-11-01T00:00:01.000Z', text: '세션을 시작했습니다' },
  { type: 'run_started', runId: 'run-1', request: '버튼을 만들어 주세요', at: '2026-11-01T00:00:02.000Z', backend: 'claude-code', by: 'local', via: 'terminal' },
  { type: 'run_finished', runId: 'run-1', status: 'done', summary: '버튼을 만들었습니다.', model: 'fake-model' },
];

/** 가짜 docker의 `compose down`이 이 시간 걸린다: 정리하는 동안 이벤트를 들으러 붙을 틈을 준다(두 엔진 모두 같다) */
const DOWN_DELAY_MS = 1500;

const SESSION_JSON = path.join('.git', 'b-studio', 'session.json');

export class RecoverDriver extends ReadDriver {
  readonly gateway: string;

  constructor(origin: string, world: World) {
    super(origin, world);
    this.gateway = gatewayRoot(world);
  }

  /** 복구를 시작하게 하는 첫 요청. 응답은 사진에 남기지 않는다(정리하는 중인지 끝났는지가 시각에 달려 있다) */
  async trigger(): Promise<void> {
    const response = await fetch(new URL('/api/sessions', this.origin), { headers: { host: 'localhost:3000', ...(await this.localTokenHeader('/api/sessions')) } });
    await response.arrayBuffer();
    if (response.status !== 200) throw new Error(`복구를 시작하는 요청이 ${response.status}로 답했습니다`);
  }

  async waitFor(label: string, check: () => Promise<boolean>, timeoutMs = 30_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!(await check())) {
      if (Date.now() > deadline) throw new Error(`정리가 끝났다는 신호를 기다리다 시간이 지났습니다: ${label}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  /** 끝났다는 신호가 온 뒤에도 늦게 오는 효과를 잡으려고 조금 더 기다린다 */
  async quiet(ms = 800): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  async dockerCalls(): Promise<Array<{ sub: string[]; cwd: string }>> {
    const text = await readFile(path.join(this.world.binDir, 'docker-calls.jsonl'), 'utf8').catch(() => '');
    return text.split('\n').filter(Boolean).map((line) => JSON.parse(line) as { sub: string[]; cwd: string });
  }

  /** `docker rm`(에이전트 컨테이너 지우기)가 몇 번 불렸나 */
  async removeCalls(): Promise<number> {
    return (await this.dockerCalls()).filter((call) => call.sub[0] === 'rm').length;
  }

  async savedAt(dir: string): Promise<string | undefined> {
    const text = await readFile(path.join(this.world.sessionsDir, dir, SESSION_JSON), 'utf8').catch(() => undefined);
    return text === undefined ? undefined : (JSON.parse(text) as { savedAt?: string }).savedAt;
  }

  async exists(file: string): Promise<boolean> {
    return readdir(path.dirname(file)).then((names) => names.includes(path.basename(file)), () => false);
  }

  /** 목록에서 이 세션의 `updatedAt`이 `before`에서 바뀌었는지를 사진에 남긴다(`updatedAt` 값은 실행마다 달라 사진에서 가려진다) */
  async observeUpdatedAtChanged(step: string, id: string, before: string): Promise<void> {
    const response = await fetch(new URL('/api/sessions', this.origin), { headers: { host: 'localhost:3000', ...(await this.localTokenHeader('/api/sessions')) } });
    const row = ((await response.json()) as Array<{ id: string; updatedAt: string }>).find((candidate) => candidate.id === id);
    this.exchanges.push({ step, method: 'OBSERVE', path: `updatedAt:${id}`, status: response.status, contentType: null, body: { changed: row?.updatedAt !== before } });
  }

  /** 사진에 남기지 않고 스냅샷의 `error`를 읽는다 */
  async snapshotError(id: string): Promise<string | undefined> {
    const response = await fetch(new URL(`/api/sessions/${id}`, this.origin), { headers: { host: 'localhost:3000', ...(await this.localTokenHeader(`/api/sessions/${id}`)) } });
    return ((await response.json()) as { error?: string }).error;
  }

  /**
   * SSE를 열어 `type`이 `until`인 이벤트가 올 때까지 조각을 모으고 닫는다. 정리하는 동안 붙으면 되감기 열(스냅샷은 "정리하는 중") 뒤에
   * 정리가 끝났을 때 보내는 `status` 이벤트가 온다
   */
  async listen(step: string, pathname: string, until: string): Promise<void> {
    const abort = new AbortController();
    const response = await fetch(new URL(pathname, this.origin), { headers: { host: 'localhost:3000', accept: 'text/event-stream', ...(await this.localTokenHeader(pathname)) }, signal: abort.signal });
    if (!response.ok || !response.body) throw new Error(`이벤트를 열지 못했습니다(${pathname}): ${response.status}`);
    const frames: unknown[] = [];
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const deadline = Date.now() + 30_000;
    read: for (;;) {
      if (Date.now() > deadline) throw new Error(`${until} 이벤트가 오지 않았습니다(${pathname}): 지금까지 ${frames.length}조각`);
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      for (let at = buffer.indexOf('\n\n'); at >= 0; at = buffer.indexOf('\n\n')) {
        const frame = buffer.slice(0, at);
        buffer = buffer.slice(at + 2);
        const line = frame.split('\n').find((candidate) => candidate.startsWith('data: '));
        if (!line) continue;
        const event = JSON.parse(line.slice(6)) as { type?: string };
        frames.push(event);
        if (event.type === until) break read;
      }
    }
    abort.abort();
    this.streams.push({ step, path: pathname, status: response.status, headers: { 'content-type': response.headers.get('content-type'), 'cache-control': response.headers.get('cache-control'), 'x-accel-buffering': response.headers.get('x-accel-buffering') }, frames });
  }
}

const down = (reply?: { exit?: number; stderr?: string }) => ({ when: ['compose', 'down'], delayMs: DOWN_DELAY_MS, ...(reply ? { reply } : {}) });

export const recoverScenarios: RecoverScenario[] = [
  {
    name: 'recover-ready-session',
    covers: '끼어든(ready) 세션: 정리하는 동안은 "정리하는 중"이고 응답이 기다리지 않는다, 내리기 → 이미지 → 터미널 찌꺼기 순서, 성공했을 때만 저장 파일을 다시 쓴다(키 순서 그대로), status 이벤트, 두 방식의 관문 설정 지우기',
    expect: { rewrites: ['demo-alpha/.git/b-studio/session.json'], callsDocker: true },
    options: { docker: { rules: [down()] } },
    fixtures: async (world) => {
      const pid = deadPid();
      await writeFixture(world, { dir: 'demo-alpha', id: 'alpha', status: 'ready', savedAt: '2026-11-01T10:00:00.000Z', history: RUN_DONE }, pid);
      // 이 세션의 관문 설정 폴더와, 다른 샌드박스의 관문 설정 폴더(건드리지 않는다)
      await plantGateway(world, 'studio-demo-abc123');
      await plantGateway(world, 'studio-other-def456');
    },
    run: async (reader) => {
      await reader.trigger();
      await reader.listen('정리하는 동안 붙어 정리가 끝났다는 status 이벤트를 받는다', '/api/sessions/alpha/events', 'status');
      await reader.waitFor('저장 파일을 다시 씀', async () => (await reader.savedAt('demo-alpha')) !== '2026-11-01T10:00:00.000Z');
      await reader.waitFor('컨테이너 지우기', async () => (await reader.removeCalls()) >= 1);
      await reader.waitFor('관문 설정 지우기', async () => !(await reader.exists(path.join(reader.gateway, 'studio-demo-abc123'))));
      await reader.quiet();
      await reader.get('정리가 끝난 스냅샷', '/api/sessions/alpha');
      await reader.get('정리가 끝난 목록', '/api/sessions');
      await reader.observeUpdatedAtChanged('목록의 updatedAt은 새 savedAt이다', 'alpha', '2026-11-01T10:00:00.000Z');
    },
  },
  {
    name: 'recover-idle-session',
    covers: '샌드박스를 켜지 않은(idle) 세션: 터미널 찌꺼기만 치운다(샌드박스는 내리지 않는다), 저장 파일과 스냅샷은 그대로',
    expect: { rewrites: [], callsDocker: true },
    fixtures: async (world) => {
      const pid = deadPid();
      await writeFixture(world, { dir: 'demo-alpha', id: 'alpha', status: 'idle', savedAt: '2026-11-01T10:00:00.000Z', history: [] }, pid);
      await plantGateway(world, 'studio-demo-abc123');
    },
    run: async (reader) => {
      await reader.trigger();
      await reader.waitFor('컨테이너 지우기', async () => (await reader.removeCalls()) >= 1);
      await reader.waitFor('관문 설정 지우기', async () => !(await reader.exists(path.join(reader.gateway, 'studio-demo-abc123'))));
      await reader.quiet();
      await reader.get('스냅샷', '/api/sessions/alpha');
      await reader.get('목록', '/api/sessions');
    },
  },
  {
    name: 'recover-down-fails',
    covers: '내리기(compose down)가 실패: 저장 파일은 그대로(다음 실행이 다시 정리한다), 스냅샷 error에 실패 글, 이미지는 건드리지 않고 터미널 찌꺼기는 치운다',
    expect: { rewrites: [], callsDocker: true },
    options: { docker: { rules: [{ when: ['compose', 'down'], reply: { exit: 1, stderr: 'boom: 네트워크가 쓰는 중\n' } }] } },
    fixtures: async (world) => {
      const pid = deadPid();
      await writeFixture(world, { dir: 'demo-alpha', id: 'alpha', status: 'ready', savedAt: '2026-11-01T10:00:00.000Z', history: RUN_DONE }, pid);
      await plantGateway(world, 'studio-demo-abc123');
    },
    run: async (reader) => {
      await reader.trigger();
      await reader.waitFor('실패 글', async () => {
        const error = await reader.snapshotError('alpha');
        return error !== undefined && error !== CLEANING;
      });
      await reader.waitFor('컨테이너 지우기', async () => (await reader.removeCalls()) >= 1);
      await reader.waitFor('관문 설정 지우기', async () => !(await reader.exists(path.join(reader.gateway, 'studio-demo-abc123'))));
      await reader.quiet();
      await reader.get('정리에 실패한 스냅샷', '/api/sessions/alpha');
      await reader.get('정리에 실패한 목록', '/api/sessions');
      await reader.observeUpdatedAtChanged('목록의 updatedAt은 그대로다', 'alpha', '2026-11-01T10:00:00.000Z');
    },
  },
  {
    name: 'recover-foreign-sandbox-id',
    covers: '저장된 샌드박스 id가 jangseung이 만든 꼴이 아니다: docker를 하나도 부르지 않고 관문 설정도 지우지 않는다, 스냅샷 error에 거절 글, 저장 파일은 그대로',
    expect: { rewrites: [], callsDocker: false },
    fixtures: async (world) => {
      const pid = deadPid();
      await writeFixture(world, { dir: 'demo-alpha', id: 'alpha', status: 'ready', savedAt: '2026-11-01T10:00:00.000Z', history: RUN_DONE, mutate: (data) => void (data.sandbox = { id: 'evil-agent', provider: 'local-docker' }) }, pid);
      await writeFixture(world, { dir: 'demo-bravo', id: 'bravo', status: 'idle', savedAt: '2026-11-02T10:00:00.000Z', history: [], mutate: (data) => void (data.sandbox = { id: 'studio-demo-ABCDEF', provider: 'local-docker' }) }, pid);
      // 이 id를 안전한 글자로 바꾼 이름의 관문 폴더(남의 것일 수 있다)
      await plantGateway(world, 'evil-agent', ['b-studio-gateway.json']);
      await plantGateway(world, 'studio-demo-ABCDEF', ['b-studio-gateway.json']);
    },
    run: async (reader) => {
      await reader.trigger();
      await reader.waitFor('거절 글', async () => {
        const error = await reader.snapshotError('alpha');
        return error !== undefined && error !== CLEANING;
      });
      await reader.quiet(1500);
      await reader.get('id 꼴이 아닌 ready 세션', '/api/sessions/alpha');
      await reader.get('id 꼴이 아닌 idle 세션', '/api/sessions/bravo');
      await reader.get('목록', '/api/sessions');
    },
  },
  {
    name: 'recover-other-provider',
    covers: '저장한 제공자가 지금 제공자(local-docker)와 다르다: 샌드박스를 내리지 않고 실패 글, 저장 파일은 그대로, 터미널 찌꺼기는 치운다',
    expect: { rewrites: [], callsDocker: true },
    fixtures: async (world) => {
      const pid = deadPid();
      await writeFixture(world, { dir: 'demo-alpha', id: 'alpha', status: 'ready', savedAt: '2026-11-01T10:00:00.000Z', history: RUN_DONE, mutate: (data) => void (data.sandbox = { id: 'studio-demo-abc123', provider: 'kubernetes' }) }, pid);
      await plantGateway(world, 'studio-demo-abc123');
    },
    run: async (reader) => {
      await reader.trigger();
      await reader.waitFor('실패 글', async () => {
        const error = await reader.snapshotError('alpha');
        return error !== undefined && error !== CLEANING;
      });
      await reader.waitFor('컨테이너 지우기', async () => (await reader.removeCalls()) >= 1);
      await reader.waitFor('관문 설정 지우기', async () => !(await reader.exists(path.join(reader.gateway, 'studio-demo-abc123'))));
      await reader.quiet();
      await reader.get('다른 제공자로 만든 세션의 스냅샷', '/api/sessions/alpha');
    },
  },
];

/** 폴더 아래의 모든 경로(파일·폴더·링크)를 상대 경로로 센다. 폴더가 없으면 빈 목록 */
async function listPaths(root: string, dir = root, out: string[] = []): Promise<string[]> {
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const full = path.join(dir, entry.name);
    out.push(`${path.relative(root, full)}${entry.isDirectory() ? '/' : ''}`);
    if (entry.isDirectory()) await listPaths(root, full, out);
  }
  return out.sort();
}

/**
 * 복구 시나리오 하나를 돌려 기준 사진을 만든다. 사진에는 응답과 이벤트, 세션 폴더의 파일 목록과 바뀐 파일(바뀐 저장 파일의 내용과 최상위 키 순서), 관문 폴더 전후, docker 호출(순서와 작업 폴더까지)이 든다.
 * `startTarget`만 바꾸면 같은 시나리오를 Node 서버와 Rust 엔진에 돌릴 수 있다
 */
export async function runRecoverScenario(scenario: RecoverScenario, startTarget: (world: World) => Promise<Target>): Promise<BaselineSnapshot> {
  const world = await createWorld(scenario.options ?? {});
  let target: Target | undefined;
  try {
    await scenario.fixtures(world);
    const before = await readTree(world.sessionsDir);
    const gatewayBefore = await listPaths(gatewayRoot(world));
    target = await startTarget(world);
    const driver = new RecoverDriver(target.origin, world);
    await scenario.run(driver);
    await target.stop();
    target = undefined;
    const after = await readTree(world.sessionsDir);
    const changed = Object.keys({ ...before, ...after })
      .filter((file) => before[file] !== after[file])
      .sort();
    const n = normalizer(world, '\u0000none', {});
    const rewritten: Record<string, unknown> = {};
    for (const file of changed) {
      const text = await readFile(path.join(world.sessionsDir, file), 'utf8').catch(() => undefined);
      if (text === undefined) continue;
      rewritten[file] = { keyOrder: Object.keys(JSON.parse(text) as object), content: n.value(sortedKeys(JSON.parse(text))) };
    }
    const calls = await readDockerCalls(world.binDir);
    return {
      http: n.value(driver.exchanges),
      events: n.value({ streams: driver.streams }),
      disk: { files: Object.keys(after).sort(), changed, rewritten, gateway: { before: gatewayBefore.map((p) => n.text(p)), after: (await listPaths(gatewayRoot(world))).map((p) => n.text(p)) } },
      docker: { ...summarizeDocker(calls, n), calls: calls.map((call) => ({ call: n.text(call.sub.join(' ')), cwd: n.text(call.cwd) })) },
    };
  } finally {
    await target?.stop();
    await world.cleanup();
  }
}
