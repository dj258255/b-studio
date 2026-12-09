import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { CTL_COMMANDS, CTL_USAGE, ctlMain } from './main';
import { EXIT } from './phase';

// 다른 에이전트가 읽는 지침(docs/getting-started.md의 "다른 에이전트에게 일을 맡길 때")에 적힌 `jangseung` 명령이
// 지금 CLI가 받는 명령·옵션·종료 코드인지 확인한다. 문서의 명령을 진짜 ctlMain의 인자 검사에 그대로 넣는다(스튜디오에는 붙지 않는다)

const DOC = path.resolve(import.meta.dirname, '../../../../docs/getting-started.md');
const HEADING = '#### 다른 에이전트에게 일을 맡길 때';

/** 지침 절의 본문: 제목부터 다음 제목(#) 앞까지 */
function guideSection(markdown: string): string | undefined {
  const start = markdown.indexOf(`\n${HEADING}\n`);
  if (start < 0) return undefined;
  const body = markdown.slice(start + 1 + HEADING.length + 1);
  const next = body.search(/^#{1,6} /m);
  return next < 0 ? body : body.slice(0, next);
}

/** 따옴표를 풀며 셸처럼 나눈다. 따옴표 밖의 | ) ; & > ` 와 줄 끝에서 멈춘다. $변수는 그대로 둔다 */
function tokenize(rest: string): string[] {
  const tokens: string[] = [];
  let current: string | undefined;
  let quote: string | undefined;
  for (const char of rest) {
    if (quote) {
      if (char === quote) quote = undefined;
      else current = (current ?? '') + char;
    } else if (char === '"' || char === "'") {
      quote = char;
      current ??= '';
    } else if (/[|);&>`\n]/.test(char)) {
      break;
    } else if (/\s/.test(char)) {
      if (current !== undefined) tokens.push(current);
      current = undefined;
    } else {
      current = (current ?? '') + char;
    }
  }
  if (current !== undefined) tokens.push(current);
  return tokens;
}

/** 절 안의 `jangseung <하위 명령> …` 호출을 모두 뽑는다 */
function invocations(section: string): { sub: string; args: string[]; line: string }[] {
  const found: { sub: string; args: string[]; line: string }[] = [];
  for (const match of section.matchAll(/(?<![\w/-])jangseung[ \t]+([^\s`|)]+)([^\n`]*)/g)) {
    found.push({ sub: match[1]!, args: tokenize(match[2]!), line: match[0].trim() });
  }
  return found;
}

const tmp = mkdtempSync(path.join(tmpdir(), 'agent-guide-'));
const planFile = path.join(tmp, 'plan.md');
writeFileSync(planFile, '계획\n');
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const section = guideSection(readFileSync(DOC, 'utf8'));

describe('에이전트 지침 문서의 명령', () => {
  it('지침 절이 있고 명령 예시를 담는다', () => {
    expect(section, `${HEADING} 절이 docs/getting-started.md에 없다`).toBeDefined();
    const subs = new Set(invocations(section!).map((call) => call.sub));
    for (const sub of ['new', 'send', 'wait', 'read', 'status', 'keys']) expect(subs, sub).toContain(sub);
  });

  it('하위 명령이 모두 실제 CLI의 것이다', () => {
    for (const call of invocations(section ?? '')) expect([...CTL_COMMANDS, 'stop'], call.line).toContain(call.sub);
  });

  it('적힌 --옵션이 모두 CLI 사용법에 있다', () => {
    for (const flag of new Set(section?.match(/(?<![\w-])--[a-z][a-z-]*/g) ?? [])) expect(CTL_USAGE, flag).toContain(flag);
  });

  it('인자까지 적은 명령은 진짜 인자 검사를 통과한다(사용법 오류 2가 아니다)', async () => {
    const calls = invocations(section ?? '').filter((call) => call.args.length > 0);
    expect(calls.length).toBeGreaterThan(5);
    for (const call of calls) {
      const argv = [call.sub, ...call.args.map((arg, index, all) => (all[index - 1] === '--from-file' ? planFile : arg.replace(/\$\{?\w+\}?/g, 's1')))];
      let reached = false;
      const code = await ctlMain(argv, {
        env: {},
        out: () => {},
        err: () => {},
        stdin: {
          isTTY: false,
          async *[Symbol.asyncIterator]() {
            yield Buffer.from('글\n');
          },
        },
        connect: async () => {
          reached = true;
          throw new Error('스튜디오에 붙지 않는다');
        },
      });
      // 인자 검사를 다 통과해야 스튜디오에 붙으려는 단계(connect)까지 간다
      expect({ line: call.line, reached }).toEqual({ line: call.line, reached: true });
      expect(code, call.line).not.toBe(EXIT.usage);
    }
  });

  it('"종료 코드 N"으로 적은 숫자가 실제 종료 코드다', () => {
    const real = new Set<number>(Object.values(EXIT));
    const mentioned = [...(section ?? '').matchAll(/종료 코드 (\d+)/g)].map((match) => Number(match[1]));
    expect(mentioned.length).toBeGreaterThan(0);
    for (const code of mentioned) expect(real.has(code), `종료 코드 ${code}`).toBe(true);
  });
});

describe('명령 표의 jangseung exec', () => {
  const markdown = readFileSync(DOC, 'utf8');
  const row = markdown.split('\n').find((line) => line.startsWith('| `jangseung exec '));
  it('표에 exec 행이 있고 적힌 --옵션이 모두 CLI 사용법에 있다', () => {
    expect(row, '명령 표에 jangseung exec 행이 없다').toBeDefined();
    expect(CTL_COMMANDS).toContain('exec');
    for (const flag of new Set(row!.match(/(?<![\w-])--[a-z][a-z-]*/g) ?? [])) {
      if (flag !== '--') expect(CTL_USAGE, flag).toContain(flag);
    }
  });

  it('종료 코드 표의 exec 행(11~15)이 실제 종료 코드와 같은 뜻의 이름이다', () => {
    const table = new Map([...markdown.matchAll(/^\| (\d+) \| `exec`[^|]*\|$/gm)].map((match) => [Number(match[1]), match[0]]));
    expect([...table.keys()]).toEqual([EXIT.commandFailed, EXIT.shellBusy, EXIT.noIntegration, EXIT.notShell, EXIT.execLost, EXIT.paneClosed]);
    expect(EXIT).toMatchObject({ commandFailed: 11, shellBusy: 12, noIntegration: 13, notShell: 14, execLost: 15, paneClosed: 16 });
  });

  it('문서의 exec 예시가 진짜 인자 검사를 통과한다(desk에는 붙지 않는다)', async () => {
    const sample = [...markdown.matchAll(/^jangseung (exec [^#\n]*)/gm)].map((match) => match[1]!.trim().split(/\s+/));
    expect(sample.length).toBeGreaterThan(0);
    for (const argv of sample) {
      const err: string[] = [];
      const code = await ctlMain(argv, { env: {}, out: () => {}, err: (line) => err.push(line), execDir: path.join(tmp, 'no-desk') });
      // 인자 검사를 통과하면 desk를 찾는 단계로 가고, desk가 없으니 7이다(2가 아니다)
      expect({ line: argv.join(' '), code }).toEqual({ line: argv.join(' '), code: EXIT.unreachable });
    }
  });
});
