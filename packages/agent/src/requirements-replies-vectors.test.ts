import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parsePlannerReply } from './task-plan';

/**
 * 작업 계획 모델 답 읽기(ADR-191 3단계 3ad)의 벡터. 기대값은 옮기기 전 TS가 낸 JSON 글자다(`requirements-replies-vectors.json`).
 * 요구사항 추출·추천 답을 읽던 벡터(고치기·추천·미리보기·JSON 경로·상한·사용량 합)는 그 코드와 함께 지웠다(#1560).
 * 인식하는 꼴마다 거의 같은 거부 입력을 넣었다: 펜스(표지 없음·대문자·붙임·하나뿐·네 개·안의 펜스), JSON 이름의 대소문자·덧붙임·유니코드 접힘 글자.
 */
interface Vector { name: string; fn: string; args: unknown[]; out: unknown; intended?: boolean }
const { vectors } = JSON.parse(readFileSync(new URL('./requirements-replies-vectors.json', import.meta.url), 'utf8')) as { vectors: Vector[] };

function call(vector: Vector): unknown {
  const [a] = vector.args as [never];
  switch (vector.fn) {
    case 'planner': return parsePlannerReply(a);
    default: throw new Error(`모르는 fn ${vector.fn}`);
  }
}

function run(vector: Vector): string {
  try {
    return JSON.stringify(call(vector)) ?? JSON.stringify({ __undefined: true });
  } catch (error) {
    return JSON.stringify({ __throws: error instanceof Error ? error.message : String(error) });
  }
}

describe('모델 답 읽기 벡터', () => {
  it('입력이 비지 않았다', () => {
    expect(vectors.length).toBeGreaterThanOrEqual(29);
    expect(vectors.filter((v) => v.fn === 'planner').length).toBeGreaterThanOrEqual(6);
    // 값과 던짐이 모두 있다
    expect(vectors.filter((v) => JSON.stringify(v.out).includes('__throws')).length).toBeGreaterThan(5);
    expect(vectors.filter((v) => !JSON.stringify(v.out).includes('__throws')).length).toBeGreaterThan(20);
  });

  it('새 구현은 모든 벡터와 같다', () => {
    const failed = vectors.filter((vector) => run(vector) !== JSON.stringify(vector.out));
    expect(failed.map((v) => v.name)).toEqual([]);
  });
});
