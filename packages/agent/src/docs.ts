import { native } from '@jangseung/sandbox';

/** 문서 요약(첫 제목 뽑기)과 경로 상수. 새 문서 템플릿·색인·번호 계산은 웹 화면과 함께 지웠다(#1560). 판정은 Rust(crates/jangseung-guard/src/docs.rs)가 한다 */

export const DOCS_README_PATH = 'docs/README.md';

// ---------------------------------------------------------------------------
// ROADMAP.md: 단계(POC/MVP/Beta/v1)·마일스톤·현재 위치는 손으로 쓰고, "진행 현황" 구간만
// 요구사항 상태에서 자동으로 다시 만든다(ADR-098, 색인 재생성과 같은 관리되는 구간 방식).
// ---------------------------------------------------------------------------

export const ROADMAP_PATH = 'docs/ROADMAP.md';

export interface DocSummary {
  /** 프로젝트 루트 기준 경로(docs/02-결제도메인-핵심개념.md 같은) */
  path: string;
  /** 첫 H1(# 제목) 텍스트. 없으면 파일 이름에서 뽑는다 */
  title: string;
  /** 제목 바로 뒤 첫 문단(여러 줄이면 공백으로 이어 붙인다). 없으면 빈 문자열 */
  paragraph: string;
}

/** 문서 하나의 요약을 만든다(경로+내용). 제목이 없으면 파일 이름(확장자 뺀 마지막 조각)을 제목으로 쓴다 */
export function buildDocSummary(path: string, markdown: string): DocSummary {
  return JSON.parse(native.docsBuildDocSummary(path, markdown)) as DocSummary;
}

