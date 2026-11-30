/**
 * 로컬 ChatGPT Agent(Codex) 세션에 저장된 지난 요청의 요약 한 건(session.json의 `codex.recent`).
 * 근거: docs/research/2026-09-25-knowledge-sharing-and-model-handoff.md 1.3·3.3
 */
export interface CodexRunSummary {
  request: string;
  summary: string;
  status: string;
}
