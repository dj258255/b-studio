import { readEnv } from '@jangseung/spec/env';

/**
 * 실험 기능을 드러낼지(JANGSEUNG_EXPERIMENTAL). 기본은 숨긴다.
 *
 * 지원 범위는 단일 세션 + 로컬 CLI 백엔드(claude-code) + 로컬 Docker와 desk + 이 컴퓨터 방식 세션 터미널이다(docs/status.md, ADR-166, ADR-200).
 * 그 밖의 기능(작업 분해·여러 명 비교·
 * 나란히 보기, 디자인 비교 등)은 코드를 지우지 않고 화면과 에이전트 도구에서 기본으로 숨긴다.
 * 숨기는 것일 뿐 막는 것이 아니다 — API와 페이지 주소는 그대로 있고, 벤치와 E2E도 그대로 쓴다.
 * 예외로 컨테이너 방식 세션 터미널은 이 값이 없으면 열지 않는다(apps/studio/lib/server/terminal-allowed.ts).
 */
export function experimentalEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const value = readEnv(env, 'JANGSEUNG_EXPERIMENTAL')?.trim().toLowerCase();
  return value === '1' || value === 'true' || value === 'on';
}
