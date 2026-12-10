import { describe, expect, it } from 'vitest';
import { photoText, startRustTarget } from './harness';
import { readBaseline, runScenario } from './run-scenario';
import { agentScenarios, deskScenarios, terminalScenarios, type Scenario } from './scenarios';

/**
 * 세션 기준 사진(`session-baseline.test.ts`)의 시나리오를 Rust 엔진(`--engine rust`, Node 없음)에도 돌린다(H8d).
 * 사진(`__baselines__/<이름>.json`)은 Node 서버(앞단 + Node)가 낸 값 그대로다. Rust 엔진의 사진은 **그 파일과 글자까지 같아야** 통과한다. 이 시험은 사진을 만들지도 고치지도 않는다.
 *
 * 범위는 claude-code + 이 컴퓨터 방식(`JANGSEUNG_TERMINAL=host`)이다. 훅 node는 `startRustTarget`이 이 시험을 돌리는 node의 실제 경로를 `JANGSEUNG_HOOK_NODE`로 준다(Node 대상의 환경은 그대로다).
 *
 * Rust 엔진에 아직 없는 것이 필요하거나 사진이 갈리는 시나리오는 `EXCLUDED`에 이름·이유·맡은 조각을 적어 뺀다. 목록의 이름이 실제 시나리오에 없으면 시험이 실패하고(아래 첫 시험),
 * 목록에 없는 시나리오는 전부 돈다. 빠진 시나리오가 조용히 늘지 않게 한다.
 * `kind: 'missing'`은 엔진에 그 기능·라우트가 아직 없는 것, `kind: 'diff'`는 같은 입력에 사진이 갈리는 것(후속 이슈 필요)이다.
 */
interface Exclusion {
  kind: 'missing' | 'diff';
  /** 사진이 갈리거나 돌 수 없는 까닭(사진 diff 요지 + 원인) */
  reason: string;
  /** 맡은 조각 */
  piece: string;
}

const FILE_WATCH = '파일 감시(files_changed 이벤트·fileRevision)가 없어 사진의 `files_changed`·`fileRevision`이 갈린다(`close_file_watcher`는 옮기지 않기로 사람이 정했다, watch_run.rs)';
const WRITER_OURS = '체크포인트를 읽을 때 작성자를 기본값으로 견줘, 서버 환경 JANGSEUNG_GIT_AUTHOR_*로 만든 체크포인트가 "우리 것"이 아니게 되어 통과 기록(passedStages·incomplete)이 사라진다(session_repo가 환경을 보지 않는다)';
const USAGE = 'session.json의 사용량(usageByModel·lastUsageAt·version)이 없다';

const diff = (piece: string, ...reasons: string[]): Exclusion => ({ kind: 'diff', reason: `Rust 차이: ${reasons.join(' / ')}`, piece });
const WATCH_PIECE = '파일 감시(제품 결정 대기)';
const OURS_PIECE = '체크포인트 작성자(ours) 읽기(후속 이슈 필요: 통과 기록을 믿는 판정이라 고치지 않고 보고)';

const EXCLUDED: Record<string, Exclusion> = {
  // ── 사진이 갈리는 것 ──
  'terminal-pass-checkpoint': diff(`${WATCH_PIECE} + ${OURS_PIECE}`, FILE_WATCH, WRITER_OURS),
  'terminal-gate-feedback-then-pass': diff(`${WATCH_PIECE} + ${OURS_PIECE}`, FILE_WATCH, WRITER_OURS),
  'terminal-attempts-exhausted': diff(`${WATCH_PIECE} + 게이트 반복 알림`, FILE_WATCH, '같은 게이트 실패가 되풀이되면 내는 notice 이벤트가 없다(session-gate-repeat)'),
  'terminal-platform-failure': diff(WATCH_PIECE, FILE_WATCH),
  'terminal-max-turns-pass': diff(`${WATCH_PIECE} + 터미널 사용량 기록 + ${OURS_PIECE}`, FILE_WATCH, USAGE, WRITER_OURS),
  'terminal-max-turns-fail': diff(`${WATCH_PIECE} + 터미널 사용량 기록`, FILE_WATCH, USAGE),
  'desk-hook-session-end-closes-run': diff(WATCH_PIECE, FILE_WATCH),
  'desk-hook-session-end-after-feedback': diff(WATCH_PIECE, FILE_WATCH),
  'desk-hook-stop-failure': diff(`${WATCH_PIECE} + ${OURS_PIECE}`, FILE_WATCH, WRITER_OURS),
  'desk-hook-notification': diff('Notification 훅의 사람 기다림 표시(후속 이슈 필요)', 'Notification 훅(권한 확인 창)이 `terminalAttention` 표시와 `terminal_attention` 이벤트를 세우지 않는다(지우는 쪽만 있다)'),
  'desk-telemetry': diff(`${WATCH_PIECE} + 터미널 사용량 기록 + ${OURS_PIECE}`, FILE_WATCH, USAGE, WRITER_OURS),
  'desk-gate-file-moved': diff(`${WATCH_PIECE} + ${OURS_PIECE}`, FILE_WATCH, WRITER_OURS),
  'desk-gateway-tamper': diff(`${WATCH_PIECE} + ${OURS_PIECE}`, FILE_WATCH, WRITER_OURS),
  'desk-user-commit-unwound': diff(`${WATCH_PIECE} + ${OURS_PIECE}`, FILE_WATCH, WRITER_OURS),
  'desk-user-branch-switch-reverted': diff(WATCH_PIECE, FILE_WATCH),

  // ── 엔진에 아직 없어 돌 수 없는 것 ──
  'terminal-cancel-revert': { kind: 'missing', reason: '화면의 취소 라우트(POST /api/sessions/:id/runs/:runId/cancel)가 없어 501이고 run_finished가 오지 않는다', piece: '실행 취소 라우트(조각 미정)' },
  'terminal-local-workspace-platform-failure': { kind: 'missing', reason: '로컬 방식(workspace: local) 세션 만들기가 501이다', piece: '로컬 방식 만들기' },
  'desk-direct-first-request-pass': { kind: 'missing', reason: '첫 요청 인자로 만들기(startRouted: 만들기 뒤 열기 + 첫 요청을 CLI 인자로)가 없어 CLI가 뜨지 않는다', piece: 'T9 첫 요청 인자' },
  'desk-rules-first-request-pass': { kind: 'missing', reason: '규칙으로 고르기(route: rules)는 501이고, 첫 요청 인자로 만들기도 없다', piece: 'T9 + 규칙으로 고르기' },
  'desk-first-request-not-started': { kind: 'missing', reason: '첫 요청 인자로 만들기(startRouted)가 없다', piece: 'T9 첫 요청 인자' },
  'desk-check-changes-first-request': { kind: 'missing', reason: '첫 요청 인자로 만들기(startRouted)가 없다', piece: 'T9 첫 요청 인자' },
  'desk-stop-resume-turn': { kind: 'missing', reason: '다시 켜기(POST /api/sessions/:id/resume)가 없어 501이고 resumed 이벤트가 오지 않는다', piece: '다시 켜기 라우트(조각 미정)' },
  'desk-stop-while-running': { kind: 'missing', reason: '다시 켜기(POST /api/sessions/:id/resume)가 없어 501이고 resumed 이벤트가 오지 않는다', piece: '다시 켜기 라우트(조각 미정)' },
  'desk-check-changes': { kind: 'missing', reason: 'POST /api/sessions/:id/check-changes가 없어 501이다', piece: 'check-changes 라우트(조각 미정)' },
  'desk-agents-overview': { kind: 'missing', reason: 'GET /api/agents가 없어 501이다', piece: 'T8 /api/agents' },
  'desk-agents-stream': { kind: 'missing', reason: 'GET /api/agents/stream이 없어 501이다', piece: 'T8 /api/agents/stream' },
  'fleet-terminal-two-candidates': { kind: 'missing', reason: 'Fleet 만들기가 없어 501이다(agentScenarios)', piece: 'Fleet' },
  'task-plan-terminal-two-lanes': { kind: 'missing', reason: '작업 분해 만들기가 없어 501이다(agentScenarios)', piece: '작업 분해' },
};

const all: Scenario[] = [...terminalScenarios, ...deskScenarios, ...agentScenarios];
const included = all.filter((scenario) => !(scenario.name in EXCLUDED));

describe('Rust 대상 시나리오 목록', () => {
  it('제외 목록의 이름은 모두 실제 시나리오에 있고, 시나리오 이름은 겹치지 않는다', () => {
    const names = all.map((scenario) => scenario.name);
    expect(new Set(names).size).toBe(names.length);
    expect(Object.keys(EXCLUDED).filter((name) => !names.includes(name))).toEqual([]);
    // 제외 항목은 이유와 맡은 조각을 비우지 않는다
    for (const [name, entry] of Object.entries(EXCLUDED)) {
      expect(entry.reason.length, name).toBeGreaterThan(10);
      expect(entry.piece.length, name).toBeGreaterThan(1);
    }
  });

  it('돌리는 시나리오와 뺀 시나리오를 합치면 전부이고, 돌리는 것이 하나 이상 있다', () => {
    expect(included.length).toBeGreaterThan(0);
    expect(included.length + Object.keys(EXCLUDED).length).toBe(all.length);
  });
});

describe.concurrent('Rust 엔진이 Node 사진과 같은 사진을 내는 세션 시나리오', () => {
  for (const scenario of included) {
    it(
      `${scenario.name}: ${scenario.covers}`,
      async ({ expect }) => {
        const snapshot = await runScenario(scenario, startRustTarget);
        expect(snapshot.docker).toMatchObject({ unknown: [] });
        expect(scenario.check?.(snapshot) ?? []).toEqual([]);
        // 사진은 Node가 만든 파일과 글자까지 같아야 한다(이 시험은 파일을 만들거나 고치지 않는다)
        expect(photoText(snapshot)).toBe(await readBaseline(scenario.name));
      },
      240_000,
    );
  }
});
