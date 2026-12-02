/**
 * 이 컴퓨터 방식 터미널 백엔드 준비의 벡터 생성기(ADR-274, #1593). 기대값은 진짜 TS(`packages/sandbox/src/host-terminal.ts`)가 만든다. 손으로 쓰지 않는다.
 *
 * - `launch`: `openHostTerminal`에 가짜 PTY 띄우기를 끼워, PTY에 넘긴 실행 파일·인자·창 크기·**환경(순서까지)**과 던진 오류의 글을 적는다.
 *   Rust(`tests/engine_terminal_host.rs`의 `pty_launch`)가 같은 입력으로 같은 값을 내는지 견준다. 환경 합성 순서(허용 이름 → 계정 → 셸 → 첫 요청·대화·모델)가 여기서 고정된다.
 * - `statusLine`: `userStatusLineCommand`. 임시 세계(`project/`·`account/`·`home/`)에 파일을 만들고 부른다. 고르는 순서·거르는 규칙·꼴이 틀린 파일을 본다.
 *
 * 기계에 달린 값은 적지 않는다: 임시 경로는 쓰지 않는다(사례의 파일은 세계 안의 상대 경로). 사용자의 `~/.claude`는 읽지 않는다: 모든 호출에 임시 폴더를 `home`·`configDir`로 넘긴다.
 *
 * 실행(저장소 루트): pnpm exec tsx --tsconfig apps/studio/tsconfig.json crates/bstudio-server/tests/vectors/gen-terminal-host-vectors.ts
 * 진짜 claude·docker·모델을 부르지 않는다(가짜 PTY만 쓴다).
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openHostTerminal, userStatusLineCommand, type HostPty } from '../../../../packages/sandbox/src/host-terminal';

const OUT = process.env.VECTOR_OUT ?? path.join(import.meta.dirname, 'terminal-host-vectors.json');

// ── 띄우기 ───────────────────────────────────────────────────────────

interface LaunchInput {
  name: string;
  gatewayDir?: string;
  env: Record<string, string>;
  initialPrompt?: string;
  resumeConversation?: string;
  model?: string;
  accountEnv?: Record<string, string>;
  size?: { cols: number; rows: number };
}

const BASE_ENV = {
  HOME: '/home/u',
  USER: 'u',
  LANG: 'ko_KR.UTF-8',
  PATH: '/usr/local/bin:/usr/bin',
  SECRET_TOKEN: 'must-not-pass',
  CLAUDECODE: '1',
  CLAUDE_CODE_ENTRYPOINT: 'cli',
  B_STUDIO_SOMETHING: 'x',
  LC_CTYPE: 'UTF-8',
  NODE_OPTIONS: '--require /evil.cjs',
  TERM: 'dumb',
};

const launches: LaunchInput[] = [
  { name: '관문 없음, 셸 없음', env: { ...BASE_ENV } },
  { name: 'zsh 절대 경로', gatewayDir: '/gw', env: { ...BASE_ENV, SHELL: '/bin/zsh' } },
  { name: 'zsh: 사용자 ZDOTDIR이 있다', gatewayDir: '/gw', env: { ...BASE_ENV, SHELL: '/usr/local/bin/zsh', ZDOTDIR: '/home/u/.zdot' } },
  { name: 'zsh: ZDOTDIR 빈 값', gatewayDir: '/gw', env: { ...BASE_ENV, SHELL: '/bin/zsh', ZDOTDIR: '' } },
  { name: 'zsh: ZDOTDIR도 HOME도 없다', gatewayDir: '/gw', env: { PATH: '/usr/bin', SHELL: '/bin/zsh' } },
  { name: 'bash', gatewayDir: '/gw', env: { ...BASE_ENV, SHELL: '/bin/bash' } },
  { name: 'fish는 /bin/sh -c', gatewayDir: '/gw', env: { ...BASE_ENV, SHELL: '/usr/bin/fish' } },
  { name: 'SHELL이 상대 경로면 /bin/sh', gatewayDir: '/gw', env: { ...BASE_ENV, SHELL: 'zsh' } },
  { name: 'SHELL이 없으면 /bin/sh', gatewayDir: '/gw', env: { ...BASE_ENV } },
  { name: '셸 이름 뒤에 슬래시', gatewayDir: '/gw', env: { ...BASE_ENV, SHELL: '/bin/zsh/' } },
  { name: '관문 경로에 따옴표·빈칸·한글', gatewayDir: "/gw 'q' $x `y`\n한", env: { ...BASE_ENV, SHELL: '/bin/zsh' } },
  { name: '첫 요청', gatewayDir: '/gw', env: { ...BASE_ENV, SHELL: '/bin/zsh' }, initialPrompt: '로그인 만들어 줘' },
  { name: '첫 요청이 옵션 꼴', gatewayDir: '/gw', env: { ...BASE_ENV, SHELL: '/bin/zsh' }, initialPrompt: '--dangerously-skip-permissions' },
  { name: '첫 요청이 한 낱말(하위 명령 꼴)', gatewayDir: '/gw', env: { ...BASE_ENV, SHELL: '/bin/zsh' }, initialPrompt: 'update' },
  { name: '빈 첫 요청은 거절', gatewayDir: '/gw', env: { ...BASE_ENV, SHELL: '/bin/zsh' }, initialPrompt: '' },
  { name: '첫 요청에 NUL은 거절', gatewayDir: '/gw', env: { ...BASE_ENV, SHELL: '/bin/zsh' }, initialPrompt: 'a\u0000b' },
  { name: '대화 이어 붙이기', gatewayDir: '/gw', env: { ...BASE_ENV, SHELL: '/bin/bash' }, resumeConversation: '0f9c3a52-1111-4222-8333-444455556666' },
  { name: '대화 id 꼴이 틀리면 거절', gatewayDir: '/gw', env: { ...BASE_ENV, SHELL: '/bin/bash' }, resumeConversation: '--evil' },
  { name: '첫 요청이 있으면 대화는 쓰지 않는다', gatewayDir: '/gw', env: { ...BASE_ENV, SHELL: '/bin/zsh' }, initialPrompt: 'hi', resumeConversation: '0f9c3a52-1111-4222-8333-444455556666' },
  { name: '첫 요청이 거절이면 대화 id는 보지 않는다', gatewayDir: '/gw', env: { ...BASE_ENV, SHELL: '/bin/zsh' }, initialPrompt: 'a\u0000b', resumeConversation: '--evil' },
  { name: '모델', gatewayDir: '/gw', env: { ...BASE_ENV, SHELL: '/bin/zsh' }, model: 'claude-opus-4-1' },
  { name: '모델 꼴이 틀리면 거절', gatewayDir: '/gw', env: { ...BASE_ENV, SHELL: '/bin/zsh' }, model: 'a b;rm -rf /' },
  { name: '첫 요청과 모델', gatewayDir: '/gw', env: { ...BASE_ENV, SHELL: '/bin/zsh' }, initialPrompt: 'hi', model: 'sonnet' },
  { name: '계정 폴더', gatewayDir: '/gw', env: { ...BASE_ENV, SHELL: '/bin/zsh', CLAUDE_CONFIG_DIR: '/from/server' }, accountEnv: { CLAUDE_CONFIG_DIR: '/accounts/work' } },
  { name: '계정 폴더가 서버 환경의 같은 이름을 덮는다(자리는 처음 자리)', gatewayDir: '/gw', env: { ...BASE_ENV, CLAUDE_CONFIG_DIR: '/from/server' }, accountEnv: { CLAUDE_CONFIG_DIR: '/accounts/work' } },
  { name: '허용하지 않는 계정 이름은 거절', gatewayDir: '/gw', env: { ...BASE_ENV, SHELL: '/bin/zsh' }, accountEnv: { PATH: '/evil' } },
  { name: '계정 이름 CODEX_HOME도 받는다', gatewayDir: '/gw', env: { ...BASE_ENV, SHELL: '/bin/zsh' }, accountEnv: { CODEX_HOME: '/accounts/codex' } },
  { name: '서버 환경의 ZDOTDIR은 셸 값이 덮는다', gatewayDir: '/gw', env: { ...BASE_ENV, SHELL: '/bin/zsh', ZDOTDIR: '/home/u/.zdot' } },
  { name: 'B_STUDIO_TERMINAL_ENV로 이름을 더한다', gatewayDir: '/gw', env: { ...BASE_ENV, SHELL: '/bin/zsh', B_STUDIO_TERMINAL_ENV: 'SECRET_TOKEN, ,EXTRA_X', EXTRA_X: 'x' } },
  { name: 'B_STUDIO_TERMINAL_ENV에 틀린 이름은 거절', gatewayDir: '/gw', env: { ...BASE_ENV, SHELL: '/bin/zsh', B_STUDIO_TERMINAL_ENV: 'B_STUDIO_X' } },
  { name: '크기 자르기: 작게', gatewayDir: '/gw', env: { ...BASE_ENV, SHELL: '/bin/zsh' }, size: { cols: 1, rows: 1 } },
  { name: '크기 자르기: 크게', gatewayDir: '/gw', env: { ...BASE_ENV, SHELL: '/bin/zsh' }, size: { cols: 9999, rows: 9999 } },
  { name: '크기 자르기: 소수는 내림', gatewayDir: '/gw', env: { ...BASE_ENV, SHELL: '/bin/zsh' }, size: { cols: 80.9, rows: 24.9 } },
];

function fakePty(): HostPty {
  return { pid: 1, write: () => undefined, resize: () => undefined, kill: () => undefined, onData: () => undefined, onExit: () => undefined };
}

async function runLaunch(input: LaunchInput): Promise<Record<string, unknown>> {
  let seen: { file: string; args: string[]; options: { name: string; cols: number; rows: number; cwd: string; env: Record<string, string> } } | undefined;
  try {
    await openHostTerminal({
      id: 'main',
      size: input.size ?? { cols: 100, rows: 30 },
      cwd: '/work',
      ...(input.gatewayDir !== undefined ? { gatewayDir: input.gatewayDir } : {}),
      cli: 'claude',
      ...(input.initialPrompt !== undefined ? { initialPrompt: input.initialPrompt } : {}),
      ...(input.resumeConversation !== undefined ? { resumeConversation: input.resumeConversation } : {}),
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.accountEnv ? { accountEnv: input.accountEnv } : {}),
      env: input.env,
      spawnPty: (file, args, options) => {
        seen = { file, args, options };
        return fakePty();
      },
    });
  } catch (error) {
    // 던진 오류의 글(`SandboxError.message`는 제목 + 줄바꿈 + 상세)
    return { error: error instanceof Error ? error.message : String(error) };
  }
  if (!seen) throw new Error(`${input.name}: 띄우기를 부르지 않았다`);
  // 환경은 JS 객체의 키 순서 그대로 쌍의 열로 적는다(순서도 견준다)
  return { file: seen.file, args: seen.args, termName: seen.options.name, cols: seen.options.cols, rows: seen.options.rows, cwd: seen.options.cwd, env: Object.entries(seen.options.env) };
}

// ── 상태 줄 ──────────────────────────────────────────────────────────

interface StatusCase {
  name: string;
  /** 세계 안의 상대 경로 → 파일 내용 */
  files: Record<string, string>;
  /** 계정 폴더를 주는가(없으면 기본 계정: `home/.claude`) */
  account: boolean;
  project: boolean;
}

const settings = (command: unknown): string => JSON.stringify({ statusLine: { type: 'command', command } });

const statusCases: StatusCase[] = [
  { name: '아무 파일도 없다', files: {}, account: false, project: true },
  { name: '기본 계정: home/.claude/settings.json', files: { 'home/.claude/settings.json': settings('line-home') }, account: false, project: false },
  { name: '계정 폴더가 있으면 home/.claude는 보지 않는다', files: { 'home/.claude/settings.json': settings('line-home'), 'account/settings.json': settings('line-account') }, account: true, project: false },
  { name: '계정 폴더에 없으면 home/.claude로 가지 않는다', files: { 'home/.claude/settings.json': settings('line-home') }, account: true, project: false },
  { name: '프로젝트 로컬이 먼저', files: { 'project/.claude/settings.local.json': settings('line-local'), 'project/.claude/settings.json': settings('line-project'), 'account/settings.json': settings('line-account') }, account: true, project: true },
  { name: '프로젝트 로컬에 없으면 프로젝트', files: { 'project/.claude/settings.json': settings('line-project'), 'account/settings.json': settings('line-account') }, account: true, project: true },
  { name: '프로젝트 파일이 있어도 projectDir를 안 주면 보지 않는다', files: { 'project/.claude/settings.json': settings('line-project'), 'account/settings.json': settings('line-account') }, account: true, project: false },
  { name: '꼴이 틀린 JSON은 건너뛴다', files: { 'project/.claude/settings.local.json': '{not json', 'project/.claude/settings.json': settings('line-project') }, account: false, project: true },
  { name: '빈 명령은 건너뛴다', files: { 'project/.claude/settings.local.json': settings('   '), 'account/settings.json': settings('line-account') }, account: true, project: true },
  { name: '문자열이 아닌 명령은 건너뛴다', files: { 'project/.claude/settings.local.json': settings(42), 'account/settings.json': settings('line-account') }, account: true, project: true },
  { name: 'statusLine이 객체가 아니면 건너뛴다', files: { 'project/.claude/settings.local.json': JSON.stringify({ statusLine: 'plain' }), 'account/settings.json': settings('line-account') }, account: true, project: true },
  { name: '최상위가 배열이면 건너뛴다', files: { 'project/.claude/settings.local.json': '[1,2]', 'account/settings.json': settings('line-account') }, account: true, project: true },
  { name: 'null이면 건너뛴다', files: { 'project/.claude/settings.local.json': 'null', 'account/settings.json': settings('line-account') }, account: true, project: true },
  { name: 'b-studio 훅 스크립트를 부르는 명령은 건너뛴다', files: { 'project/.claude/settings.local.json': settings("'/usr/bin/env' -i node '/gw/b-studio-hook.mjs' statusline"), 'account/settings.json': settings('line-account') }, account: true, project: true },
  { name: '명령은 앞뒤 공백을 지우지 않고 돌려준다', files: { 'account/settings.json': settings('  spaced  ') }, account: true, project: false },
  { name: '한글·줄바꿈이 든 명령', files: { 'account/settings.json': settings('echo 한글\nsecond') }, account: true, project: false },
  { name: '같은 키가 두 번이면 뒤의 것', files: { 'account/settings.json': '{"statusLine":{"command":"first"},"statusLine":{"command":"second"}}' }, account: true, project: false },
  { name: 'BOM이 앞에 붙은 파일은 읽지 못한 것이다', files: { 'account/settings.json': `﻿${settings('line-bom')}` }, account: true, project: false },
];

async function runStatus(world: string, input: StatusCase): Promise<string | null> {
  const dir = mkdtempSync(path.join(world, 'case-'));
  for (const [name, content] of Object.entries(input.files)) {
    const file = path.join(dir, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  mkdirSync(path.join(dir, 'home'), { recursive: true });
  const result = await userStatusLineCommand(input.account ? path.join(dir, 'account') : undefined, path.join(dir, 'home'), input.project ? path.join(dir, 'project') : undefined);
  return result ?? null;
}

// ── 쓰기 ─────────────────────────────────────────────────────────────

const world = realpathSync(mkdtempSync(path.join(tmpdir(), 'thvec-')));
try {
  const launch = [];
  // 환경은 키 순서가 결과의 순서를 정하므로 쌍의 열로 적는다(JSON 객체를 읽는 쪽이 순서를 지키지 않는다)
  for (const input of launches) launch.push({ ...input, env: Object.entries(input.env), ...(input.accountEnv ? { accountEnv: Object.entries(input.accountEnv) } : {}), expected: await runLaunch(input) });
  const statusLine = [];
  for (const input of statusCases) statusLine.push({ ...input, expected: await runStatus(world, input) });
  writeFileSync(OUT, `${JSON.stringify({ launch, statusLine }, null, 1)}\n`);
  console.log(`launch ${launch.length}개, statusLine ${statusLine.length}개 → ${OUT}`);
} finally {
  rmSync(world, { recursive: true, force: true });
}
