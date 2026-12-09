/**
 * 터미널 요청 시작 처리기의 순수 조각 벡터 생성기(ADR-282, #1612). 기대값은 진짜 TS가 만든다. 손으로 쓰지 않는다.
 *
 * - `format`: `formatTokenCount`(`apps/studio/lib/usage.ts`, `Intl.NumberFormat('ko-KR', { notation: 'compact', maximumFractionDigits: 1 })`)를 경계값과 촘촘한 값에서 부른다.
 * - `period`: `periodKey`(같은 파일). 시각마다 이 기계의 지역 날짜 성분(`getFullYear`·`getMonth`·`getDate`)과 키를 함께 적는다. Rust는 성분으로 키를 만들어 견준다(지역 시간대는 기계에 달려 벡터에 넣지 않는다).
 * - `limit`·`window`: `parseUserTokenLimit`·`parseUsageWindow`(같은 파일)가 받아들이는 값과 던지는 값.
 * - `clip`: `clipText`(`apps/studio/lib/server/sessions.ts`). 모듈이 서버 전체를 끌어와서 가져오지 못하므로 **소스에서 함수 본문을 잘라 그대로 돌린다**(잘라 내지 못하면 멈춘다).
 *   서로게이트 쌍 가운데를 자르면 Node는 짝 없는 서로게이트가 남는다. Rust 문자열은 담지 못해 U+FFFD가 된다(ADR-282): 이 사례는 `cutsPair`로 표시하고 기대값은 `toWellFormed()`한 값이다.
 *
 * 실행(저장소 루트): pnpm exec tsx --tsconfig apps/studio/tsconfig.json crates/jangseung-server/tests/vectors/gen-terminal-prompt-vectors.ts
 * 진짜 docker·모델·claude·네트워크를 쓰지 않는다. 임시 폴더도 쓰지 않는다.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describeWindow, formatTokenCount, parseUsageWindow, parseUserTokenLimit, periodKey } from '../../../../apps/studio/lib/usage';

const OUT = process.env.VECTOR_OUT ?? path.join(import.meta.dirname, 'terminal-prompt-vectors.json');
const SESSIONS = path.join(import.meta.dirname, '../../../../apps/studio/lib/server/sessions.ts');

// ── formatTokenCount ──
const formatInputs = new Set<number>([0, 1, 9, 10, 99, 100, 999, 1000, 1049, 1050, 1149, 1150, 1250, 1350, 1450, 1500, 9949, 9950, 9999, 10000, 10500, 12345, 12350, 15499, 15500, 99949, 99950, 99999, 100000, 123456, 999999, 1000000, 9999999, 12345678, 99999499, 99999500, 99999999, 100000000, 105000000, 123456789, 999999999999, 1000000000000, 1050000000000, 1500000000000, 2550000000000, 123456789012345, 1000000000000000, 10000000000000000, Number.MAX_SAFE_INTEGER]);
for (let n = 1; n < 400; n += 1) formatInputs.add(n * 37);
for (const unit of [1e3, 1e4, 1e8, 1e12]) for (let step = -3; step <= 3; step += 1) for (const base of [1, 2, 9, 10, 99]) formatInputs.add(Math.max(0, Math.round(base * unit) + step * Math.round(unit / 20)));
const format = [...formatInputs].filter((n) => Number.isSafeInteger(n) && n >= 0).sort((a, b) => a - b).map((n) => ({ count: n, text: formatTokenCount(n) }));

// ── periodKey ──
const instants = [new Date(2026, 0, 1, 0, 0, 0), new Date(2026, 8, 5, 12, 30, 0), new Date(2026, 11, 31, 23, 59, 59), new Date(2024, 1, 29, 8, 0, 0), new Date(2026, 9, 10, 0, 0, 1)];
const period = instants.flatMap((at) =>
  (['day', 'month'] as const).map((window) => ({ window, year: at.getFullYear(), month: at.getMonth() + 1, day: at.getDate(), key: periodKey(window, at) })),
);

// ── 설정 값 ──
const settle = <T>(read: () => T): { ok: T } | { throws: string } => {
  try {
    return { ok: read() };
  } catch (error) {
    return { throws: error instanceof Error ? error.message : String(error) };
  }
};
const limitInputs: Array<string | undefined> = [undefined, '', ' ', '  100  ', '1_000', '1_0_0_0', '__', '0', '00', '0_0', '-5', '1.5', '1e3', 'abc', '１２３', '12 3', '+5', '٣', '９', '99999999999999999999', `${'9'.repeat(400)}`, '  7  ', '﻿9'];
// JSON은 Infinity를 담지 못하므로 글자로 적는다(400자리 숫자는 `Number()`가 Infinity로 읽는다)
const limit = limitInputs.map((value) => ({ value: value ?? null, ...settle(() => { const n = parseUserTokenLimit(value); return n === undefined ? null : Number.isFinite(n) ? n : String(n); }) }));
const windowInputs: Array<string | undefined> = [undefined, '', '  ', 'day', 'DAY', ' Month ', 'month', 'MONTH', 'week', 'days', 'dAy', 'Mo nth', ' day', 'İ'];
const windows = windowInputs.map((value) => ({ value: value ?? null, ...settle(() => parseUsageWindow(value)) }));

// ── clipText(소스에서 잘라 그대로) ──
const source = readFileSync(SESSIONS, 'utf8');
const body = /function clipText\(text: string, limit: number\): string \{[\s\S]*?\n\}/.exec(source)?.[0];
if (!body || !/const TERMINAL_REQUEST_LIMIT = 8000;/.test(source)) throw new Error('sessions.ts에서 clipText·TERMINAL_REQUEST_LIMIT를 찾지 못했습니다');
const clipText = new Function(`${body.replace('(text: string, limit: number): string', '(text, limit)')}; return clipText;`)() as (text: string, limit: number) => string;
const clipCases: Array<{ name: string; text: string; limit: number }> = [
  { name: '한도 안', text: '가나다', limit: 8000 },
  { name: '딱 한도', text: 'a'.repeat(8000), limit: 8000 },
  { name: '한도보다 하나 많음', text: 'a'.repeat(8001), limit: 8000 },
  { name: '한글 긴 글', text: '가'.repeat(9000), limit: 8000 },
  { name: '빈 글', text: '', limit: 8000 },
  { name: '짧은 한도', text: 'abcdef', limit: 3 },
  { name: '이모지가 한도 안에서 끝남', text: `${'a'.repeat(7998)}😀bcd`, limit: 8000 },
  { name: '이모지가 한도에 걸려 잘림', text: `${'a'.repeat(7999)}😀bcd`, limit: 8000 },
  { name: '이모지만 한도 뒤', text: `${'a'.repeat(8000)}😀`, limit: 8000 },
  { name: '이모지 한도 2', text: '😀😀😀', limit: 3 },
  { name: '이모지 한도 4', text: '😀😀😀', limit: 4 },
];
const clip = clipCases.map((item) => {
  const raw = clipText(item.text, item.limit);
  return { ...item, text: item.text, expected: raw.toWellFormed(), cutsPair: raw !== raw.toWellFormed() };
});

const out = { format, period, limit, window: windows, describe: { day: describeWindow('day'), month: describeWindow('month') }, clip };
writeFileSync(OUT, `${JSON.stringify(out, null, 1)}\n`);
console.log(`format ${format.length}, period ${period.length}, limit ${limit.length}, window ${windows.length}, clip ${clip.length}개를 ${OUT}에 썼습니다`);
