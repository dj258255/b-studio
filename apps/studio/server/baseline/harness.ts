import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { access, chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { buildFront, repoRoot, startFront, startNodeDirect } from '../front-test-helper';
import { normalizer, type Normalizer } from './normalize';

/**
 * 세션 경로의 "바깥 동작"을 기준 사진으로 고정하는 시험 장치(ADR-195 4f F0).
 *
 * 진짜 studio 서버(앞단 jangseung-server + Node)를 임시 HOME·임시 세션 폴더·임시 프로젝트(git 저장소)로 띄우고, HTTP로 세션을 만들어 실행을 몬다.
 * 서버가 부르는 `docker`와 `claude`는 PATH 맨 앞의 가짜 실행 파일이다(진짜 docker·진짜 모델은 한 번도 부르지 않는다).
 * 서버 주소(origin)만 바꾸면 같은 시나리오를 다른 서버(나중의 Rust 서버)에 돌릴 수 있도록, 서버를 띄우는 일(`Target`)과 시나리오를 모는 일(`Driver`)을 나눴다.
 */
const execFileAsync = promisify(execFile);

export interface DockerRule {
  /** docker 인자(compose 공통 옵션을 뗀 하위 명령)의 부분열. 예: ['compose', 'up'] */
  when: string[];
  /** 이 횟수만 쓴다(없으면 계속) */
  times?: number;
  reply?: { stdout?: string; stderr?: string; exit?: number };
  delayMs?: number;
  /** compose 서비스 이름 → `docker inspect` 결과에 덧씌울 값(정책 위반이 든 컨테이너 흉내) */
  inspectPatch?: Record<string, Record<string, unknown>>;
}

export interface DockerScenario {
  services?: string[];
  state?: 'running' | 'exited';
  readyPort?: number;
  logs?: string[];
  rules?: DockerRule[];
}

export interface WorldOptions {
  /** 프로젝트(git 저장소) 파일. 기본은 최소 프로젝트 하나 */
  files?: Record<string, string>;
  docker?: DockerScenario;
  /** 세션 터미널(실험 기능) 경로: `claude`가 PTY 안에서 입력을 기다리는 가짜가 되고, 서버가 터미널을 열 수 있게 환경을 켠다 */
  terminal?: boolean;
  /**
   * 스스로 훅과 텔레메트리를 부르는 가짜 CLI(`fake-claude-agent.mjs`)의 대본(#1358). 주면 `terminal`도 켠 것으로 보고, `claude`가 이 대본을 따라 요청을 처리한다.
   * 서버가 스스로 모는 흐름(Fleet, 작업 분해의 터미널 레인)용이다. 동작 기록은 bin 폴더의 `claude-agent.jsonl`(`Driver.agentLog`)
   */
  agentCli?: AgentCliScript;
  /** 서버에 더 줄 환경 변수 */
  env?: Record<string, string>;
}

/** `fake-claude-agent.mjs`의 대본. 형식은 그 파일 머리말에 있다 */
export interface AgentCliScript {
  scripts: Array<{
    match?: { model?: string; request?: string };
    steps: Array<
      | { telemetry: { requestId: string; model?: string; input?: number; output?: number; cacheRead?: number; cacheCreation?: number; costUsd?: number } }
      | { write: { path: string; content: string } }
      | { stop: { text: string } }
    >;
  }>;
}

export interface World {
  root: string;
  home: string;
  sessionsDir: string;
  projectsDir: string;
  projectId: string;
  projectRoot: string;
  binDir: string;
  env: NodeJS.ProcessEnv;
  /** 준비 확인(HTTP GET)에 200을 돌려주는 가짜 서비스 */
  readyPort: number;
  setDocker: (scenario: DockerScenario) => Promise<void>;
  dockerCalls: () => Promise<DockerCall[]>;
  cleanup: () => Promise<void>;
}

export interface DockerCall {
  argv: string[];
  sub: string[];
  project?: string;
  cwd: string;
  how: string;
  exit: number | null;
}

export const MINIMAL_FILES: Record<string, string> = {
  'studio.yaml': `version: 1
name: demo
workflow:
  required: [implement, checkpoint]
services:
  app:
    source: managed
    template: nextjs
    path: app
    port: 3000
    preview: browser
    ready: { path: /, timeoutSeconds: 20 }
`,
  'compose.yaml': `services:
  app:
    image: busybox:1.37
    command: ["sleep", "3600"]
`,
  'app/readme.txt': '데모 앱\n',
  'app/hello.txt': '안녕\n',
};

/**
 * 서버가 부르는 명령을 찾는 PATH: 가짜 bin 폴더, node, git, 기본 시스템 도구. 가짜 bin이 맨 앞이라 `docker`는 언제나 가짜가 잡힌다.
 * 뒤 폴더(CI 실행기는 `/usr/bin/docker`가 있다)에 진짜 docker가 있어도 이름으로는 닿지 않는다 — 서버 코드는 docker를 절대 경로로 부르지 않는다(코드 검색으로 확인)
 */
async function safePath(binDir: string): Promise<string> {
  const gitDir = await firstDirWith('git');
  return [...new Set([binDir, path.dirname(process.execPath), ...(gitDir ? [gitDir] : []), '/usr/bin', '/bin'])].join(path.delimiter);
}

/** PATH 순서대로 처음 `name` 실행 파일이 든 폴더 */
export async function firstDirWith(name: string, searchPath: string = process.env.PATH ?? ''): Promise<string | undefined> {
  for (const dir of searchPath.split(path.delimiter)) {
    try {
      await access(path.join(dir, name), fsConstants.X_OK);
      return dir;
    } catch {
      // 다음 폴더
    }
  }
  return undefined;
}

export async function git(cwd: string, args: string[]): Promise<string> {
  // 사용자의 git 설정(서명, 훅, 별칭)을 읽지 않는다
  const env = {
    PATH: process.env.PATH,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'seed',
    GIT_AUTHOR_EMAIL: 'seed@example.com',
    GIT_COMMITTER_NAME: 'seed',
    GIT_COMMITTER_EMAIL: 'seed@example.com',
  };
  const { stdout } = await execFileAsync('git', args, { cwd, env });
  return stdout;
}

/** 가짜 `docker` 실행 파일이 이 포트로 준비 확인에 답하도록 200만 주는 작은 서버를 연다 */
async function startReadyServer(): Promise<{ port: number; close: () => Promise<void> }> {
  const server = http.createServer((_request, response) => response.writeHead(200, { 'content-type': 'text/plain' }).end('ok'));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { port: (server.address() as AddressInfo).port, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

/** 파일이 한동안 더 자라지 않을 때까지 기다린다(서버가 끝나며 따로 띄운 `compose down`이 마저 기록하는 것을 기다린다) */
async function quiet(file: string, ms = 400, limitMs = 15_000): Promise<void> {
  const size = () => stat(file).then((info) => info.size, () => -1);
  const deadline = Date.now() + limitMs;
  for (let last = await size(); Date.now() < deadline; ) {
    await new Promise((resolve) => setTimeout(resolve, ms));
    const now = await size();
    if (now === last) return;
    last = now;
  }
}

/**
 * 가짜 docker의 호출 기록을 읽는다(#1333).
 * 서버가 끝나며 따로 띄우는 정리 명령(compose down, 에이전트 컨테이너 rm)은 node가 늦게 떠, 기록이 "조용한 시간"(400ms)보다 늦게 올 수 있다.
 * 그래서 셸 감싸개가 node를 띄우기 전에 남긴 "불렸다" 줄(`docker-spawned.log`, 셸이라 몇 ms 안에 쓴다)의 수만큼 기록이 올 때까지 기다린 뒤,
 * 조용해질 때까지 한 번 더 기다려 읽는다. 상한을 넘기면 읽은 만큼 돌려준다(사진이 달라져 시험이 실패한다 — 통과로 덮지 않는다)
 */
export async function readDockerCalls(binDir: string, limitMs = 15_000): Promise<DockerCall[]> {
  const file = path.join(binDir, 'docker-calls.jsonl');
  const lines = async (name: string) => (await readFile(path.join(binDir, name), 'utf8').catch(() => '')).split('\n').filter(Boolean).length;
  const deadline = Date.now() + limitMs;
  while (Date.now() < deadline && (await lines('docker-calls.jsonl')) < (await lines('docker-spawned.log'))) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  await quiet(file);
  const text = await readFile(file, 'utf8').catch(() => '');
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line) as DockerCall);
}

export async function createWorld(options: WorldOptions = {}): Promise<World> {
  // /tmp 아래 짧은 경로(unix 소켓·macOS 경로 길이)에 두고, 심볼릭 링크를 푼 실제 경로를 쓴다(macOS의 /tmp → /private/tmp)
  const root = await realpath(await mkdtemp(path.join('/tmp', 'bsb-')));
  const home = path.join(root, 'home');
  const sessionsDir = path.join(root, 'sessions');
  const projectsDir = path.join(root, 'projects');
  const binDir = path.join(root, 'bin');
  const projectId = 'demo';
  const projectRoot = path.join(projectsDir, projectId);
  await Promise.all([home, sessionsDir, projectsDir, binDir, path.join(root, 'tmp')].map((dir) => mkdir(dir, { recursive: true })));

  for (const [file, content] of Object.entries({ ...MINIMAL_FILES, ...options.files })) {
    await mkdir(path.dirname(path.join(projectRoot, file)), { recursive: true });
    await writeFile(path.join(projectRoot, file), content);
  }
  await git(projectRoot, ['init', '--quiet', '--initial-branch=main']);
  await git(projectRoot, ['add', '-A']);
  await git(projectRoot, ['commit', '--quiet', '-m', '데모 프로젝트']);

  // 가짜 실행 파일: 셸 한 줄 래퍼가 node로 스크립트를 부른다. 시나리오와 기록은 bin 폴더에 둔다(서버가 환경을 걸러도 닿는다)
  const wrap = async (name: string, script: string, args: string[], spawnedLog?: string) => {
    const file = path.join(binDir, name);
    // spawnedLog가 있으면 node를 띄우기 전에 한 줄 남긴다(늦게 뜨는 node의 기록을 기다릴 근거, readDockerCalls)
    const mark = spawnedLog ? `echo x >> "${spawnedLog}"\n` : '';
    await writeFile(file, `#!/bin/sh\n${mark}exec "${process.execPath}" "${script}" ${args.map((arg) => `"${arg}"`).join(' ')} "$@"\n`);
    await chmod(file, 0o755);
  };
  await wrap('docker', path.join(import.meta.dirname, 'fake-docker.mjs'), [binDir], path.join(binDir, 'docker-spawned.log'));
  if (options.agentCli) {
    await writeFile(path.join(binDir, 'claude-agent-script.json'), JSON.stringify(options.agentCli));
    await wrap('claude', path.join(import.meta.dirname, 'fake-claude-agent.mjs'), [path.join(binDir, 'claude-terminal.jsonl'), path.join(binDir, 'claude-agent.jsonl'), path.join(binDir, 'claude-agent-script.json')]);
  } else await wrap('claude', path.join(import.meta.dirname, 'fake-claude-terminal.mjs'), [path.join(binDir, 'claude-terminal.jsonl')]);

  const ready = await startReadyServer();
  const writeDocker = (scenario: DockerScenario) => writeFile(path.join(binDir, 'docker-scenario.json'), JSON.stringify({ readyPort: ready.port, ...scenario }));
  await writeDocker(options.docker ?? {});

  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'test',
    PATH: await safePath(binDir),
    HOME: home,
    TMPDIR: path.join(root, 'tmp'),
    JANGSEUNG_MODE: 'claude-code',
    JANGSEUNG_SESSIONS_DIR: sessionsDir,
    JANGSEUNG_PROJECTS_DIR: projectsDir,
    JANGSEUNG_LOCAL_TOKEN_FILE: path.join(root, 'local-token'),
    JANGSEUNG_AUTH_STATE_DIR: path.join(root, 'auth'),
    JANGSEUNG_USAGE_DIR: path.join(root, 'usage'),
    JANGSEUNG_TASK_PLANS_DIR: path.join(root, 'task-plans'),
    JANGSEUNG_FLEETS_DIR: path.join(root, 'fleets'),
    JANGSEUNG_MODEL_OBSERVATIONS_FILE: path.join(root, 'model-observations.json'),
    JANGSEUNG_MODEL_DEFAULTS_FILE: path.join(root, 'model-defaults.json'),
    ...(options.terminal || options.agentCli ? { JANGSEUNG_EXPERIMENTAL: '1', JANGSEUNG_TERMINAL: 'host', JANGSEUNG_AGENT_GATEWAY_DIR: path.join(root, 'gateway') } : {}),
    JANGSEUNG_GIT_AUTHOR_NAME: 'b-studio',
    JANGSEUNG_GIT_AUTHOR_EMAIL: 'b-studio@example.invalid',
    ...options.env,
  };

  return {
    root,
    home,
    sessionsDir,
    projectsDir,
    projectId,
    projectRoot,
    binDir,
    env,
    readyPort: ready.port,
    setDocker: (scenario) => writeDocker(scenario),
    dockerCalls: () => readDockerCalls(binDir),
    cleanup: async () => {
      await ready.close();
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    },
  };
}

// ── 서버를 띄우는 일: origin만 돌려주면 시나리오는 어느 서버든 같은 방식으로 몬다 ──
export interface Target {
  origin: string;
  stop: () => Promise<void>;
}

/** 앞단(jangseung-server) 너머로 Node 서버를 띄운다. 지금의 기준선이다 */
export async function startFrontTarget(world: World): Promise<Target> {
  const binary = await buildFront();
  const front = await startFront(
    binary,
    ['--port', '0', '--hostname', '127.0.0.1', '--run-dir', path.join(world.root, 'run'), '--', path.join(repoRoot, 'node_modules/.bin/tsx'), '--tsconfig', 'apps/studio/tsconfig.json', 'apps/studio/server/main.ts'],
    world.env,
    120_000,
  );
  return { origin: front.origin, stop: front.stop };
}

/**
 * 앞단을 `--engine rust`로 띄운다. Node는 띄우지 않는다(ADR-255): 세션 폴더를 앞단이 직접 읽어 읽기 라우트를 답하고 나머지는 501이다.
 * 바이너리를 빌드하지 못하면 던진다(건너뛰지 않는다)
 */
export async function startRustTarget(world: World): Promise<Target> {
  const binary = await buildFront();
  // 훅 node: Rust 엔진은 PATH의 셸 스크립트 shim을 거절하고 네이티브 실행 파일(ELF·Mach-O)만 받는다(ADR-337·338). 시험 환경에서는 이 시험을 돌리는 node의 실제 경로를 준다.
  // Node 대상의 환경은 바꾸지 않는다
  const env = { ...world.env, JANGSEUNG_HOOK_NODE: world.env.JANGSEUNG_HOOK_NODE ?? (await realpath(process.execPath)) };
  const front = await startFront(binary, ['--engine', 'rust', '--port', '0', '--hostname', '127.0.0.1'], env, 60_000);
  return { origin: front.origin, stop: front.stop };
}

/** 앞단 없이 Node 서버만 띄운다(앞단이 결과를 바꾸지 않는지 견주는 용도) */
export async function startNodeTarget(world: World): Promise<Target> {
  const node = await startNodeDirect(world.env);
  return { origin: node.origin, stop: node.stop };
}

// ── 시나리오를 모는 일 ──
export interface Exchange {
  step: string;
  method: string;
  path: string;
  status: number;
  body: unknown;
}

export interface SseEvent {
  seq: number;
  event: Record<string, unknown>;
}

/**
 * 로컬 토큰을 파일에서 읽는다. 서버가 시작할 때 파일에 쓰므로 생길 때까지 잠깐 기다린다(Node 서버·Rust 엔진 모두 같다).
 * 터미널 작업대(desk)가 같은 파일을 읽어 쿠키로 싣는 것과 같다
 */
export async function readLocalToken(world: World): Promise<string> {
  const file = world.env.JANGSEUNG_LOCAL_TOKEN_FILE!;
  for (let attempt = 0; attempt < 40; attempt++) {
    const text = await readFile(file, 'utf8').catch(() => '');
    if (text.trim()) return text.trim();
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('로컬 토큰 파일이 없습니다');
}

export class Driver {
  readonly exchanges: Exchange[] = [];
  readonly events: SseEvent[] = [];
  /** 실행마다 달라지는 id(Fleet·계획·멤버 세션) → 사진에 남길 자리표시자. 시나리오가 `alias`로 알려 준다 */
  readonly aliases: Record<string, string> = {};
  #abort: AbortController | undefined;
  #reading: Promise<void> | undefined;
  readonly #streams: SseStream[] = [];

  constructor(
    readonly origin: string,
    readonly world: World,
  ) {}

  /**
   * 로컬 토큰 쿠키를 싣는 요청. 인증 없는 서버는 상태 확인 말고는 모든 요청에 로컬 토큰을 요구한다.
   * 터미널 작업대(desk)가 같은 파일을 읽어 모든 요청에 쿠키로 싣는 것과 같다
   */
  static needsLocalToken(pathname: string): boolean {
    const bare = pathname.split('?')[0]!;
    return bare !== '/api/health' && bare !== '/api/health/routes';
  }

  /**
   * HTTP 호출 하나. 응답은 기준 사진에 남기고 파싱한 본문을 돌려준다.
   * `after`를 주면 그 일이 끝난 뒤에 사진에 남긴다 — 응답이 돌아오기 전에 시나리오가 다른 일(CLI 흉내의 훅 호출)을 하는 호출에서, 기록 순서가 두 일의 끝나는 시각에 달리지 않게 한다
   */
  async call(step: string, method: string, pathname: string, body?: unknown, options: { after?: Promise<unknown> } = {}): Promise<{ status: number; body: Record<string, unknown> }> {
    const response = await fetch(new URL(pathname, this.origin), {
      method,
      headers: { 'content-type': 'application/json', host: 'localhost:3000', ...(Driver.needsLocalToken(pathname) ? { cookie: `b_studio_local=${await this.#localToken()}` } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    let parsed: unknown = text;
    try {
      parsed = text === '' ? null : JSON.parse(text);
    } catch {
      // JSON이 아닌 본문은 글 그대로 남긴다
    }
    if (options.after) await options.after;
    this.exchanges.push({ step, method, path: pathname, status: response.status, body: parsed });
    return { status: response.status, body: parsed as Record<string, unknown> };
  }

  /** 이 id를 사진에서 `label`로 바꾼다(실행마다 달라지는 id). 사진에 남기기 전에 알려 줘야 한다 */
  alias(id: string, label: string): void {
    this.aliases[id] = label;
  }

  /** HTTP GET을 사진에 남기지 않고 읽는다(끝나기를 기다리는 되풀이 확인용 — 횟수가 시각에 달려 있어 사진에 남기지 않는다) */
  async peek(pathname: string): Promise<{ status: number; body: Record<string, unknown> }> {
    const response = await fetch(new URL(pathname, this.origin), { headers: { host: 'localhost:3000', ...(Driver.needsLocalToken(pathname) ? { cookie: `b_studio_local=${await this.#localToken()}` } : {}) } });
    const text = await response.text();
    let parsed: unknown = text;
    try {
      parsed = text === '' ? null : JSON.parse(text);
    } catch {
      // JSON이 아닌 본문은 글 그대로 둔다
    }
    return { status: response.status, body: parsed as Record<string, unknown> };
  }

  /** 가짜 CLI(`fake-claude-agent.mjs`)의 동작 기록(JSONL)을 읽는다. 기록이 없으면 빈 배열 */
  async agentLog(): Promise<Array<Record<string, unknown>>> {
    const text = await readFile(path.join(this.world.binDir, 'claude-agent.jsonl'), 'utf8').catch(() => '');
    return text.split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
  }

  /** 사진에 값 하나를 그대로 남긴다(HTTP·훅이 아닌 것을 프로세스 밖에서 읽은 값: 가짜 CLI가 받은 인자 등) */
  observe(step: string, name: string, value: unknown): void {
    this.exchanges.push({ step, method: 'OBSERVE', path: name, status: 0, body: value });
  }

  /** 관문 폴더(터미널을 연 뒤에 생긴다). 훅 스크립트와 주소 파일, 설정이 든다 */
  async gatewayDir(): Promise<string> {
    const gateway = path.join(this.world.root, 'gateway');
    let dirs = await readdir(gateway).catch(() => [] as string[]);
    for (let attempt = 0; dirs.length === 0 && attempt < 100; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      dirs = await readdir(gateway).catch(() => [] as string[]);
    }
    if (dirs.length !== 1) throw new Error(`관문 폴더가 하나여야 합니다: ${dirs.join(', ')}`);
    return path.join(gateway, dirs[0]!);
  }

  /**
   * 가짜 `claude`가 뜬 횟수가 `count`가 될 때까지 기다려, 그 마지막 실행이 받은 인자(argv)와 작업 폴더를 사진에 남긴다.
   * 실행 인자는 서버가 CLI에 넘긴 것(감싸개가 붙인 관문 설정 경로, 첫 요청, 모델)이라 프로세스 밖에서 읽을 수 있다
   */
  async observeCli(step: string, count = 1): Promise<{ args: string[]; cwd: string }> {
    const file = path.join(this.world.binDir, 'claude-terminal.jsonl');
    const deadline = Date.now() + 30_000;
    for (;;) {
      const lines = (await readFile(file, 'utf8').catch(() => '')).split('\n').filter(Boolean);
      if (lines.length >= count) {
        const launched = JSON.parse(lines[count - 1]!) as { args: string[]; cwd: string };
        this.observe(step, 'claude-argv', launched);
        return launched;
      }
      if (Date.now() > deadline) throw new Error(`가짜 claude가 ${count}번 뜨기를 기다리다 시간이 지났습니다(지금 ${lines.length}번)`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  /**
   * CLI가 관문의 `/v1/logs`로 보내는 OTLP/HTTP JSON 텔레메트리를 같은 방식(주소 파일의 주소와 토큰, Bearer)으로 보낸다.
   * 진짜 CLI가 보내는 모양을 흉내 낸 값이라 같다는 보장은 없다
   */
  async telemetry(step: string, body: unknown, options: { token?: string; raw?: string } = {}): Promise<{ status: number; body: unknown }> {
    const address = JSON.parse(await readFile(path.join(await this.gatewayDir(), 'b-studio-gateway.json'), 'utf8')) as { url: string; token: string };
    const response = await fetch(`${address.url}/v1/logs`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${options.token ?? address.token}` }, body: options.raw ?? JSON.stringify(body) });
    const text = await response.text();
    let parsed: unknown = text;
    try {
      parsed = text === '' ? null : JSON.parse(text);
    } catch {
      // JSON이 아닌 본문은 글 그대로 남긴다
    }
    // 토큰은 사진에 남기지 않는다(서버가 세션마다 새로 만든다). 틀린 토큰을 보냈는지만 남긴다
    this.exchanges.push({ step, method: 'POST', path: '<gateway>/v1/logs', status: response.status, body: { input: options.raw ?? body, ...(options.token !== undefined ? { wrongToken: true } : {}), output: parsed } });
    return { status: response.status, body: parsed };
  }

  /**
   * SSE 통로를 열어 `data:` 조각(JSON)을 모은다. 통로의 조각은 타이머에 달려 오는 순서·개수가 달라질 수 있어, 사진에 남길 것은 시나리오가 `observe`로 고른다
   */
  async openStream(pathname: string): Promise<SseStream> {
    const abort = new AbortController();
    const response = await fetch(new URL(pathname, this.origin), {
      headers: { host: 'localhost:3000', accept: 'text/event-stream', ...(Driver.needsLocalToken(pathname) ? { cookie: `b_studio_local=${await this.#localToken()}` } : {}) },
      signal: abort.signal,
    });
    if (!response.ok || !response.body) throw new Error(`통로 연결 실패(${pathname}): ${response.status}`);
    const messages: unknown[] = [];
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const reading = (async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return;
          buffer += decoder.decode(value, { stream: true });
          for (let at = buffer.indexOf('\n\n'); at >= 0; at = buffer.indexOf('\n\n')) {
            const frame = buffer.slice(0, at);
            buffer = buffer.slice(at + 2);
            const line = frame.split('\n').find((candidate) => candidate.startsWith('data: '));
            if (line) messages.push(JSON.parse(line.slice(6)) as unknown);
          }
        }
      } catch {
        // 연결을 닫으면 읽기가 끝난다
      }
    })();
    const stream: SseStream = {
      messages,
      waitFor: async (label, predicate, timeoutMs = 60_000) => {
        const deadline = Date.now() + timeoutMs;
        for (;;) {
          const found = messages.find(predicate);
          if (found !== undefined) return found;
          if (Date.now() > deadline) throw new Error(`통로 조각을 기다리다 시간이 지났습니다(${label}). 지금까지:\n${messages.map((entry) => JSON.stringify(entry).slice(0, 200)).join('\n')}`);
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
      },
      close: async () => {
        abort.abort();
        await reading;
      },
    };
    this.#streams.push(stream);
    return stream;
  }

  /**
   * 터미널 CLI가 훅 명령을 부르는 것과 같게, 관문 폴더의 훅 스크립트(`b-studio-hook.mjs <이벤트>`)를 같은 입력(JSON)으로 부른다.
   * 응답(JSON)을 돌려주고 입력과 함께 기준 사진에 남긴다. 진짜 CLI의 훅 입력을 흉내 낸 값이라, 진짜 CLI가 보내는 모양과 같다는 보장은 없다
   */
  async hook(step: string, event: string, input: Record<string, unknown>): Promise<Record<string, unknown>> {
    // 터미널을 연 직후에는 관문 폴더가 아직 없을 수 있다
    const script = path.join(await this.gatewayDir(), 'b-studio-hook.mjs');
    const stdout = await new Promise<string>((resolve, reject) => {
      const child = execFile(process.execPath, [script, event], { env: { ...this.world.env }, timeout: 120_000, maxBuffer: 8 * 1024 * 1024 }, (error, out) => (error ? reject(error) : resolve(out)));
      child.stdin!.end(JSON.stringify(input));
    });
    const output = stdout.trim() ? (JSON.parse(stdout) as Record<string, unknown>) : {};
    this.exchanges.push({ step, method: 'HOOK', path: `/${event}`, status: 0, body: { input, output } });
    return output;
  }

  /** 터미널 통로가 요구하는 로컬 토큰(서버가 시작할 때 파일에 쓴다. 터미널 작업대가 같은 파일을 읽어 쿠키로 싣는다) */
  async #localToken(): Promise<string> {
    return readLocalToken(this.world);
  }

  /** `/api/sessions/[id]/events`를 열어 이벤트를 모은다(snapshot부터 온다) */
  async subscribe(sessionId: string): Promise<void> {
    // 앞 연결이 있으면(멈춘 세션을 다시 켠 뒤 다시 붙을 때) 닫고 이어서 모은다
    this.#abort?.abort();
    await this.#reading;
    this.#abort = new AbortController();
    const response = await fetch(new URL(`/api/sessions/${sessionId}/events`, this.origin), { headers: { host: 'localhost:3000', cookie: `b_studio_local=${await this.#localToken()}` }, signal: this.#abort.signal });
    if (!response.ok || !response.body) throw new Error(`이벤트 연결 실패: ${response.status}`);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    this.#reading = (async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return;
          buffer += decoder.decode(value, { stream: true });
          for (let at = buffer.indexOf('\n\n'); at >= 0; at = buffer.indexOf('\n\n')) {
            const frame = buffer.slice(0, at);
            buffer = buffer.slice(at + 2);
            const line = frame.split('\n').find((candidate) => candidate.startsWith('data: '));
            if (line) this.events.push({ seq: this.events.length, event: JSON.parse(line.slice(6)) as Record<string, unknown> });
          }
        }
      } catch {
        // 연결을 닫으면 읽기가 끝난다
      }
    })();
  }

  /** 조건을 만족하는 이벤트(지금까지 온 것 포함)가 올 때까지 기다린다 */
  async waitFor(label: string, predicate: (event: Record<string, unknown>) => boolean, timeoutMs = 60_000, from = 0): Promise<Record<string, unknown>> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = this.events.slice(from).find((entry) => predicate(entry.event));
      if (found) return found.event;
      if (Date.now() > deadline) throw new Error(`이벤트를 기다리다 시간이 지났습니다(${label}). 지금까지:\n${this.events.map((entry) => JSON.stringify(entry.event).slice(0, 200)).join('\n')}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  async close(): Promise<void> {
    this.#abort?.abort();
    await this.#reading;
    for (const stream of this.#streams) await stream.close();
  }
}

/** `Driver.openStream`이 돌려주는 통로. `messages`는 지금까지 온 조각(순서대로) */
export interface SseStream {
  messages: unknown[];
  waitFor: (label: string, predicate: (message: unknown) => boolean, timeoutMs?: number) => Promise<unknown>;
  close: () => Promise<void>;
}

/**
 * 객체의 키를 이름순으로 다시 쌓는다(배열의 순서는 그대로). session.json의 키 순서는 값이 도착한 순서(사용량 타이머·토큰 이벤트)를 따라
 * 실행마다 달라질 수 있어(#1175), 그 순서가 사진을 흔들지 않게 한다. JSON 객체의 키 순서에는 뜻이 없다
 */
export function sortedKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedKeys);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, sortedKeys((value as Record<string, unknown>)[key])]),
  );
}

/**
 * 사진 파일에 쓰는 글자. HTTP 본문과 이벤트도 키를 이름순으로 다시 쌓는다(#1514): 객체의 키 순서는 값을 대입한 순서일 뿐이라,
 * 다른 구현(Rust 엔진, #1300)이 같은 값을 다른 순서로 내도 같은 사진이어야 한다. 배열의 순서와 값은 그대로 고정한다.
 * 디스크의 session.json은 읽을 때 이미 정렬한다(readDisk). docker 호출 기록은 가짜 docker가 본 인자라 손대지 않는다
 */
export function photoText(snapshot: BaselineSnapshot): string {
  return `${JSON.stringify({ ...snapshot, http: sortedKeys(snapshot.http), events: sortedKeys(snapshot.events) }, null, 2)}\n`;
}

/** 작업 복사본의 git 기록과 파일 상태를 읽는다. 내 폴더(local) 방식은 git 저장소가 세션 폴더(stateDir)에 있고 작업 트리는 프로젝트 폴더다 */
export async function readDisk(session: { workDir: string; stateDir?: string }, files: string[] = []): Promise<DiskState> {
  const gitDir = path.join(session.stateDir ?? session.workDir, '.git');
  const run = async (args: string[]) => (await git(session.workDir, ['--git-dir', gitDir, '--work-tree', session.workDir, ...args])).trimEnd();
  const log = (await run(['log', '--format=%H%x1f%B%x1e', '--reverse'])).split('\x1e').map((entry) => entry.trim()).filter(Boolean);
  const refs = (await run(['for-each-ref', '--format=%(refname) %(objectname)'])).split('\n').filter(Boolean);
  const status = (await run(['status', '--porcelain', '--untracked-files=all'])).split('\n').filter(Boolean);
  const sessionJson = sortedKeys(JSON.parse(await readFile(path.join(gitDir, 'b-studio', 'session.json'), 'utf8').catch(() => 'null')) as unknown);
  const contents: Record<string, string | null> = {};
  for (const file of files) contents[file] = await readFile(path.join(session.workDir, file), 'utf8').catch(() => null);
  return {
    commits: log.map((entry) => {
      const [sha = '', message = ''] = entry.split('\x1f');
      return { sha, message };
    }),
    refs: refs.map((line) => {
      const [name = '', sha = ''] = line.split(' ');
      return { name, sha };
    }),
    status,
    sessionJson,
    files: contents,
  };
}

export interface DiskState {
  commits: Array<{ sha: string; message: string }>;
  refs: Array<{ name: string; sha: string }>;
  status: string[];
  sessionJson: unknown;
  files: Record<string, string | null>;
}

// ── 기준 사진 ──
export interface BaselineSnapshot {
  http: unknown;
  events: unknown;
  disk: unknown;
  docker: unknown;
}

/** docker 호출은 읽기 전용 확인(ps·inspect·stats…)이 타이머로 몇 번 불리는지가 시각에 달려 있어, 상태를 바꾸는 호출만 순서대로 남기고 읽기 호출은 종류만 모은다 */
const READ_ONLY = new Set(['ps', 'inspect', 'stats', 'port', 'logs', 'config', 'info', 'version', 'ls', 'events', 'top']);
export function summarizeDocker(calls: DockerCall[], n: Normalizer, shutdownFrom = calls.length): { mutating: string[]; atShutdown: string[]; readKinds: string[]; unknown: string[] } {
  const shorten = (token: string) => (token.length > 120 ? `<script:${createHash('sha256').update(token).digest('hex').slice(0, 8)}>` : token);
  const kind = (call: DockerCall) => n.text(call.sub.filter((token, index) => index < 3 && !token.startsWith('-') && !/^[0-9a-f]{64}$/.test(token)).join(' '));
  const mutating: string[] = [];
  const atShutdown: string[] = [];
  const reads = new Set<string>();
  const unknown: string[] = [];
  for (const [index, call] of calls.entries()) {
    if (call.how === 'unknown') unknown.push(n.text(call.argv.join(' ')));
    const verb = call.sub[0] === 'compose' ? call.sub[1] : call.sub[0];
    const nested = call.sub[0] === 'volume' || call.sub[0] === 'image' || call.sub[0] === 'network' ? call.sub[1] : undefined;
    if (READ_ONLY.has(verb ?? '') || nested === 'inspect' || nested === 'ls') reads.add(kind(call));
    // 서버가 끝나며 따로 띄우는 정리 명령(compose down, 에이전트 컨테이너 rm)은 서로 겹쳐 돌아 순서가 일정하지 않다. 집합으로 남긴다
    else (index >= shutdownFrom ? atShutdown : mutating).push(n.text(call.sub.map(shorten).join(' ')));
  }
  return { mutating, atShutdown: atShutdown.sort(), readKinds: [...reads].sort(), unknown };
}

/** 시각에 따라 개수·자리가 달라지는 이벤트(5초 타이머의 사용량)는 사진에서 뺀다 */
const NOISE_EVENTS = new Set(['usage']);

/**
 * 응답 본문에 실린 샌드박스 사용량(`{ at, services }`, 5초 타이머가 읽은 값)도 뺀다. 이벤트의 `usage`와 같은 값이라
 * 멈추기·읽기 전에 타이머가 한 번 돌았는지에 따라 있고 없다(#1316). 토큰 사용량(`usage: { inputTokens, ... }`)은 판정에 쓰이므로 남긴다
 */
export function withoutTimerUsage(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutTimerUsage);
  if (!value || typeof value !== 'object') return value;
  const isTimerUsage = (inner: unknown): boolean =>
    !!inner && typeof inner === 'object' && !Array.isArray(inner) && 'at' in inner && Array.isArray((inner as { services?: unknown }).services);
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key, inner]) => !(key === 'usage' && isTimerUsage(inner)))
      .map(([key, inner]) => [key, withoutTimerUsage(inner)]),
  );
}

/**
 * 이벤트 열은 세 줄로 나눠 남긴다: 실행(runId가 있는 이벤트), 플랫폼(상태·서비스·알림 등), 파일 변경 알림.
 * 각 줄 안의 순서는 고정하지만 두 줄 사이의 끼어드는 순서는 서버 안의 타이머에 달려 있어 고정하지 않는다. 같은 이벤트가 연달아 오면 한 번으로 센다
 */
export function laneEvents(events: SseEvent[]): { run: unknown[]; platform: unknown[]; files: unknown[] } {
  const run: unknown[] = [];
  const platform: unknown[] = [];
  const files: unknown[] = [];
  const push = (lane: unknown[], event: unknown) => {
    if (JSON.stringify(lane.at(-1)) !== JSON.stringify(event)) lane.push(event);
  };
  for (const { event } of events) {
    if (NOISE_EVENTS.has(event.type as string)) continue;
    // 파일 감시의 변경 알림은 서비스 재시작과 같은 시각에 오지만 어느 쪽이 먼저인지는 감시 타이머에 달려 있다. 따로 센다
    push(event.runId !== undefined ? run : event.type === 'files_changed' ? files : platform, event);
  }
  return { run, platform, files };
}

/**
 * 파일 변경 알림의 개수를 지운다: 알림이 왔는지만 남기고 `fileRevision`은 자리표시자로 바꾼다.
 * 감시는 첫 변경부터 500ms 안의 변경을 한 번으로 묶고(`file-watch.ts`), 리눅스의 재귀 감시는 켜지는 데 시간이 걸려 같은 시나리오의 알림 수가 기계마다 다르다(C1a 첫 CI에서 2번이 1번이 됐다).
 * 알림은 코드 화면을 다시 불러오라는 신호일 뿐 판정에 쓰이지 않는다
 */
export function withoutFileRevisionCount(snapshot: BaselineSnapshot): BaselineSnapshot {
  const mask = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(mask);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, key === 'fileRevision' && typeof inner === 'number' ? '<fileRevision>' : mask(inner)]));
    return value;
  };
  const events = snapshot.events as Record<string, unknown> & { files: unknown[] };
  const files = events.files;
  return mask({ ...snapshot, events: { ...events, files: files.length > 0 ? [{ type: 'files_changed', revision: '<fileRevision>' }] : [] } }) as BaselineSnapshot;
}

/**
 * 세션이 동시에 도는 흐름(Fleet 멤버, 작업 분해 레인)은 docker 호출이 서로 끼어들어 순서가 일정하지 않다. 그때는 상태를 바꾸는 호출도 집합으로 남긴다:
 * 컨테이너 id는 처음 본 순서로 번호가 매겨져 끼어드는 순서에 달려 있으므로 번호를 지우고, 이름순으로 센다. 호출의 종류와 횟수는 그대로 남는다
 */
function unorderedDocker(docker: ReturnType<typeof summarizeDocker>): ReturnType<typeof summarizeDocker> {
  const bare = (calls: string[]) => calls.map((call) => call.replace(/<container:\d+>/g, '<container>')).sort();
  return { ...docker, mutating: bare(docker.mutating), atShutdown: bare(docker.atShutdown) };
}

export async function snapshotOf(world: World, driver: Driver, session: { id: string; workDir: string; stateDir?: string }, files: string[] = [], shutdownFrom?: number, options: { dockerUnordered?: boolean } = {}): Promise<BaselineSnapshot> {
  const n = normalizer(world, session.id, driver.aliases);
  const disk = await readDisk(session, files);
  n.learnShas([...disk.commits.map((commit) => commit.sha), ...disk.refs.map((ref) => ref.sha)]);
  n.learnRuns(driver.events.map((entry) => entry.event));
  n.learnRuns(driver.exchanges.map((exchange) => exchange.body));
  const lanes = laneEvents(driver.events);
  return {
    http: driver.exchanges.map((exchange) => ({ ...exchange, path: n.text(exchange.path), body: n.value(withoutTimerUsage(exchange.body)) })),
    events: { run: n.value(lanes.run), platform: n.value(lanes.platform), files: n.value(lanes.files) },
    disk: n.value({
      commits: disk.commits.map((commit) => ({ sha: commit.sha, message: commit.message })),
      refs: disk.refs,
      status: disk.status,
      files: disk.files,
      // 저장된 세션 기록에도 같은 타이머 값이 실린다(저장 전에 타이머가 돌았는지에 따라 있고 없다, #1316)
      sessionJson: withoutTimerUsage(disk.sessionJson),
    }),
    docker: options.dockerUnordered ? unorderedDocker(summarizeDocker(await world.dockerCalls(), n, shutdownFrom)) : summarizeDocker(await world.dockerCalls(), n, shutdownFrom),
  };
}
