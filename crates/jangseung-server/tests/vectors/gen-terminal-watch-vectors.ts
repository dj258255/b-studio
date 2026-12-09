/**
 * 이 컴퓨터 방식 터미널 감시의 벡터 생성기(ADR-277, #1598). 기대값은 진짜 TS(`packages/sandbox/src/host-terminal.ts`의 `parseProcessList`, `findUnhookedCliByArgv`)가 만든다. 손으로 쓰지 않는다.
 *
 * - `ps`: `ps -A -o pid=,ppid=,args=` 출력 글을 읽은 목록. Rust `terminal_watch::parse_ps`가 같은 입력을 견준다.
 *   Rust가 일부러 다르게 하는 입력(첫 줄을 읽지 못함·빈 출력·숫자 넘침: Node는 건너뛰거나 빈 목록이다)은 사례의 `nodeOnly`에 적고, Rust 시험이 "오류여야 한다"를 따로 본다
 * - `unhooked`: 후보(ps 한 줄로 CLI로 보이는 것)마다 진짜 argv를 읽어 훅이 붙었는지 본 결과. Rust의 프로세스 검사가 같은 목록·argv에서 같은 pid를 위반으로 보는지 견준다
 *
 * 기계에 달린 값은 적지 않는다: 가짜 pid·경로만 쓴다. 진짜 `ps`·claude를 부르지 않는다.
 *
 * 실행(저장소 루트): pnpm exec tsx --tsconfig apps/studio/tsconfig.json crates/jangseung-server/tests/vectors/gen-terminal-watch-vectors.ts
 */
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { findUnhookedCliByArgv, parseProcessList } from '../../../../packages/sandbox/src/host-terminal';

const OUT = process.env.VECTOR_OUT ?? path.join(import.meta.dirname, 'terminal-watch-vectors.json');

// ── ps 읽기 ───────────────────────────────────────────────────────────

const psCases: Array<{ name: string; text: string; nodeOnly?: boolean }> = [
  { name: '보통 줄', text: '    1     0 /sbin/launchd\n  501     1 /bin/zsh -l\n  777   501 claude --flag "a b"\n' },
  { name: '끝의 공백은 걷는다', text: '  10 1 /bin/zsh -l   \n' },
  { name: '탭과 여러 공백', text: '\t10\t\t1\t/bin/zsh   -l\n' },
  { name: '인자가 비었다(끝에 공백)', text: '  10 1 \n' },
  { name: '줄머리가 pid ppid가 아닌 줄(이어지는 줄)은 건너뛴다', text: '  10 1 sh -c echo\nmore text\n  11 10 claude\n' },
  { name: '빈 줄', text: '\n  10 1 a\n\n  11 10 b\n\n' },
  { name: '인자 안의 숫자 두 개 줄(이어지는 줄이 진짜 줄처럼 보인다)', text: '  10 1 sh -c "x\n  99 10 forged"\n' },
  { name: '키가 같은 pid가 두 번', text: '  10 1 a\n  10 2 b\n' },
  { name: '끝 줄바꿈 없음', text: '  10 1 a' },
  { name: '앞 숫자만 있고 ppid가 없다(첫 줄이면 Rust는 오류)', text: 'garbage\n  10 1 a\n', nodeOnly: true },
  { name: '빈 출력(Rust는 오류)', text: '', nodeOnly: true },
  { name: '숫자가 안전한 정수를 넘는다(Rust는 오류)', text: '  99999999999999999999 1 big\n  10 1 a\n', nodeOnly: true },
];

const ps = psCases.map((entry) => ({ name: entry.name, text: entry.text, nodeOnly: entry.nodeOnly ?? false, entries: parseProcessList(entry.text) }));

// ── 훅 없이 뜬 CLI ────────────────────────────────────────────────────

const CLI = '/opt/bin/claude';
const SETTINGS = '/g/a/settings.json';
const MCP = '/g/a/mcp.json';
const HOOKED = [CLI, '--mcp-config', MCP, '--settings', SETTINGS];

interface UnhookedCase {
  name: string;
  root: number;
  processes: Array<{ pid: number; ppid: number; args: string }>;
  /** pid → argv. 없으면 끝난 프로세스(null) */
  argv: Record<string, string[] | null>;
}

const base = [
  { pid: 1, ppid: 0, args: '/sbin/init' },
  { pid: 100, ppid: 1, args: '/bin/zsh -l' },
];

const unhookedCases: UnhookedCase[] = [
  { name: '붙은 CLI는 위반이 아니다', root: 100, processes: [...base, { pid: 101, ppid: 100, args: HOOKED.join(' ') }], argv: { '101': HOOKED } },
  { name: '설정 없이 뜬 CLI는 위반이다', root: 100, processes: [...base, { pid: 101, ppid: 100, args: `${CLI} --resume` }], argv: { '101': [CLI, '--resume'] } },
  {
    name: '요청 글에 든 --settings는 진짜 옵션이 아니다',
    root: 100,
    processes: [...base, { pid: 101, ppid: 100, args: `${CLI} -p "--settings ${SETTINGS}"` }],
    argv: { '101': [CLI, '-p', `--settings ${SETTINGS}`] },
  },
  {
    name: '--settings가 둘이면 붙지 않은 것이다',
    root: 100,
    processes: [...base, { pid: 101, ppid: 100, args: `${HOOKED.join(' ')} --settings /evil.json` }],
    argv: { '101': [...HOOKED, '--settings', '/evil.json'] },
  },
  {
    name: '다른 설정 파일은 붙지 않은 것이다',
    root: 100,
    processes: [...base, { pid: 101, ppid: 100, args: `${CLI} --mcp-config ${MCP} --settings /other/settings.json` }],
    argv: { '101': [CLI, '--mcp-config', MCP, '--settings', '/other/settings.json'] },
  },
  { name: '끝난 후보는 건너뛴다', root: 100, processes: [...base, { pid: 101, ppid: 100, args: `${CLI} --resume` }], argv: {} },
  { name: '루트 밖의 CLI는 보지 않는다', root: 100, processes: [...base, { pid: 300, ppid: 1, args: `${CLI} --resume` }], argv: { '300': [CLI, '--resume'] } },
  {
    name: '손자 프로세스도 본다(순서는 트리를 앞에서부터 훑은 차례)',
    root: 100,
    processes: [...base, { pid: 102, ppid: 100, args: '/bin/sh -c x' }, { pid: 103, ppid: 102, args: `${CLI} -p hi` }, { pid: 101, ppid: 100, args: `${CLI} --resume` }],
    argv: { '101': [CLI, '--resume'], '103': [CLI, '-p', 'hi'] },
  },
  { name: '루트 pid 0은 찾을 수 없음이다', root: 0, processes: [...base, { pid: 101, ppid: 100, args: `${CLI} --resume` }], argv: { '101': [CLI, '--resume'] } },
  { name: '루트 pid 1은 찾을 수 없음이다', root: 1, processes: [...base, { pid: 101, ppid: 100, args: `${CLI} --resume` }], argv: { '101': [CLI, '--resume'] } },
];

const unhooked = unhookedCases.map((entry) => {
  const found = findUnhookedCliByArgv(
    entry.root,
    entry.processes,
    { settingsPath: SETTINGS, cliPath: CLI, kind: 'claude' },
    (pid) => entry.argv[String(pid)] ?? null,
  );
  return { ...entry, cli: CLI, settings: SETTINGS, mcp: MCP, pids: found === undefined ? null : found.map((item) => item.pid) };
});

writeFileSync(OUT, `${JSON.stringify({ ps, unhooked }, null, 2)}\n`);
console.log(`쓴 벡터: ps ${ps.length}개, unhooked ${unhooked.length}개 -> ${OUT}`);
