#!/usr/bin/env node
// macOS 설치본 묶음을 만든다(#1697, 추적 #1689). `brew install --cask`가 받는 `jangseung-<버전>-darwin-<arm64|x64>.tar.gz`와 `.sha256`이 나온다.
// 이 컴퓨터의 아키텍처로만 만든다(Rust 네이티브 모듈·앞단·node-pty 같은 선택 패키지가 아키텍처마다 다르다).
//
// 묶음 안(최상위 폴더 jangseung/):
//   node/        공식 Node 배포의 bin/node와 LICENSE (SHASUMS256.txt로 sha256을 확인한다)
//   app/         저장소 일부(추적 파일 중 scripts/release/bundle-files.mjs가 고른 것) + 운영 node_modules + .node + 앞단 실행 파일 + 표지 파일
//   bin/jangseung  링크를 따라가 자기 위치를 찾는 sh 실행 스크립트(scripts/release/jangseung)
//
// 쓰는 법: node scripts/build-release.mjs [--version <v>] [--out <폴더>] [--cache <폴더>]
// 묶는 것은 작업 폴더가 아니라 HEAD 커밋의 추적 파일이다(git archive). 커밋하지 않은 변경은 들어가지 않는다.
// 외부 명령은 모두 문자열 셸이 아니라 인자 배열로 부른다.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { isBundled } from './release/bundle-files.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 묶음에 넣는 Node. 22 LTS의 한 판을 고정한다(올릴 때 이 값만 고친다). 받은 파일은 SHASUMS256.txt로 확인한다 */
export const NODE_VERSION = '22.23.5';
const NODE_DIST = 'https://nodejs.org/dist';
/** 묶음의 Rust 산출물이 요구하는 가장 낮은 macOS. 정하지 않으면 빌드한 컴퓨터의 OS가 최저 버전이 된다 */
const DEFAULT_DEPLOYMENT_TARGET = '13.0';
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const ARCHS = { arm64: 'arm64', x64: 'x64' };

function fail(message) {
  console.error(`[build-release] ${message}`);
  process.exit(1);
}

function log(message) {
  console.log(`[build-release] ${message}`);
}

/** 외부 명령을 인자 배열로 돌린다. 실패하면 멈춘다 */
function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: 'inherit', ...options });
  if (result.error) fail(`${command}를 실행하지 못했습니다: ${result.error.message}`);
  if (result.status !== 0) fail(`${command} ${args.slice(0, 3).join(' ')} … 가 실패했습니다 (종료 코드 ${result.status})`);
}

function capture(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options });
  if (result.error) fail(`${command}를 실행하지 못했습니다: ${result.error.message}`);
  if (result.status !== 0) fail(`${command} ${args.slice(0, 3).join(' ')} … 가 실패했습니다: ${result.stderr}`);
  return result.stdout;
}

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

/** HEAD의 추적 파일 중 묶음에 넣을 것. 링크·서브모듈은 거절한다(묶음 안에서 어디를 가리킬지 모른다) */
export function listBundledFiles() {
  const out = capture('git', ['-C', root, 'ls-tree', '-r', '-z', 'HEAD']);
  const files = [];
  for (const entry of out.split('\0').filter(Boolean)) {
    const tab = entry.indexOf('\t');
    const [mode] = entry.slice(0, tab).split(' ');
    const file = entry.slice(tab + 1);
    if (!isBundled(file)) continue;
    if (mode === '120000' || mode === '160000') fail(`묶음에 넣을 파일이 링크나 서브모듈입니다: ${file}`);
    files.push(file);
  }
  return files;
}

/** git archive로 HEAD의 파일만 `dest`에 푼다. 경로는 글자 그대로 쓴다(GIT_LITERAL_PATHSPECS) */
function extractTracked(files, dest, work) {
  const CHUNK = 400;
  for (let index = 0; index < files.length; index += CHUNK) {
    const tar = path.join(work, `tracked-${index}.tar`);
    run('git', ['-C', root, 'archive', '--format=tar', '-o', tar, 'HEAD', '--', ...files.slice(index, index + CHUNK)], { env: { ...process.env, GIT_LITERAL_PATHSPECS: '1' } });
    run('tar', ['-xf', tar, '-C', dest], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
  }
}

/** SHASUMS256.txt의 한 줄(`<sha256>  <파일 이름>`)에서 파일의 기대 해시를 찾는다 */
export function expectedSha(shasums, name) {
  for (const line of shasums.split('\n')) {
    const match = /^([0-9a-f]{64}) [ *](.+)$/.exec(line.trim());
    if (match && match[2] === name) return match[1];
  }
  return undefined;
}

async function download(url, file) {
  const response = await fetch(url);
  if (!response.ok) fail(`${url}: HTTP ${response.status}`);
  const temporary = `${file}.${process.pid}.part`;
  writeFileSync(temporary, Buffer.from(await response.arrayBuffer()));
  renameSync(temporary, file);
}

/** Node 배포(tar.gz)를 캐시 폴더에 두고 SHASUMS256.txt의 해시와 맞는지 확인한다. 맞지 않으면 지우고 멈춘다 */
async function fetchNode(arch, cacheDir) {
  mkdirSync(cacheDir, { recursive: true });
  const base = `${NODE_DIST}/v${NODE_VERSION}`;
  const name = `node-v${NODE_VERSION}-darwin-${arch}.tar.gz`;
  const shasumsResponse = await fetch(`${base}/SHASUMS256.txt`);
  if (!shasumsResponse.ok) fail(`SHASUMS256.txt를 받지 못했습니다: HTTP ${shasumsResponse.status}`);
  const expected = expectedSha(await shasumsResponse.text(), name);
  if (!expected) fail(`SHASUMS256.txt에 ${name}이 없습니다`);
  const file = path.join(cacheDir, name);
  if (existsSync(file) && sha256(file) !== expected) {
    log(`캐시의 ${name}이 SHASUMS256.txt와 달라 다시 받습니다`);
    rmSync(file);
  }
  if (!existsSync(file)) {
    log(`${name} 받는 중`);
    await download(`${base}/${name}`, file);
  }
  const actual = sha256(file);
  if (actual !== expected) {
    rmSync(file, { force: true });
    fail(`${name}의 sha256이 SHASUMS256.txt와 다릅니다 (기대 ${expected}, 받은 것 ${actual}). 받은 파일을 지웠습니다`);
  }
  log(`${name} sha256 확인: ${actual}`);
  return { file, name: name.replace(/\.tar\.gz$/, '') };
}

function countFiles(dir) {
  let count = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    count += entry.isDirectory() ? countFiles(path.join(dir, entry.name)) : 1;
  }
  return count;
}

async function main() {
  const { values } = parseArgs({
    options: { version: { type: 'string' }, out: { type: 'string' }, cache: { type: 'string' }, help: { type: 'boolean', short: 'h', default: false } },
  });
  if (values.help) {
    console.log('사용법: node scripts/build-release.mjs [--version <버전>] [--out <폴더>] [--cache <폴더>]\n  --version  기본: apps/cli/package.json의 버전\n  --out      기본: <저장소>/dist/release\n  --cache    받은 Node 배포를 두는 폴더. 기본: ~/.cache/b-studio/release');
    return;
  }
  if (process.platform !== 'darwin') fail('macOS에서만 만듭니다');
  const arch = ARCHS[process.arch];
  if (!arch) fail(`지원하지 않는 아키텍처입니다: ${process.arch}`);
  const version = values.version ?? JSON.parse(readFileSync(path.join(root, 'apps', 'cli', 'package.json'), 'utf8')).version;
  if (!VERSION_PATTERN.test(version)) fail(`버전 모양이 맞지 않습니다: ${version}`);
  const outDir = path.resolve(values.out ?? path.join(root, 'dist', 'release'));
  const cacheDir = path.resolve(values.cache ?? path.join(process.env.HOME ?? homedir(), '.cache', 'b-studio', 'release'));
  if (capture('git', ['-C', root, 'status', '--porcelain', '--untracked-files=no']).trim()) {
    console.error('[build-release] 경고: 커밋하지 않은 변경이 있습니다. 묶음에는 HEAD 커밋의 파일이 들어가고 그 변경은 들어가지 않습니다');
  }

  // 1. Rust: 네이티브 모듈(.node가 될 dylib)과 앞단 실행 파일. 개발용 target과 섞이지 않게 따로 둔 폴더에 빌드한다
  const targetDir = path.resolve(process.env.CARGO_TARGET_DIR ?? path.join(root, 'target', 'bundle'));
  log(`cargo build --release --locked -p jangseung-node -p jangseung-server (대상 폴더 ${targetDir})`);
  run('cargo', ['build', '--release', '--locked', '-p', 'jangseung-node', '-p', 'jangseung-server'], {
    cwd: root,
    env: { ...process.env, CARGO_TARGET_DIR: targetDir, MACOSX_DEPLOYMENT_TARGET: process.env.MACOSX_DEPLOYMENT_TARGET ?? DEFAULT_DEPLOYMENT_TARGET },
  });
  const dylib = path.join(targetDir, 'release', 'libjangseung_node.dylib');
  const front = path.join(targetDir, 'release', 'jangseung-server');
  for (const file of [dylib, front]) if (!existsSync(file)) fail(`빌드 결과가 없습니다: ${file}`);

  // 2. Node 배포 받기·확인(작업 폴더를 만들기 전에 실패하게 먼저 한다)
  const nodeDist = await fetchNode(arch, cacheDir);

  const work = mkdtempSync(path.join(tmpdir(), 'jangseung-release-'));
  try {
    const bundle = path.join(work, 'stage', 'jangseung');
    const app = path.join(bundle, 'app');
    mkdirSync(app, { recursive: true });

    // 3. 저장소 파일(추적 파일 중 고른 것)
    const files = listBundledFiles();
    log(`추적 파일 ${files.length}개를 묶음에 넣습니다`);
    extractTracked(files, app, work);

    // 4. 운영 의존성만. 설치 스크립트는 돌리지 않는다(루트 postinstall은 cargo를 부른다. 네이티브는 아래에서 직접 둔다)
    log('pnpm install --prod --frozen-lockfile');
    run('pnpm', ['install', '--prod', '--frozen-lockfile', '--ignore-scripts'], { cwd: app, env: { ...process.env, JANGSEUNG_SKIP_NATIVE_BUILD: '1', CI: 'true' } });

    // 5. 네이티브 모듈과 앞단
    const nativeDir = path.join(app, 'packages', 'sandbox', 'native');
    mkdirSync(nativeDir, { recursive: true });
    copyFileSync(dylib, path.join(nativeDir, 'jangseung_node.node'));
    const frontDir = path.join(app, 'target', 'release');
    mkdirSync(frontDir, { recursive: true });
    copyFileSync(front, path.join(frontDir, 'jangseung-server'));
    chmodSync(path.join(frontDir, 'jangseung-server'), 0o755);

    // 6. Node 런타임(bin/node와 LICENSE만)
    run('tar', ['-xzf', nodeDist.file, '-C', work, `${nodeDist.name}/bin/node`, `${nodeDist.name}/LICENSE`], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
    mkdirSync(path.join(bundle, 'node', 'bin'), { recursive: true });
    copyFileSync(path.join(work, nodeDist.name, 'bin', 'node'), path.join(bundle, 'node', 'bin', 'node'));
    chmodSync(path.join(bundle, 'node', 'bin', 'node'), 0o755);
    copyFileSync(path.join(work, nodeDist.name, 'LICENSE'), path.join(bundle, 'node', 'LICENSE'));
    // 이 컴퓨터의 아키텍처로만 만들므로 묶음의 node를 바로 돌려 볼 수 있다
    const reported = capture(path.join(bundle, 'node', 'bin', 'node'), ['--version']).trim();
    if (reported !== `v${NODE_VERSION}`) fail(`묶음의 node가 ${reported}라고 답합니다 (기대 v${NODE_VERSION})`);

    // 7. 실행 스크립트와 설치본 표지(이 파일이 있어야 앱이 설치본 모드로 돈다)
    mkdirSync(path.join(bundle, 'bin'), { recursive: true });
    copyFileSync(path.join(root, 'scripts', 'release', 'jangseung'), path.join(bundle, 'bin', 'jangseung'));
    chmodSync(path.join(bundle, 'bin', 'jangseung'), 0o755);
    writeFileSync(path.join(app, '.jangseung-install.json'), `${JSON.stringify({ version, arch, node: NODE_VERSION })}\n`);

    // 8. 묶기. 확장 속성이 `._` 파일로 들어가지 않게 한다
    mkdirSync(outDir, { recursive: true });
    const archive = path.join(outDir, `jangseung-${version}-darwin-${arch}.tar.gz`);
    run('tar', ['-czf', archive, '-C', path.join(work, 'stage'), 'jangseung'], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
    const digest = sha256(archive);
    writeFileSync(`${archive}.sha256`, `${digest}  ${path.basename(archive)}\n`);
    log(`묶음: ${archive}`);
    log(`크기 ${(statSync(archive).size / 1024 / 1024).toFixed(1)}MiB(압축), 파일 ${countFiles(bundle)}개, sha256 ${digest}`);
  } finally {
    // 이 폴더는 위에서 mkdtemp로 만든 고유 폴더다
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  await main();
}
