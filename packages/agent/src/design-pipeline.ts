/**
 * "기능 흐름(파이프라인)" — 설계 먼저, 구현은 따로(ADR-100).
 *
 * 범수 님의 작업 방식을 코드로 강제한다: 설계는 메인 세션이 맡고, 구현은 저렴한 코더에게, 검토는 다른 계열
 * 모델이, 마지막 확인은 다시 설계한 쪽이 한다. "완료"(구현이 끝났다)와 "성공"(다른 계열 모델 검토 + 검증
 * 재실행 통과)을 나눈다. 지켜야 하는 조건은 프롬프트로 부탁하지 않고 서버가 막는다.
 *
 * 이 파일은 파일 IO·모델 호출을 하지 않는 순수 함수만 둔다(docs.ts와 같은 경계) — 실제로 세션 작업 복사본에
 * 읽고 쓰는 일은 studio의 sessions.ts가 맡는다. 설계 문서는 `docs/NN-제목.md`(docs.ts, 범용 설계 노트)와 다른
 * 자리인 `docs/design/NN-제목.md`에 둔다 — 요구사항 id·작업 묶음·승인 상태를 사이드카 JSON으로 함께 추적해야
 * 해서(승인 전에는 구현을 막는 서버 판정의 근거), 사람이 자유 형식으로 쓰는 기존 설계 노트와 섞지 않는다.
 *
 * 순수 판정(번호·경로, 묶음 표 읽기, 프롬프트·틀, 승인 확인, 검토 독립성, 완료·성공 판정)은 Rust
 * (`crates/jangseung-guard/src/design_pipeline.rs`, ADR-191 3단계 3o)가 한다. 여기에는 zod 스키마·타입·상수와 같은 이름·시그니처의
 * 껍데기만 남았다. 옛 구현은 시험 안에 두었다가 #1347에서 지웠다.
 */
import { encodeNative, native } from '@jangseung/sandbox';
import { z } from 'zod';

// ---------------------------------------------------------------------------
// 파일 이름 · 경로
// ---------------------------------------------------------------------------

export const DESIGN_PIPELINE_DIR = 'docs/design';

/** `docs/design/NN-제목.md` 경로 */
export function designPipelineDocPath(number: number, title: string): string {
  return native.designPipelineDocPath(number, title);
}

/** 설계 문서 옆에 두는 사이드카(요구사항 id·작업 묶음·승인 상태). 본문은 사람이 읽는 글이고, 이 파일만 서버가 판정에 쓴다 */
export function designPipelineSidecarPath(docPath: string): string {
  return native.designPipelineSidecarPath(docPath);
}

// ---------------------------------------------------------------------------
// 작업 묶음
// ---------------------------------------------------------------------------

export const DesignBundleSchema = z.object({
  id: z.string().min(1).max(20),
  title: z.string().min(1).max(200),
  doneCondition: z.string().max(2_000),
  /** 예상 시간(분) 범위. 범인·불확실성이 커 한 점이 아니라 범위로 받는다 */
  estimateMinMinutes: z.number().int().min(0),
  estimateMaxMinutes: z.number().int().min(0),
  deliverable: z.string().max(1_000),
  /** 이 묶음이 쓸 수 있는 경로(레인 쓰기 범위와 같은 모양) */
  writableScope: z.array(z.string().min(1)).max(50),
});

// ---------------------------------------------------------------------------
// 설계 문서 레코드(사이드카)
// ---------------------------------------------------------------------------

export const DesignDocStatusSchema = z.enum(['draft', 'approved']);

export const DesignDocRecordSchema = z.object({
  path: z.string().min(1),
  number: z.number().int().positive(),
  title: z.string().min(1).max(200),
  requirementIds: z.array(z.string()).max(100),
  bundles: z.array(DesignBundleSchema).max(50),
  status: DesignDocStatusSchema,
  createdAt: z.string(),
  createdBy: z.string(),
  approvedBy: z.string().optional(),
  approvedAt: z.string().optional(),
});
export type DesignDocRecord = z.infer<typeof DesignDocRecordSchema>;

// ---------------------------------------------------------------------------
// 승인 게이트(서버 강제)
// ---------------------------------------------------------------------------

export interface DesignApprovalCheck {
  blocked: boolean;
  /** 막은 이유가 된, 승인되지 않은 설계 문서들 */
  blockingDocs: DesignDocRecord[];
}

/**
 * 요청 글에 언급된 요구사항 id가, 아직 승인되지 않은 설계 문서가 다루는 범위에 걸리는지 확인한다.
 * 그 요구사항을 다루는 설계 문서가 하나도 없으면(아직 설계를 만들지 않은 프로젝트·요청) 막지 않는다 — 옵트인.
 */
export function checkDesignApproval(requirementIdsInRequest: readonly string[], designDocs: readonly DesignDocRecord[]): DesignApprovalCheck {
  if (requirementIdsInRequest.length === 0) return { blocked: false, blockingDocs: [] };
  // Rust는 막는 기록의 순번만 돌려주고, 원래 기록 객체는 여기서 골라 담는다. 모양이 어긋난 기록은 던진다(구현을 시작하지 않는다)
  const indexes = native.designPipelineCheckApproval(
    [...requirementIdsInRequest],
    encodeNative(designDocs.map((doc) => ({ status: doc.status, requirementIds: doc.requirementIds }))),
  );
  const blockingDocs = indexes.map((index) => designDocs[index]!);
  return { blocked: blockingDocs.length > 0, blockingDocs };
}

export const DESIGN_APPROVAL_REQUIRED_MESSAGE = '설계 승인 전에는 구현을 시작할 수 없습니다';

// ---------------------------------------------------------------------------
// 리뷰어 독립성(검토가 구현과 같은 모델 계열이면 "성공"으로 세지 않는다)
// ---------------------------------------------------------------------------

/** 세션 백엔드·API 모델 공급자를 뭉친 계열. claude-code·anthropic api 모델은 모두 claude다 */
export type ModelFamily = 'claude' | 'openai' | 'google' | 'commandcode' | 'opencode' | 'unknown';

export type ReviewIndependence = 'independent' | 'same-family' | 'unknown';

/** 구현·검토가 같은 계열이면 'same-family'(독립성 낮음), 둘 중 하나라도 모르면 'unknown', 다르면 'independent' */
export function reviewIndependence(implementer: ModelFamily, reviewer: ModelFamily): ReviewIndependence {
  return native.designPipelineReviewIndependence(implementer, reviewer) as ReviewIndependence;
}

