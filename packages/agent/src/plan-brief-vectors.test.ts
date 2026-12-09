import { createHash } from 'node:crypto';
import type { LoadedProject } from '@jangseung/spec';
import { describe, expect, it } from 'vitest';
import { buildContractSystem, buildContractUser } from './lane-contracts';
import type { TaskLane } from './task-plan';

/**
 * plan-brief·lane-contracts의 벡터 시험(ADR-191 3m). 기대값은 옮기기 전 TS가 낸 값이다(JSON 글자). 1000자가 넘는 값은 JSON 글자의 sha256이다
 * (시스템 프롬프트 전문·3000자 경계). 입력의 `{"$rep": [[글자, 횟수]]}`는 그 글자를 횟수만큼 이은 문자열이다. 경계는 800토큰(ASCII 3200자·한글 1200자),
 * 12줄(11·12·13), 문장 수 2·3(구분자 22종), 계획 상한 3000(UTF-16, ±1)을 밟고, 복잡 단어마다 거의 같은 거부 입력(접두·덧붙임·대소문자·다른 구분자)을 넣었다.
 * 옛 TS(plan-brief.ts·lane-contracts.ts)에 돌리면 의도한 차이(맨 아래 describe)만 실패한다.
 */
type Vector = [fn: string, args: unknown[], expected: string];
const VECTORS: Vector[] = [
  ["buildContractSystem", [{"spec":{"name":"orders"},"managed":[["web",{"template":"nextjs","path":"web"}]]}], "sha256:07d1d5bbee53874dbca7ddc0296f5a5ffaaa618cac8b976735d01290dbdd518c"],
  ["buildContractSystem", [{"spec":{"name":""},"managed":[]}], "sha256:a9753f097884c4313d0032c51f3048e5e61c7b391d9352f07731fe74d76afcaf"],
  ["buildContractSystem", [{"spec":{"name":"shop"},"managed":[["api",{"template":"spring-boot","path":"api"}],["web",{"template":"nextjs","path":"web"}]]}], "sha256:96be970f6d1202afda8a192459a9109a8c70a0be935d8f8d0b8b12f570cec70d"],
  ["buildContractSystem", [{"spec":{"name":"x"},"managed":[["web",{}]]}], "sha256:0df01229b76ddb38f4ae2fa3d0c54d18f0cb3f904be47360a47bace85f0d317a"],
  ["buildContractSystem", [{"spec":{"name":"a\"b ${x}\n한글😀"},"managed":[["a\"b",{"template":"${t}","path":"a\nb"}]]}], "sha256:ef4e2f5bc6d236106efaf23f91011c1593bfaacc9b0ca2dea53e925b3425c25e"],
  ["buildContractUser", ["요청",[]], "\"전체 요청: 요청\\n\\n레인 (동시에 실행되고 서로의 코드를 보지 못합니다):\\n\""],
  ["buildContractUser", ["",[]], "\"전체 요청: \\n\\n레인 (동시에 실행되고 서로의 코드를 보지 못합니다):\\n\""],
  ["buildContractUser", ["전체 요청",[{"id":"api","paths":["api/"],"tasks":[{"id":"t1","title":"제목","request":"요청 문장"}]},{"id":"web","paths":["web/src/","web/public"],"tasks":[{"id":"t2","title":"Title","request":"do it"},{"id":"t3","title":"다음","request":"또"}]}]], "\"전체 요청: 전체 요청\\n\\n레인 (동시에 실행되고 서로의 코드를 보지 못합니다):\\n- api · 쓰기 경로: api/\\n  · t1 (제목): 요청 문장\\n- web · 쓰기 경로: web/src/, web/public\\n  · t2 (Title): do it\\n  · t3 (다음): 또\""],
  ["buildContractUser", ["요청",[{"id":"api","paths":[],"tasks":[]}]], "\"전체 요청: 요청\\n\\n레인 (동시에 실행되고 서로의 코드를 보지 못합니다):\\n- api · 쓰기 경로: \\n\""],
  ["buildContractUser", ["요청",[{"id":"api","paths":["a"],"tasks":[]}]], "\"전체 요청: 요청\\n\\n레인 (동시에 실행되고 서로의 코드를 보지 못합니다):\\n- api · 쓰기 경로: a\\n\""],
  ["buildContractUser", ["요청",[{"id":"api","paths":["a",null,"b"],"tasks":[]}]], "\"전체 요청: 요청\\n\\n레인 (동시에 실행되고 서로의 코드를 보지 못합니다):\\n- api · 쓰기 경로: a, , b\\n\""],
  ["buildContractUser", ["요청",[{"id":"api","paths":[null],"tasks":[]}]], "\"전체 요청: 요청\\n\\n레인 (동시에 실행되고 서로의 코드를 보지 못합니다):\\n- api · 쓰기 경로: \\n\""],
  ["buildContractUser", ["요청",[{"id":"","paths":[""],"tasks":[{"id":"","title":"","request":""}]}]], "\"전체 요청: 요청\\n\\n레인 (동시에 실행되고 서로의 코드를 보지 못합니다):\\n-  · 쓰기 경로: \\n  ·  (): \""],
  ["buildContractUser", ["요청",[{"id":"api","paths":["a","","b"],"tasks":[{"id":"t1","title":"a(b)","request":"줄1\n줄2"}]}]], "\"전체 요청: 요청\\n\\n레인 (동시에 실행되고 서로의 코드를 보지 못합니다):\\n- api · 쓰기 경로: a, , b\\n  · t1 (a(b)): 줄1\\n줄2\""],
  ["buildContractUser", ["요청\n끝\n",[{"id":"l","paths":["한글/","😀"],"tasks":[{"id":"t1","title":"😀","request":"😀"}]}]], "\"전체 요청: 요청\\n끝\\n\\n\\n레인 (동시에 실행되고 서로의 코드를 보지 못합니다):\\n- l · 쓰기 경로: 한글/, 😀\\n  · t1 (😀): 😀\""],
  ["buildContractUser", ["요청",[{"id":"a","paths":["x"],"tasks":[{"id":"1","title":"t","request":"r"}]},{"id":"b","paths":["y"],"tasks":[]},{"id":"c","paths":[],"tasks":[{"id":"2","title":"t","request":"r"}]}]], "\"전체 요청: 요청\\n\\n레인 (동시에 실행되고 서로의 코드를 보지 못합니다):\\n- a · 쓰기 경로: x\\n  · 1 (t): r\\n- b · 쓰기 경로: y\\n\\n- c · 쓰기 경로: \\n  · 2 (t): r\""],
];

function decode(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(decode);
  if (value !== null && typeof value === 'object') {
    const rep = (value as { $rep?: Array<[string, number]> }).$rep;
    if (rep) return rep.map(([unit, count]) => unit.repeat(count)).join('');
  }
  return value;
}

const asProject = (value: unknown): LoadedProject => value as LoadedProject;
const FUNCTIONS: Record<string, (...args: unknown[]) => unknown> = {
  buildContractSystem: (project) => buildContractSystem(asProject(project)),
  buildContractUser: (request, lanes) => buildContractUser(request as string, lanes as TaskLane[]),
};

function show(text: string): string {
  return text.length > 700 ? `sha256:${createHash('sha256').update(text).digest('hex')}` : text;
}

describe('lane-contracts 벡터(옛 TS가 낸 값)', () => {
  it('벡터가 충분하고 함수마다 있다', () => {
    expect(VECTORS.length).toBeGreaterThanOrEqual(10);
    for (const name of Object.keys(FUNCTIONS)) expect(VECTORS.filter(([fn]) => fn === name).length, name).toBeGreaterThanOrEqual(5);
  });

  it('모든 벡터가 옛 TS의 값과 같다', () => {
    const bad: string[] = [];
    VECTORS.forEach(([fn, args, expected], index) => {
      const actual = show(JSON.stringify(FUNCTIONS[fn]!(...(args.map(decode) as unknown[]))));
      if (actual !== expected) bad.push(`#${index} ${fn}(${JSON.stringify(args).slice(0, 120)})\n  기대 ${expected.slice(0, 160)}\n  실제 ${actual.slice(0, 160)}`);
    });
    expect(bad).toEqual([]);
  });
});

describe('의도한 차이: 짝 없는 서로게이트는 Rust 경계에서 U+FFFD가 된다(옛 TS에서는 이 시험이 실패한다)', () => {
  it('요청의 짝 없는 서로게이트(레인 계약 입력)', () => {
    expect(buildContractUser('a\udc00b', [])).toContain('전체 요청: a\ufffdb');
  });
});
