/**
 * 샌드박스 만들기·되돌리기·종료 정리 벡터 생성기(ADR-260, #1531). 기대값은 진짜 TS(`LocalDockerProvider.create`·`sandbox.destroy`, 종료 때 `registerCleanup`이 쓰는 명령)가 만든다. 손으로 쓰지 않는다.
 *
 * 사례마다 임시 폴더에 프로젝트(studio.yaml·compose.yaml)를 만들고, **가짜 docker**(`sandbox-fake-docker.sh`)를 PATH와 `dockerBin`에 두고 같은 일을 시킨 뒤
 *  - 가짜 docker가 기록한 호출(작업 폴더, 인자, 환경 변수)
 *  - 디스크에 남은 것(임시 폴더·복사본 루트·프로젝트 폴더의 종류, 권한, 내용)
 *  - 만들기 결과(성공이면 id의 꼴, 실패면 오류 글)
 * 를 적는다. 흔들리는 값(샌드박스 id, 작업 폴더 이름, 임시 경로, 프로세스 작업 폴더, 미리 잡은 포트)은 같은 규칙으로 자리표시자로 바꾼다.
 * Rust(tests/engine_sandbox_create.rs)가 같은 사례를 같은 가짜 docker로 돌려 같은 글이 나오는지 견준다.
 *
 * 종료 정리는 `registerCleanup`(sessions.ts) 안의 반복을 그대로 옮긴 것을 돌린다(그 함수는 세션 저장소 안에 있어 따로 부를 수 없다). 명령을 만드는 두 함수
 * (`providerFromEnv().cleanupCommand`, `agentCleanupCommand`)와 띄우는 방식(`detached`·stdio 무시·임시 폴더)은 실제 코드다. 동시에 도는 호출이라 기록의 순서는 정렬해 견준다.
 *
 * 실행(저장소 루트): pnpm exec tsx --tsconfig apps/studio/tsconfig.json crates/jangseung-server/tests/vectors/gen-sandbox-create-vectors.ts
 * 진짜 docker를 부르지 않는다: PATH 맨 앞이 가짜인지 시작할 때 확인하고 아니면 멈춘다. 임시 폴더만 쓴다.
 */
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const HERE = import.meta.dirname;
const OUT = process.env.VECTOR_OUT ?? path.join(HERE, 'sandbox-create-vectors.json');
const FAKE_SCRIPT = path.join(HERE, 'sandbox-fake-docker.sh');

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'sbxvec-')));
const binDir = path.join(root, 'bin');
for (const dir of [binDir, path.join(root, 'tmp'), path.join(root, 'home'), path.join(root, 'assets')]) mkdirSync(dir, { recursive: true });
const fakeDocker = path.join(binDir, 'docker');
copyFileSync(FAKE_SCRIPT, fakeDocker);
chmodSync(fakeDocker, 0o755);

// 환경을 통째로 정한다: 허용 목록에 드는 것(DOCKER_HOST·COMPOSE_PROFILES·LC_ALL)과 들지 않는 것(GITHUB_TOKEN)을 섞는다
const BASE_ENV: Record<string, string> = {
  PATH: `${binDir}:/usr/bin:/bin`,
  HOME: path.join(root, 'home'),
  TMPDIR: path.join(root, 'tmp'),
  DOCKER_HOST: 'unix:///fake/docker.sock',
  COMPOSE_PROFILES: 'a',
  LC_ALL: 'C',
  GITHUB_TOKEN: 'ghp_must_not_leak_to_docker',
};
for (const key of Object.keys(process.env)) delete process.env[key];
Object.assign(process.env, BASE_ENV);
const found = spawnSync('sh', ['-c', 'command -v docker'], { env: process.env, encoding: 'utf8' }).stdout.trim();
if (found !== fakeDocker) {
  console.error(`PATH의 docker가 가짜가 아닙니다(${found}). 진짜 docker를 부를 수 있어 멈춥니다`);
  process.exit(1);
}

// 가져오기는 환경을 정한 뒤에 한다(모듈이 시작할 때 환경을 읽는 곳이 있다)
const { loadProject } = await import('../../../../packages/spec/src/index');
const { LocalDockerProvider } = await import('../../../../packages/sandbox/src/docker/compose-provider');
const { providerFromEnv } = await import('../../../../packages/sandbox/src/provider');
const { agentCleanupCommand } = await import('../../../../packages/sandbox/src/docker/agent-terminal');
const { sessionTerminalAllowed } = await import('../../../../apps/studio/lib/server/terminal-allowed');

const EDGE = readFileSync(path.resolve(HERE, '../../../../packages/sandbox/edge/edge.mjs'), 'utf8');
const EDGE_ESCAPED = JSON.stringify(EDGE).slice(1, -1);

// ───────────────────────── 정규화 ─────────────────────────

const ID_RE = /studio-[a-z][a-z0-9-]*-[0-9a-f]{6}/g;
const WD_RE = /b-studio-[a-z0-9]{6}([^a-z0-9-]|$)/g;
const PORT_RE = /\b[1-6][0-9]{4}\b/g;

function normalize(text: string, { override = false, ids = true }: { override?: boolean; ids?: boolean } = {}): string {
  let out = text.split(root).join('<ROOT>').split(process.cwd()).join('<CWD>').replace(WD_RE, '<WD>$1');
  if (ids) out = out.replace(ID_RE, '<ID>');
  if (override) out = out.split(EDGE_ESCAPED).join('<EDGE>').replace(PORT_RE, '<PORT>');
  return out;
}

function walk(dir: string, lines: string[]): void {
  for (const name of readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    const info = lstatSync(full);
    const shown = normalize(full);
    if (info.isSymbolicLink()) lines.push(`L ${shown} -> ${normalize(readlinkSync(full))}`);
    else if (info.isDirectory()) {
      lines.push(`D ${(info.mode & 0o7777).toString(8)} ${shown}`);
      walk(full, lines);
    } else {
      lines.push(`F ${(info.mode & 0o7777).toString(8)} ${shown}\t${normalize(readFileSync(full, 'utf8'), { override: name === 'compose.override.yaml' })}`);
    }
  }
}

function disk(): string[] {
  const lines: string[] = [];
  for (const sub of ['tmp', 'assets', 'proj']) {
    const dir = path.join(root, sub);
    try {
      lstatSync(dir);
    } catch {
      continue;
    }
    lines.push(`D ${(lstatSync(dir).mode & 0o7777).toString(8)} <ROOT>/${sub}`);
    walk(dir, lines);
  }
  return lines;
}

function resetCalls(): void {
  rmSync(path.join(binDir, 'calls.log'), { force: true });
}

function calls(): string {
  try {
    return normalize(readFileSync(path.join(binDir, 'calls.log'), 'utf8'));
  } catch {
    return '';
  }
}

function clearDir(dir: string): void {
  for (const name of readdirSync(dir)) rmSync(path.join(dir, name), { recursive: true, force: true });
}

// ───────────────────────── 사례 ─────────────────────────

interface Asset {
  path: string;
  kind: 'file' | 'directory';
  files: Array<{ path: string; content: string; executable: boolean }>;
}

interface Scenario {
  name: string;
  files: Record<string, string>;
  /** 프로젝트 폴더의 `.git` 폴더를 만들고 안에 b-studio 상태 폴더를 둔다 */
  git?: boolean;
  secrets?: Record<string, string>;
  assets?: Asset[];
  /** 가짜 `compose config`의 동작 */
  config: { mounts?: Array<{ service: string; target: string }>; fail?: string; raw?: string };
  /** 만든 뒤 destroy까지 */
  destroy?: boolean;
  dockerBin?: 'fake' | 'missing';
}

const WEB_ONLY = {
  'studio.yaml': 'version: 1\nname: orders\nservices:\n  web:\n    source: managed\n    template: nextjs\n    path: web\n    port: 3000\n    preview: browser\n',
  'compose.yaml': 'services:\n  web:\n    image: busybox:1.37\n    volumes:\n      - ./:/app\n',
};

const TWO_SERVICES = {
  'studio.yaml':
    'version: 1\nname: shop\nservices:\n  web:\n    source: managed\n    template: nextjs\n    path: web\n    port: 3000\n    preview: browser\n  api:\n    source: managed\n    template: spring-boot\n    path: api\n    port: 8080\n    preview: openapi\nsecrets:\n  API_KEY:\n    services: [api]\n',
  'compose.yaml':
    'services:\n  web:\n    image: busybox:1.37\n    environment:\n      API_URL: "${b-studio:services.api.publicUrl}"\n    volumes:\n      - ./:/app\n  api:\n    image: busybox:1.37\n    environment:\n      API_KEY: "${API_KEY}"\n',
};

const EVAL_ASSETS = {
  'studio.yaml': WEB_ONLY['studio.yaml'] + 'workflow:\n  evaluationAssets: [tests/e2e, seed.json]\n',
  'compose.yaml': WEB_ONLY['compose.yaml'],
};

const ASSET_CONTENT: Asset[] = [
  {
    path: 'tests/e2e',
    kind: 'directory',
    files: [
      { path: 'tests/e2e/a.spec.ts', content: '// a\n', executable: false },
      { path: 'tests/e2e/run.sh', content: '#!/bin/sh\necho ok\n', executable: true },
      { path: 'tests/e2e/deep/b.txt', content: 'b', executable: false },
    ],
  },
  { path: 'seed.json', kind: 'file', files: [{ path: 'seed.json', content: '{"a":1}', executable: false }] },
];

const SECRET = 'sup3r-secret-value-123';

const scenarios: Scenario[] = [
  { name: '기본: 서비스 하나, .git 없음', files: WEB_ONLY, config: { mounts: [{ service: 'web', target: '/app' }] }, destroy: true },
  { name: '.git과 b-studio 상태 폴더가 있는 프로젝트', files: WEB_ONLY, git: true, config: { mounts: [{ service: 'web', target: '/app' }] }, destroy: true },
  {
    name: '공개 주소 참조(포트를 미리 잡는다)와 시크릿',
    files: TWO_SERVICES,
    git: true,
    secrets: { API_KEY: SECRET },
    config: { mounts: [{ service: 'web', target: '/app' }] },
    destroy: true,
  },
  { name: '평가 자산 복사본(폴더와 파일)', files: EVAL_ASSETS, git: true, assets: ASSET_CONTENT, config: { mounts: [{ service: 'web', target: '/app' }] }, destroy: true },
  { name: '평가 자산이 선언만 있고 판에 없다', files: EVAL_ASSETS, config: { mounts: [{ service: 'web', target: '/app' }] }, destroy: true },
  {
    name: 'compose config 실패는 만든 것을 지우고 시크릿을 가린 글로 알린다',
    files: TWO_SERVICES,
    secrets: { API_KEY: SECRET },
    assets: [],
    config: { fail: `error: invalid ${SECRET} in file\n` },
  },
  { name: 'compose config 실패, 평가 자산 복사본까지 지운다', files: EVAL_ASSETS, assets: ASSET_CONTENT, config: { fail: 'boom\n' } },
  { name: 'compose config 실패, stderr가 비었다', files: WEB_ONLY, config: { fail: '' } },
  { name: 'compose config 출력이 JSON이 아니다', files: WEB_ONLY, config: { raw: 'not json at all' } },
  { name: 'docker 실행 파일이 없다', files: WEB_ONLY, dockerBin: 'missing', config: { mounts: [{ service: 'web', target: '/app' }] } },
];

function configJson(scenario: Scenario, project: string): string {
  const services: Record<string, unknown> = {};
  for (const { service, target } of scenario.config.mounts ?? []) services[service] = { volumes: [{ type: 'bind', source: project, target }] };
  return JSON.stringify({ name: 'x', services });
}

async function runScenario(scenario: Scenario) {
  // 폴더를 비우고 새로 시작한다
  for (const sub of ['tmp', 'assets']) clearDir(path.join(root, sub));
  rmSync(path.join(root, 'proj'), { recursive: true, force: true });
  const project = path.join(root, 'proj');
  mkdirSync(project, { recursive: true });
  for (const [name, text] of Object.entries(scenario.files)) writeFileSync(path.join(project, name), text);
  if (scenario.git) mkdirSync(path.join(project, '.git', 'b-studio'), { recursive: true });
  for (const name of ['config.json', 'config.fail', 'config.raw', 'config.sleep', 'config.hook']) rmSync(path.join(binDir, name), { force: true });
  writeFileSync(path.join(binDir, 'config.json'), configJson(scenario, project));
  if (scenario.config.fail !== undefined) writeFileSync(path.join(binDir, 'config.fail'), scenario.config.fail);
  if (scenario.config.raw !== undefined) writeFileSync(path.join(binDir, 'config.raw'), scenario.config.raw);
  resetCalls();

  const provider = new LocalDockerProvider({
    dockerBin: scenario.dockerBin === 'missing' ? path.join(root, 'bin', 'no-such-docker') : fakeDocker,
    evaluationAssetRoot: path.join(root, 'assets'),
  });
  const loaded = await loadProject(project);
  const assets = (scenario.assets ?? []).map((asset) => ({
    path: asset.path,
    kind: asset.kind,
    files: asset.files.map((file) => ({ path: file.path, content: Buffer.from(file.content), executable: file.executable })),
  }));
  const result: Record<string, unknown> = { name: scenario.name };
  let sandbox: Awaited<ReturnType<typeof provider.create>> | undefined;
  try {
    sandbox = await provider.create(loaded, { secrets: scenario.secrets ?? {}, ...(assets.length > 0 || scenario.assets ? { evaluationAssets: assets } : {}) });
    result.ok = { idShape: /^studio-[a-z][a-z0-9-]*-[0-9a-f]{6}$/.test(sandbox.id), provider: provider.name, project: sandbox.project.spec.name };
  } catch (error) {
    result.error = normalize(error instanceof Error ? error.message : String(error));
  }
  result.calls = calls();
  result.disk = disk();
  if (sandbox && scenario.destroy) {
    resetCalls();
    await sandbox.destroy();
    result.destroyCalls = calls();
    result.destroyDisk = disk();
  }
  return result;
}

// ───────────────────────── 종료 정리 ─────────────────────────

interface ShutdownCase {
  name: string;
  terminal: 'host' | 'container';
  sessions: Array<{ id: string; sandboxId: string; status: string }>;
}

const SHUTDOWN_CASES: ShutdownCase[] = [
  {
    name: '컨테이너 방식: 켜진 세션·idle·멈춘 세션·잘못된 id',
    terminal: 'container',
    sessions: [
      { id: 's1', sandboxId: 'studio-orders-aaaaaa', status: 'ready' },
      { id: 's2', sandboxId: 'studio-orders-bbbbbb', status: 'idle' },
      { id: 's3', sandboxId: 'studio-orders-cccccc', status: 'stopped' },
      { id: 's4', sandboxId: 'bad id; rm -rf', status: 'ready' },
      { id: 's5', sandboxId: 'studio-shop-dddddd', status: 'error' },
    ],
  },
  {
    name: '이 컴퓨터 방식: 켜진 세션과 idle',
    terminal: 'host',
    sessions: [
      { id: 's1', sandboxId: 'studio-orders-aaaaaa', status: 'ready' },
      { id: 's2', sandboxId: 'studio-orders-bbbbbb', status: 'idle' },
    ],
  },
];

async function runShutdown(testCase: ShutdownCase) {
  rmSync(path.join(binDir, 'calls.d'), { recursive: true, force: true });
  mkdirSync(path.join(binDir, 'calls.d'));
  process.env.JANGSEUNG_TERMINAL = testCase.terminal;
  process.env.JANGSEUNG_EXPERIMENTAL = '1';
  const exits: Array<Promise<void>> = [];
  const errors: string[] = [];
  // sessions.ts `registerCleanup`의 반복(상태가 stopped가 아닌 세션마다 두 명령을 따로 띄운다)
  for (const session of testCase.sessions) {
    if (session.status === 'stopped') continue;
    try {
      const commands = [providerFromEnv().cleanupCommand?.(session.sandboxId), sessionTerminalAllowed() ? agentCleanupCommand(session.sandboxId) : undefined];
      for (const command of commands) {
        if (!command) continue;
        const child = spawn(command.command, command.args, { cwd: tmpdir(), detached: true, stdio: 'ignore' });
        exits.push(new Promise((resolve) => child.on('exit', () => resolve())));
        child.on('error', (error) => errors.push(error.message));
        // 실제 코드는 여기서 `child.unref()`를 부른다. 끝나기를 기다려야 하는 이 생성기는 부르지 않는다
      }
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  await Promise.all(exits);
  const dir = path.join(binDir, 'calls.d');
  const records = readdirSync(dir).map((name) => normalize(readFileSync(path.join(dir, name), 'utf8'), { ids: false }));
  rmSync(dir, { recursive: true, force: true });
  delete process.env.JANGSEUNG_TERMINAL;
  delete process.env.JANGSEUNG_EXPERIMENTAL;
  return { name: testCase.name, terminal: testCase.terminal, sessions: testCase.sessions, calls: records.sort(), errors };
}

// ───────────────────────── 실행 ─────────────────────────

const cases = [];
for (const scenario of scenarios) cases.push({ ...scenario, expected: await runScenario(scenario) });
const shutdowns = [];
for (const testCase of SHUTDOWN_CASES) shutdowns.push(await runShutdown(testCase));

const file = {
  generatedBy: 'crates/jangseung-server/tests/vectors/gen-sandbox-create-vectors.ts',
  baseEnv: Object.fromEntries(Object.entries(BASE_ENV).filter(([key]) => !['PATH', 'HOME', 'TMPDIR'].includes(key))),
  secret: SECRET,
  cases,
  shutdowns,
};
writeFileSync(OUT, `${JSON.stringify(file, null, 1)}\n`);
rmSync(root, { recursive: true, force: true });
console.log(`${OUT}: 사례 ${cases.length}개, 종료 정리 ${shutdowns.length}개`);
