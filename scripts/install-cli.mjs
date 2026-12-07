// `jangseung` 명령을 설치·제거한다(#1448, #1690).
//   node scripts/install-cli.mjs [--dir <폴더>]         기본 ~/.local/bin/jangseung → 이 저장소의 bin/jangseung.mjs 링크
//   node scripts/install-cli.mjs --uninstall [--dir <폴더>]
// 같은 이름의 남의 파일·링크는 덮어쓰거나 지우지 않고 멈춘다. 다른 체크아웃의 실행 파일(jangseung.mjs, 옛 b-studio.mjs)로 가는 링크만 이 체크아웃으로 바꾼다.
// 이미 있는 옛 이름 링크(b-studio)는 설치가 건드리지 않는다(옛 이름으로 부르는 스크립트가 안 깨지게). 제거는 둘 다 우리 링크일 때만 지운다.
// 셸 설정 파일(PATH)은 고치지 않는다 — 폴더가 PATH에 없으면 넣는 방법만 알려 준다
import { lstatSync, mkdirSync, readFileSync, realpathSync, symlinkSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

const MARKERS = { 'jangseung.mjs': '// jangseung-launcher:', 'b-studio.mjs': '// b-studio-launcher:' };
const root = realpathSync(path.resolve(import.meta.dirname, '..'));
const launcher = path.join(root, 'bin', 'jangseung.mjs');
const oldLauncher = path.join(root, 'bin', 'b-studio.mjs');

const { values } = parseArgs({ options: { dir: { type: 'string' }, uninstall: { type: 'boolean', default: false } } });
const dir = path.resolve(values.dir ?? path.join(homedir(), '.local', 'bin'));
const target = path.join(dir, 'jangseung');
const oldTarget = path.join(dir, 'b-studio');

const fail = (message) => {
  process.stderr.write(`${message}\n`);
  process.exit(1);
};

/** 이 자리에 무엇이 있는가: 없음 / 이 체크아웃의 링크 / 다른 체크아웃의 우리 실행 파일 링크 / 남의 것 */
function inspect(location) {
  let stat;
  try {
    stat = lstatSync(location);
  } catch (error) {
    if (error && error.code === 'ENOENT') return 'none';
    throw error;
  }
  if (!stat.isSymbolicLink()) return 'foreign';
  let resolved;
  try {
    resolved = realpathSync(location);
  } catch {
    return 'foreign'; // 끊긴 링크도 남의 것으로 본다(무엇이었는지 모른다)
  }
  if (resolved === launcher || resolved === oldLauncher) return 'ours';
  const marker = MARKERS[path.basename(resolved)];
  try {
    if (marker && readFileSync(resolved, 'utf8').split('\n', 3).some((line) => line.startsWith(marker))) return 'other-checkout';
  } catch {
    // 읽지 못하면 남의 것으로 본다
  }
  return 'foreign';
}

const state = inspect(target);
const oldState = inspect(oldTarget);
if (values.uninstall) {
  if (state === 'foreign') fail(`${target}는 jangseung이 만든 링크가 아니라서 지우지 않았습니다`);
  let removed = 0;
  for (const [location, s] of [[target, state], [oldTarget, oldState]]) {
    // 옛 이름 자리의 남의 파일은 말없이 남긴다(우리 것이 아니다)
    if (s === 'ours' || s === 'other-checkout') {
      unlinkSync(location);
      removed += 1;
      process.stdout.write(`${location}를 지웠습니다\n`);
    }
  }
  if (removed === 0) process.stdout.write(`${target}에 jangseung이 없습니다\n`);
} else {
  if (state === 'foreign') fail(`${target}에 다른 파일이 있어 덮어쓰지 않았습니다. 확인한 뒤 직접 옮기거나 --dir로 다른 폴더를 고르세요`);
  if (state === 'ours') {
    process.stdout.write(`이미 설치돼 있습니다: ${target} → ${launcher}\n`);
  } else {
    mkdirSync(dir, { recursive: true });
    if (state === 'other-checkout') unlinkSync(target);
    symlinkSync(launcher, target);
    process.stdout.write(`설치했습니다: ${target} → ${launcher}\n`);
  }
  if (oldState === 'ours' || oldState === 'other-checkout') process.stdout.write(`옛 이름 링크 ${oldTarget}는 그대로 둡니다(실행하면 jangseung으로 바뀌었다는 안내가 나옵니다)\n`);
  const onPath = (process.env.PATH ?? '').split(path.delimiter).some((entry) => entry && path.resolve(entry) === dir);
  if (!onPath) process.stdout.write(`${dir}가 PATH에 없습니다. 셸 설정(~/.zshrc 등)에 export PATH="${dir}:$PATH"를 더하세요\n`);
}
