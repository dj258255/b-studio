// 만든 설치본 묶음을 풀어 실제로 도는지 확인한다(릴리스 워크플로와 로컬에서 같이 쓴다, 추적 #1689).
//   1. `.sha256` 파일이 묶음과 맞는지
//   2. 푼 묶음의 `jangseung/bin/jangseung --version`이 기대 버전 한 줄인지(pnpm·cargo·사용자 Node 없는 PATH에서)
//   3. 앞단(jangseung-server) + 서버를 직접 띄워 `/api/health`가 200인지(Docker 없이)
// 쓰는 법: node scripts/release/verify-bundle.mjs --archive <묶음.tar.gz> --version <버전>
// 외부 명령은 모두 인자 배열로 부른다. 푼 폴더·홈·실행 폴더는 mkdtemp로 만든 고유 폴더이고 끝나면 지운다.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

/** 묶음 옆 `.sha256`(`<해시>  <파일 이름>`)을 읽어 묶음의 실제 해시와 맞는지 본다. 맞으면 해시를 돌려준다 */
export function checkSha256File(archive) {
  const text = readFileSync(`${archive}.sha256`, 'utf8');
  const lines = text.split('\n').filter(Boolean);
  const match = lines.length === 1 ? /^([0-9a-f]{64}) [ *](.+)$/.exec(lines[0]) : null;
  if (!match) throw new Error(`${path.basename(archive)}.sha256의 모양이 맞지 않습니다`);
  if (match[2] !== path.basename(archive)) throw new Error(`.sha256의 파일 이름(${match[2]})이 묶음 이름(${path.basename(archive)})과 다릅니다`);
  const actual = createHash('sha256').update(readFileSync(archive)).digest('hex');
  if (actual !== match[1]) throw new Error(`묶음의 sha256(${actual})이 .sha256 파일(${match[1]})과 다릅니다`);
  return actual;
}

/** `--version` 출력이 기대 버전 한 줄과 정확히 같은지 */
export function checkVersionOutput(output, expected) {
  if (output.replace(/\n$/, '') !== expected) throw new Error(`--version이 ${JSON.stringify(output)}를 냈습니다 (기대 ${JSON.stringify(expected)})`);
}

/** 앞단 + 서버 명령(모두 절대 경로, 인자 배열). 설치본 `launch`가 쓰는 것과 같은 꼴 */
export function serverCommand({ bundle, port, runDir }) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`포트가 맞지 않습니다: ${port}`);
  const app = path.join(bundle, 'app');
  return {
    command: path.join(app, 'target', 'release', 'jangseung-server'),
    args: [
      '--hostname', '127.0.0.1', '--port', String(port), '--run-dir', runDir, '--',
      path.join(bundle, 'node', 'bin', 'node'),
      path.join(app, 'node_modules', 'tsx', 'dist', 'cli.mjs'),
      '--tsconfig', path.join(app, 'apps', 'studio', 'tsconfig.json'),
      path.join(app, 'apps', 'studio', 'server', 'main.ts'),
    ],
  };
}

/** `url`이 정확히 200을 줄 때까지 기다린다. 시간이 지나거나 `exited()`가 이유를 돌려주면 거절한다 */
export async function waitForHealth(url, { fetchFn = fetch, intervalMs = 250, timeoutMs = 90_000, exited = () => undefined } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = '응답 없음';
  for (;;) {
    const gone = exited();
    if (gone) throw new Error(`health 확인 전에 서버가 끝났습니다: ${gone}`);
    try {
      const response = await fetchFn(url, { redirect: 'manual', signal: AbortSignal.timeout(2000) });
      await response.arrayBuffer().catch(() => undefined);
      if (response.status === 200) return;
      last = `HTTP ${response.status}`;
    } catch (error) {
      last = error.message;
    }
    if (Date.now() >= deadline) throw new Error(`${url}가 ${timeoutMs}ms 안에 200을 주지 않았습니다 (마지막: ${last}). health 확인 실패`);
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function log(message) {
  console.log(`[verify-bundle] ${message}`);
}

/** 사용자 기계처럼 비운 환경. pnpm·cargo·사용자 Node가 PATH에 없다 */
function cleanEnv(home, extra = {}) {
  return { HOME: home, PATH: '/usr/bin:/bin', ...extra };
}

async function main() {
  const { values } = parseArgs({ options: { archive: { type: 'string' }, version: { type: 'string' } } });
  if (!values.archive || !values.version) throw new Error('사용법: node scripts/release/verify-bundle.mjs --archive <묶음.tar.gz> --version <버전>');
  const archive = path.resolve(values.archive);
  log(`sha256 확인: ${checkSha256File(archive)}`);

  const work = mkdtempSync(path.join(tmpdir(), 'jangseung-verify-'));
  let child;
  try {
    const home = path.join(work, 'home');
    const projects = path.join(work, 'projects');
    const runDir = path.join(work, 'run');
    const unpacked = path.join(work, 'unpacked');
    for (const dir of [home, projects, runDir, unpacked]) mkdirSync(dir);
    chmodSync(runDir, 0o700);
    const tar = spawnSync('tar', ['-xzf', archive, '-C', unpacked], { stdio: 'inherit' });
    if (tar.status !== 0) throw new Error('묶음을 풀지 못했습니다');
    const bundle = path.join(unpacked, 'jangseung');

    const version = spawnSync(path.join(bundle, 'bin', 'jangseung'), ['--version'], { encoding: 'utf8', env: cleanEnv(home) });
    if (version.status !== 0) throw new Error(`jangseung --version이 실패했습니다 (종료 ${version.status}): ${version.stderr}`);
    checkVersionOutput(version.stdout, values.version);
    log(`jangseung --version: ${values.version}`);

    const port = await freePort();
    const { command, args } = serverCommand({ bundle, port, runDir });
    let exitNote;
    let output = '';
    child = spawn(command, args, { env: cleanEnv(home, { JANGSEUNG_MODE: 'claude-code', JANGSEUNG_PROJECTS_DIR: projects }), stdio: ['ignore', 'pipe', 'pipe'] });
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => (output = (output + chunk).slice(-4000)));
    child.once('exit', (code, signal) => (exitNote = `exit ${code ?? signal}`));
    child.once('error', (error) => (exitNote = `실행 실패: ${error.message}`));
    try {
      await waitForHealth(`http://127.0.0.1:${port}/api/health`, { exited: () => exitNote });
    } catch (error) {
      console.error(`[verify-bundle] 서버 출력 끝부분:\n${output}`);
      throw error;
    }
    log(`/api/health 200 (포트 ${port})`);
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      const closed = new Promise((resolve) => child.once('exit', resolve));
      child.kill('SIGTERM');
      await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 10_000))]);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    await main();
    log('통과');
  } catch (error) {
    console.error(`[verify-bundle] 실패: ${error.message}`);
    process.exit(1);
  }
}
