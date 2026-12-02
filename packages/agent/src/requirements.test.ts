

import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { buildAllMustHavesPrefill, buildRequirementWorkPrefill, carryForwardRequirementRevision, computeRequirementStatus, discardRevisionIfNeverSaved, extractImplementsTrailers, findCheckpointMentions, findGateCheckMentions, findMentionedIds, findUnexecutedTests, findUnverifiedScenarioIds, lintRequirement, alignScenarioIds, parseRequirementsMarkdown, partitionManualSteps, requirementConfidence, requirementIsReady, requirementsReadyBadge, requirementVerificationSource, reviseRequirementIfChanged, scanTestFilesForRequirementId, serializeRequirementsMarkdown, summarizeCoverage, type GateCheckResult, type MatrixTestRunRow, type Requirement, type RequirementEvidence } from './requirements';

const sample: Requirement = {
  id: 'R1',
  title: '로그인 API',
  kind: 'api',
  acceptance: ['이메일·비밀번호로 로그인하면 토큰을 돌려준다', '잘못된 비밀번호면 401을 돌려준다'],
  priority: 'must',
};

describe('serializeRequirementsMarkdown / parseRequirementsMarkdown', () => {
  it('왕복하면 같은 요구사항을 돌려준다', () => {
    const requirements = [sample, { ...sample, id: 'R2', title: '목록 화면', kind: 'ui' as const, priority: 'should' as const }];
    const markdown = serializeRequirementsMarkdown(requirements, { R1: '검증됨' });
    expect(markdown).toContain('## R1. 로그인 API');
    expect(markdown).toContain('- 상태: 검증됨');
    expect(markdown).toContain('<!-- b-studio-requirements');
    const { requirements: parsed } = parseRequirementsMarkdown(markdown);
    expect(parsed).toEqual(requirements);
  });

  it('사람이 제목·인수 조건을 손으로 고쳐도 그 값을 그대로 읽는다', () => {
    const markdown = serializeRequirementsMarkdown([sample]);
    const edited = markdown.replace('로그인 API', '로그인 API(이메일)').replace('이메일·비밀번호로 로그인하면 토큰을 돌려준다', '이메일·비밀번호로 로그인하면 JWT를 돌려준다');
    const { requirements } = parseRequirementsMarkdown(edited);
    expect(requirements[0]!.title).toBe('로그인 API(이메일)');
    expect(requirements[0]!.acceptance[0]).toBe('이메일·비밀번호로 로그인하면 JWT를 돌려준다');
  });

  it('사람이 인수 조건을 하나 더 추가해도 읽는다', () => {
    const markdown = serializeRequirementsMarkdown([sample]);
    const edited = markdown.replace('  - 잘못된 비밀번호면 401을 돌려준다', '  - 잘못된 비밀번호면 401을 돌려준다\n  - 토큰은 24시간 뒤 만료된다');
    const { requirements } = parseRequirementsMarkdown(edited);
    expect(requirements[0]!.acceptance).toHaveLength(3);
  });

  it('마크다운 구조가 완전히 깨지면 JSON 블록으로 되돌아간다', () => {
    const markdown = serializeRequirementsMarkdown([sample]);
    const broken = `이 파일은 완전히 다시 쓰였습니다.\n\n${markdown.slice(markdown.indexOf('<!--'))}`;
    const { requirements } = parseRequirementsMarkdown(broken);
    expect(requirements).toEqual([sample]);
  });

  it('아무 구조도 JSON 블록도 없으면 빈 배열', () => {
    expect(parseRequirementsMarkdown('그냥 아무 텍스트').requirements).toEqual([]);
  });

  it('"## 가정" 절도 왕복한다', () => {
    const markdown = serializeRequirementsMarkdown([sample], {}, ['seed 데이터 기준 게시글 42건', '페이지네이션 필요']);
    expect(markdown).toContain('## 가정');
    expect(markdown).toContain('- seed 데이터 기준 게시글 42건');
    const { assumptions } = parseRequirementsMarkdown(markdown);
    expect(assumptions).toEqual(['seed 데이터 기준 게시글 42건', '페이지네이션 필요']);
  });

  it('가정이 없으면 "## 가정" 절 자체를 쓰지 않는다', () => {
    const markdown = serializeRequirementsMarkdown([sample]);
    expect(markdown).not.toContain('## 가정');
    expect(parseRequirementsMarkdown(markdown).assumptions).toEqual([]);
  });

  it('사람이 "## 가정" 절을 통째로 지우면 가정 없음으로 본다', () => {
    const markdown = serializeRequirementsMarkdown([sample], {}, ['지울 가정']);
    const withoutAssumptions = markdown.replace(/## 가정\n- 지울 가정\n\n/, '');
    expect(parseRequirementsMarkdown(withoutAssumptions).assumptions).toEqual([]);
  });

  it('이 기능 전에 저장된 옛 JSON 블록(배열 형식)도 읽는다', () => {
    const legacy = `# 요구사항\n\n## R1. 로그인 API\n\n<!-- b-studio-requirements\n${JSON.stringify([sample], null, 2)}\n-->\n`;
    const broken = `구조가 깨졌습니다.\n\n${legacy.slice(legacy.indexOf('<!--'))}`;
    const { requirements, assumptions } = parseRequirementsMarkdown(broken);
    expect(requirements).toEqual([sample]);
    expect(assumptions).toEqual([]);
  });
});

describe('evidence: mentions', () => {
  it('findCheckpointMentions은 메시지에 id가 있는 체크포인트만 남긴다', () => {
    const checkpoints = [
      { sha: 'a', shortSha: 'a', message: '요청: [R3] 로그인 추가' },
      { sha: 'b', shortSha: 'b', message: '요청: 목록 화면' },
    ];
    expect(findCheckpointMentions(checkpoints, 'R3')).toHaveLength(1);
  });

  it('findGateCheckMentions은 이름에 id가 있는 확인만 남긴다', () => {
    const checks = [
      { name: 'R3 로그인 테스트', ok: true },
      { name: '목록 화면 테스트', ok: true },
    ];
    expect(findGateCheckMentions(checks, 'R3')).toHaveLength(1);
  });
});

describe('scanTestFilesForRequirementId', () => {
  it('Vitest/Jest it·test 이름에서 id를 찾는다', () => {
    const files = [{ path: 'src/login.test.ts', content: `it('R3 로그인 성공', () => {});\ntest('R4 로그아웃', () => {});` }];
    expect(scanTestFilesForRequirementId(files, 'R3')).toEqual([{ file: 'src/login.test.ts', name: 'R3 로그인 성공' }]);
  });

  it('JUnit @DisplayName에서 id를 찾는다', () => {
    const files = [{ path: 'src/test/LoginTest.java', content: `@DisplayName("R3 로그인 성공")\n@Test\nvoid login() {}` }];
    expect(scanTestFilesForRequirementId(files, 'R3')).toEqual([{ file: 'src/test/LoginTest.java', name: 'R3 로그인 성공' }]);
  });

  it('JUnit 메서드 이름에 id가 붙어 있으면 찾는다', () => {
    const files = [{ path: 'src/test/LoginTest.java', content: `@Test\nvoid testR3Login() {}` }];
    expect(scanTestFilesForRequirementId(files, 'R3')).toEqual([{ file: 'src/test/LoginTest.java', name: 'testR3Login' }]);
  });

  it('R31처럼 다른 id의 일부이면 R3로 잡지 않는다', () => {
    const files = [{ path: 'src/test/LoginTest.java', content: `@Test\nvoid testR31Login() {}` }];
    expect(scanTestFilesForRequirementId(files, 'R3')).toEqual([]);
  });

  it('테스트 파일이 아니면 무시한다', () => {
    const files = [{ path: 'src/login.ts', content: `it('R3 로그인', () => {});` }];
    expect(scanTestFilesForRequirementId(files, 'R3')).toEqual([]);
  });
});

describe('computeRequirementStatus', () => {
  it('증거가 없으면 미착수', () => {
    expect(computeRequirementStatus({ checkpoints: [], tests: [], gateChecks: [] })).toBe('미착수');
  });

  it('체크포인트만 있으면 작업 중', () => {
    expect(computeRequirementStatus({ checkpoints: [{ sha: 'a', shortSha: 'a', message: 'R1' }], tests: [], gateChecks: [] })).toBe('작업 중');
  });

  it('테스트만 있어도 작업 중', () => {
    expect(computeRequirementStatus({ checkpoints: [], tests: [{ file: 'a.test.ts', name: 'R1' }], gateChecks: [] })).toBe('작업 중');
  });

  it('id가 붙은 게이트 확인이 모두 통과하면 검증됨', () => {
    expect(computeRequirementStatus({ checkpoints: [], tests: [], gateChecks: [{ name: 'R1', ok: true }] })).toBe('검증됨');
  });

  it('id가 붙은 게이트 확인이 하나라도 실패하면 실패', () => {
    expect(
      computeRequirementStatus({ checkpoints: [], tests: [], gateChecks: [{ name: 'R1 a', ok: true }, { name: 'R1 b', ok: false }] }),
    ).toBe('실패');
  });

  it('게이트 확인이 없어도 테스트 탭 실행에서 통과한 테스트가 있으면 검증됨(버그 리포트: 테스트 탭 실행이 증거로 치지 않던 문제)', () => {
    const testRun = { at: '2026-01-01T09:17:00.000Z', sha: '57cb22c1', shortSha: '57cb22c', passed: 5, failed: 0 };
    expect(computeRequirementStatus({ checkpoints: [], tests: [], gateChecks: [], testRun })).toBe('검증됨');
  });

  it('테스트 탭 실행에 실패한 테스트가 있으면 실패', () => {
    const testRun = { at: '2026-01-01T09:17:00.000Z', sha: '57cb22c1', shortSha: '57cb22c', passed: 3, failed: 1 };
    expect(computeRequirementStatus({ checkpoints: [], tests: [], gateChecks: [], testRun })).toBe('실패');
  });

  it('게이트 확인과 테스트 탭 실행이 둘 다 있으면 게이트가 우선한다(기존 규칙 그대로)', () => {
    const testRun = { at: '2026-01-01T09:17:00.000Z', sha: '57cb22c1', shortSha: '57cb22c', passed: 5, failed: 0 };
    expect(computeRequirementStatus({ checkpoints: [], tests: [], gateChecks: [{ name: 'R1', ok: false }], testRun })).toBe('실패');
  });
});

describe('requirementConfidence', () => {
  it('상태별로 신호등 점을 돌려준다', () => {
    expect(requirementConfidence('검증됨')).toBe('🟢');
    expect(requirementConfidence('작업 중')).toBe('🟡');
    expect(requirementConfidence('미착수')).toBe('🔴');
    expect(requirementConfidence('실패')).toBe('🔴');
  });
});

describe('summarizeCoverage', () => {
  it('전체·검증 수와 must 미검증을 센다', () => {
    const requirements: Requirement[] = [sample, { ...sample, id: 'R2', priority: 'should' }, { ...sample, id: 'R3', priority: 'must' }];
    const coverage = summarizeCoverage(requirements, { R1: '검증됨', R2: '검증됨', R3: '작업 중' });
    expect(coverage.text).toBe('3개 중 2개 검증됨');
    expect(coverage.mustTotal).toBe(2);
    expect(coverage.mustVerified).toBe(1);
    expect(coverage.mustGapText).toBe('필수(must) 요구사항 1개 미검증');
  });

  it('must가 모두 검증됐으면 mustGapText가 없다', () => {
    const coverage = summarizeCoverage([sample], { R1: '검증됨' });
    expect(coverage.mustGapText).toBeUndefined();
  });
});

describe('prefill', () => {
  it('buildRequirementWorkPrefill은 id·제목·인수 조건·테스트 안내를 담는다', () => {
    const text = buildRequirementWorkPrefill(sample);
    expect(text).toContain('[R1] 로그인 API');
    expect(text).toContain('이메일·비밀번호로 로그인하면 토큰을 돌려준다');
    expect(text).toContain('테스트 이름에 R1을(를) 넣어');
  });

  it('buildAllMustHavesPrefill은 must만 나열한다', () => {
    const requirements: Requirement[] = [sample, { ...sample, id: 'R2', priority: 'could', title: '보너스' }];
    const text = buildAllMustHavesPrefill(requirements);
    expect(text).toContain('[R1] 로그인 API');
    expect(text).not.toContain('보너스');
  });
});

// ---------------------------------------------------------------------------
// ADR-090: EARS·시나리오·NFR·개정/재확인·재추출 병합·추적 매트릭스
// ---------------------------------------------------------------------------

const withEars: Requirement = {
  id: 'R1',
  title: '로그인 API',
  kind: 'api',
  priority: 'must',
  acceptance: ['이메일·비밀번호로 로그인하면 토큰을 돌려준다'],
  ears: { pattern: 'event', statement: '사용자가 로그인을 요청하면 시스템은 토큰을 발급해야 한다' },
  scenarios: [{ id: 'R1.1', given: '유효한 자격 증명이 주어지면', when: '로그인을 요청하면', then: '200과 토큰을 돌려준다' }],
};

describe('경계 안전 정규식(\\bR\\d+(\\.\\d+)?\\b)', () => {
  it('findMentionedIds는 R1과 R10을 서로 다른 토큰으로 본다', () => {
    expect(findMentionedIds('R1 그리고 R10을 함께 확인')).toEqual(['R1', 'R10']);
  });

  it('findMentionedIds는 시나리오 id(R4.1)를 통째로 하나의 토큰으로 잡는다', () => {
    expect(findMentionedIds('R4.1 시나리오 확인')).toEqual(['R4.1']);
  });
});

describe('findMentionedIds — 범위 표기는 개별 언급이 아니다(다그푸딩 마찰 136)', () => {
  it('"R1~R32" 범위 표기의 양 끝 id는 뽑지 않는다(물결)', () => {
    expect(findMentionedIds('docs: 요구사항을 정리한다 (R1~R32)')).toEqual([]);
  });

  it('"R1-R32"(하이픈)·"R1–R32"(en dash) 범위 표기도 양 끝을 뽑지 않는다', () => {
    expect(findMentionedIds('R1-R32')).toEqual([]);
    expect(findMentionedIds('R1–R32')).toEqual([]);
  });

  it('범위 표기 앞뒤의 다른 언급은 그대로 각각 센다', () => {
    expect(findMentionedIds('R5 완료, 전체 범위는 R1~R32')).toEqual(['R5']);
  });

  it('구두점 없이 따로 나오는 "R1 그리고 R32"는 범위가 아니라 각각의 자유 언급으로 센다', () => {
    expect(findMentionedIds('R1 그리고 R32를 함께 확인')).toEqual(['R1', 'R32']);
  });
});

describe('extractImplementsTrailers', () => {
  it('"Implements: R4" 트레일러를 찾는다', () => {
    expect(extractImplementsTrailers('feat: 로그인\n\nImplements: R4')).toEqual([{ id: 'R4' }]);
  });

  it('"Implements: R4.1@rev2"처럼 개정까지 있으면 함께 읽는다', () => {
    expect(extractImplementsTrailers('Implements: R4.1@rev2')).toEqual([{ id: 'R4.1', rev: 2 }]);
  });

  it('트레일러가 있으면 자유 언급보다 그것만 증거로 삼는다(findCheckpointMentions)', () => {
    const checkpoints = [
      { sha: 'a', shortSha: 'a', message: 'Implements: R4' },
      { sha: 'b', shortSha: 'b', message: 'R4 관련 이야기(트레일러 아님)' },
    ];
    expect(findCheckpointMentions(checkpoints, 'R4')).toEqual([checkpoints[0]]);
  });

  it('트레일러가 하나도 없으면 자유 언급으로 대신한다', () => {
    const checkpoints = [{ sha: 'a', shortSha: 'a', message: '[R4] 로그인' }];
    expect(findCheckpointMentions(checkpoints, 'R4')).toEqual(checkpoints);
  });
});

describe('computeRequirementHash / requirementContentDrifted / reviseRequirementIfChanged', () => {
  it('내용이 안 바뀌면 다시 저장해도 rev·hash·revisedAt이 그대로다', () => {
    const saved = reviseRequirementIfChanged(withEars, '2026-01-01T00:00:00.000Z');
    const resaved = reviseRequirementIfChanged({ ...saved }, '2026-02-01T00:00:00.000Z');
    expect(resaved).toEqual(saved);
  });
});

describe('carryForwardRequirementRevision', () => {
  it('이전 값의 rev·hash·revisedAt을 물려받는다(클라이언트가 안 보내도)', () => {
    const saved = reviseRequirementIfChanged(withEars, '2026-01-01T00:00:00.000Z');
    const next = carryForwardRequirementRevision({ ...withEars, title: '로그인 API(이메일)' }, saved);
    expect(next.rev).toBe(saved.rev);
    expect(next.hash).toBe(saved.hash);
    expect(next.revisedAt).toBe(saved.revisedAt);
  });

  it('다음 값이 이미 rev·hash를 갖고 있으면 그 값을 존중한다', () => {
    const saved = reviseRequirementIfChanged(withEars, '2026-01-01T00:00:00.000Z');
    const next = carryForwardRequirementRevision({ ...withEars, rev: 9, hash: 'own-hash' }, saved);
    expect(next.rev).toBe(9);
    expect(next.hash).toBe('own-hash');
  });

  it('이전 값이 없으면(새 요구사항) 그대로 돌려준다', () => {
    expect(carryForwardRequirementRevision(withEars, undefined)).toEqual(withEars);
  });
});

describe('discardRevisionIfNeverSaved — 첫 저장은 개정이 아니다(버그 리포트 33)', () => {
  it('저장된 적이 없는데(previouslySaved 없음) rev·hash·revisedAt을 들고 있으면(다른 세션에서 이어받은 추출 결과 등) 모두 버린다', () => {
    const inherited: Requirement = { ...withEars, rev: 5, hash: '다른-세션-해시', revisedAt: '2026-01-01T00:00:00.000Z' };
    const result = discardRevisionIfNeverSaved(inherited, undefined);
    expect(result.rev).toBeUndefined();
    expect(result.hash).toBeUndefined();
    expect(result.revisedAt).toBeUndefined();
    // 나머지 필드는 그대로다
    expect(result.title).toBe(withEars.title);
  });

  it('저장된 적이 있으면(previouslySaved 있음) 손대지 않는다', () => {
    const previouslySaved = reviseRequirementIfChanged(withEars, '2026-01-01T00:00:00.000Z');
    const incoming: Requirement = { ...withEars, title: '로그인 API(이메일)', rev: 9, hash: 'own-hash' };
    expect(discardRevisionIfNeverSaved(incoming, previouslySaved)).toEqual(incoming);
  });
});

describe('computeRequirementStatus — 재확인 필요(ADR-090)', () => {
  const emptyEvidence = { checkpoints: [], tests: [], gateChecks: [] };

  it('requirement를 안 주면(기존 호출) 예전 규칙 그대로다', () => {
    expect(computeRequirementStatus(emptyEvidence)).toBe('미착수');
    expect(computeRequirementStatus({ ...emptyEvidence, tests: [{ file: 'a.test.ts', name: 'R1' }] })).toBe('작업 중');
  });

  it('내용이 지금 드리프트돼 있으면(아직 저장 전) 증거와 무관하게 재확인 필요', () => {
    const saved = reviseRequirementIfChanged(withEars, '2026-01-01T00:00:00.000Z');
    const drifted = { ...saved, title: '다른 제목' };
    const evidenceWithGate = { checkpoints: [], tests: [], gateChecks: [{ name: 'R1', ok: true }] };
    expect(computeRequirementStatus(evidenceWithGate, drifted)).toBe('재확인 필요');
  });

  it('개정이 오른 뒤 새 증거가 없으면 재확인 필요(첫 저장만으로는 재확인 필요가 되지 않는다 — 진짜 두 번째 저장이어야 한다)', () => {
    const firstSave = reviseRequirementIfChanged(withEars, '2026-01-15T00:00:00.000Z');
    const revised = reviseRequirementIfChanged({ ...firstSave, title: '다른 제목' }, '2026-02-01T00:00:00.000Z');
    const staleCheckpoint = { sha: 'a', shortSha: 'a', message: 'R1', createdAt: '2026-01-01T00:00:00.000Z' };
    expect(computeRequirementStatus({ checkpoints: [staleCheckpoint], tests: [], gateChecks: [] }, revised)).toBe('재확인 필요');
  });

  it('개정이 오른 뒤(revisedAt) 그 시각보다 나중인 체크포인트가 있으면 평소 규칙으로 돌아간다', () => {
    const firstSave = reviseRequirementIfChanged(withEars, '2026-01-15T00:00:00.000Z');
    const revised = reviseRequirementIfChanged({ ...firstSave, title: '다른 제목' }, '2026-02-01T00:00:00.000Z');
    const freshCheckpoint = { sha: 'a', shortSha: 'a', message: 'R1', createdAt: '2026-03-01T00:00:00.000Z' };
    expect(computeRequirementStatus({ checkpoints: [freshCheckpoint], tests: [], gateChecks: [] }, revised)).toBe('작업 중');
  });

  it('개정이 오른 뒤라도 게이트 확인이 있으면(항상 최신 실행이라 본다) 재확인됐다고 본다', () => {
    const firstSave = reviseRequirementIfChanged(withEars, '2026-01-15T00:00:00.000Z');
    const revised = reviseRequirementIfChanged({ ...firstSave, title: '다른 제목' }, '2026-02-01T00:00:00.000Z');
    expect(computeRequirementStatus({ checkpoints: [], tests: [], gateChecks: [{ name: 'R1', ok: true }] }, revised)).toBe('검증됨');
  });

  it('첫 저장 직후에는(비교할 이전 값이 없다) 저장 전에 생긴 체크포인트·테스트만으로도 재확인 필요가 되지 않는다(ADR-097)', () => {
    const firstSave = reviseRequirementIfChanged(withEars, '2026-01-15T00:00:00.000Z');
    const staleCheckpoint = { sha: 'a', shortSha: 'a', message: 'R1', createdAt: '2026-01-01T00:00:00.000Z' };
    expect(computeRequirementStatus({ checkpoints: [staleCheckpoint], tests: [], gateChecks: [] }, firstSave)).toBe('작업 중');
  });

  it('개정이 오른 뒤 그 시각보다 나중인 테스트 탭 실행이 있으면 재확인됐다고 보고 통과 결과대로 검증됨을 매긴다', () => {
    const firstSave = reviseRequirementIfChanged(withEars, '2026-01-15T00:00:00.000Z');
    const revised = reviseRequirementIfChanged({ ...firstSave, title: '다른 제목' }, '2026-02-01T00:00:00.000Z');
    const freshTestRun = { at: '2026-03-01T00:00:00.000Z', sha: 'a', shortSha: 'a', passed: 2, failed: 0 };
    expect(computeRequirementStatus({ checkpoints: [], tests: [], gateChecks: [], testRun: freshTestRun }, revised)).toBe('검증됨');
  });

  it('개정이 오른 뒤보다 먼저 돈(오래된) 테스트 탭 실행은 재확인 필요에 머문다', () => {
    const firstSave = reviseRequirementIfChanged(withEars, '2026-01-15T00:00:00.000Z');
    const revised = reviseRequirementIfChanged({ ...firstSave, title: '다른 제목' }, '2026-02-01T00:00:00.000Z');
    const staleTestRun = { at: '2026-01-10T00:00:00.000Z', sha: 'a', shortSha: 'a', passed: 2, failed: 0 };
    expect(computeRequirementStatus({ checkpoints: [], tests: [], gateChecks: [], testRun: staleTestRun }, revised)).toBe('재확인 필요');
  });
});

describe('requirementConfidence — 재확인 필요', () => {
  it('재확인 필요는 작업 중과 같은 🟡로 표시한다', () => {
    expect(requirementConfidence('재확인 필요')).toBe('🟡');
  });
});

describe('computeRequirementStatus — 문서 확인·사람 확인(ADR-103)', () => {
  const emptyEvidence = { checkpoints: [], tests: [], gateChecks: [] };

  it('docEvidence가 모두 만족되면(satisfied) 검증됨', () => {
    const docEvidence = { matched: ['a', 'b'], missing: [], satisfied: true, sourceSummary: 'README.md(개요)' };
    expect(computeRequirementStatus({ ...emptyEvidence, docEvidence })).toBe('검증됨');
  });

  it('docEvidence가 일부만 매칭되면(만족 못 함) 작업 중 — 부풀리지 않는다', () => {
    const docEvidence = { matched: ['a'], missing: ['b'], satisfied: false };
    expect(computeRequirementStatus({ ...emptyEvidence, docEvidence })).toBe('작업 중');
  });

  it('docEvidence가 하나도 못 찾으면(matched 0) 미착수', () => {
    const docEvidence = { matched: [], missing: ['a', 'b'], satisfied: false };
    expect(computeRequirementStatus({ ...emptyEvidence, docEvidence })).toBe('미착수');
  });

  it('사람이 "직접 확인함"으로 남긴 기록이 있으면 검증됨', () => {
    const verified: Requirement = { ...sample, manualVerification: { by: '범수', at: '2026-10-01', sha: 'c57d72f', note: '화면을 직접 눌러 확인했습니다' } };
    expect(computeRequirementStatus(emptyEvidence, verified)).toBe('검증됨');
  });

  it('실패한 게이트 확인은 사람 확인이 있어도 뒤집지 않는다(실패가 늘 이긴다)', () => {
    const verified: Requirement = { ...sample, manualVerification: { by: '범수', at: '2026-10-01', sha: 'c57d72f', note: '확인함' } };
    const evidenceWithFailingGate = { checkpoints: [], tests: [], gateChecks: [{ name: 'R1', ok: false }] };
    expect(computeRequirementStatus(evidenceWithFailingGate, verified)).toBe('실패');
  });

  it('실패한 테스트 탭 실행도 사람 확인이 있어도 뒤집지 않는다', () => {
    const verified: Requirement = { ...sample, manualVerification: { by: '범수', at: '2026-10-01', sha: 'c57d72f', note: '확인함' } };
    const testRun = { at: '2026-10-01T00:00:00.000Z', sha: 'c57d72f', shortSha: 'c57d72f', passed: 0, failed: 1 };
    expect(computeRequirementStatus({ checkpoints: [], tests: [], gateChecks: [], testRun }, verified)).toBe('실패');
  });

  it('개정이 오른 뒤(revisedAt) 사람 확인이 그 전 날짜면 재확인 필요에 머문다', () => {
    const firstSave = reviseRequirementIfChanged(withEars, '2026-01-15T00:00:00.000Z');
    const revised = reviseRequirementIfChanged({ ...firstSave, title: '다른 제목' }, '2026-02-01T00:00:00.000Z');
    const staleManual = { ...revised, manualVerification: { by: '범수', at: '2026-01-10', sha: 'a', note: '예전에 확인함' } };
    expect(computeRequirementStatus(emptyEvidence, staleManual)).toBe('재확인 필요');
  });

  it('개정이 오른 뒤라도 그 뒤 날짜의 사람 확인이면 재확인됐다고 본다', () => {
    const firstSave = reviseRequirementIfChanged(withEars, '2026-01-15T00:00:00.000Z');
    const revised = reviseRequirementIfChanged({ ...firstSave, title: '다른 제목' }, '2026-02-01T00:00:00.000Z');
    const freshManual = { ...revised, manualVerification: { by: '범수', at: '2026-03-01', sha: 'a', note: '다시 확인함' } };
    expect(computeRequirementStatus(emptyEvidence, freshManual)).toBe('검증됨');
  });
});

describe('requirementVerificationSource — 근거 종류 구분(ADR-103)', () => {
  const emptyEvidence = { checkpoints: [], tests: [], gateChecks: [] };

  it('검증됨이 아니면 none', () => {
    expect(requirementVerificationSource(emptyEvidence)).toBe('none');
  });

  it('게이트 확인이 통과면 test', () => {
    expect(requirementVerificationSource({ ...emptyEvidence, gateChecks: [{ name: 'R1', ok: true }] })).toBe('test');
  });

  it('문서 확인만 만족되면 docs', () => {
    const docEvidence = { matched: ['a'], missing: [], satisfied: true };
    expect(requirementVerificationSource({ ...emptyEvidence, docEvidence })).toBe('docs');
  });

  it('사람 확인만 있으면 manual', () => {
    const verified: Requirement = { ...sample, manualVerification: { by: '범수', at: '2026-10-01', sha: 'a', note: '확인함' } };
    expect(requirementVerificationSource(emptyEvidence, verified)).toBe('manual');
  });

  it('문서 확인과 사람 확인이 둘 다 있으면 문서 확인(자동)을 우선한다', () => {
    const docEvidence = { matched: ['a'], missing: [], satisfied: true };
    const verified: Requirement = { ...sample, manualVerification: { by: '범수', at: '2026-10-01', sha: 'a', note: '확인함' } };
    expect(requirementVerificationSource({ ...emptyEvidence, docEvidence }, verified)).toBe('docs');
  });
});

describe('lintRequirement / requirementIsReady / requirementsReadyBadge', () => {
  it('한국어 약한 표현을 찾는다', () => {
    const warnings = lintRequirement({ ...withEars, title: '빠르게 로그인하는 API' });
    expect(warnings.some((warning) => warning.code === 'weak-word')).toBe(true);
  });

  it('영어 약한 표현도 찾는다', () => {
    const warnings = lintRequirement({ ...withEars, ears: { pattern: 'event', statement: '사용자가 요청하면 시스템은 user-friendly 화면을 보여줘야 한다' } });
    expect(warnings.some((warning) => warning.code === 'weak-word')).toBe(true);
  });

  it('시나리오가 없으면 no-scenario 경고', () => {
    const warnings = lintRequirement({ ...withEars, scenarios: undefined });
    expect(warnings.some((warning) => warning.code === 'no-scenario')).toBe(true);
  });

  it('nonfunctional인데 NFR이 없으면 nfr-missing 경고', () => {
    const warnings = lintRequirement({ ...withEars, kind: 'nonfunctional' });
    expect(warnings.some((warning) => warning.code === 'nfr-missing')).toBe(true);
  });

  it('nonfunctional이고 NFR이 있으면 nfr-missing 경고가 없다', () => {
    const withNfr: Requirement = { ...withEars, kind: 'nonfunctional', nfr: { metric: '응답 시간', threshold: '300ms 이하', condition: 'p95, 동시 요청 50건', method: 'k6 부하 테스트' } };
    expect(lintRequirement(withNfr).some((warning) => warning.code === 'nfr-missing')).toBe(false);
  });

  it('한 EARS 문장에 "해야 한다"가 여럿이면 multiple-must-statements 경고', () => {
    const warnings = lintRequirement({ ...withEars, ears: { pattern: 'event', statement: '로그인하면 토큰을 발급해야 한다 그리고 로그도 기록해야 한다' } });
    expect(warnings.some((warning) => warning.code === 'multiple-must-statements')).toBe(true);
  });

  it('흠이 없으면 Ready', () => {
    expect(requirementIsReady(withEars)).toBe(true);
    expect(requirementsReadyBadge([withEars])).toBe(true);
  });

  it('must 요구사항 하나라도 Ready가 아니면 배지가 꺼진다', () => {
    const notReady: Requirement = { ...withEars, id: 'R2', scenarios: undefined };
    expect(requirementsReadyBadge([withEars, notReady])).toBe(false);
  });

  it('must 요구사항이 하나도 없으면 배지가 꺼진다(should/could만으로는 Ready를 매기지 않는다)', () => {
    expect(requirementsReadyBadge([{ ...withEars, priority: 'should' }])).toBe(false);
  });
});

describe('마크다운 왕복 — 새 필드(rev·EARS·시나리오·NFR·trace·hash·revisedAt)', () => {
  it('EARS·시나리오·NFR·trace가 있는 요구사항을 왕복한다', () => {
    const requirement: Requirement = {
      ...reviseRequirementIfChanged(withEars, '2026-01-01T00:00:00.000Z'),
      nfr: undefined,
      trace: { issue: 12, dependsOn: ['R2', 'R3'], supersedes: 'R9' },
    };
    const markdown = serializeRequirementsMarkdown([requirement], { R1: '검증됨' });
    expect(markdown).toContain('개정: 1');
    expect(markdown).toContain('EARS(event):');
    expect(markdown).toContain('R1.1: (Given)');
    expect(markdown).toContain('추적: 이슈 #12 · 의존 R2, R3 · 대체 R9');
    const { requirements } = parseRequirementsMarkdown(markdown);
    expect(requirements).toEqual([requirement]);
  });

  it('NFR이 있는 요구사항을 왕복한다', () => {
    const requirement: Requirement = {
      ...withEars,
      kind: 'nonfunctional',
      nfr: { metric: '응답 시간', threshold: '300ms 이하', condition: 'p95, 동시 요청 50건', method: 'k6 부하 테스트' },
    };
    const markdown = serializeRequirementsMarkdown([requirement]);
    expect(markdown).toContain('NFR: 지표 응답 시간 · 임계값 300ms 이하');
    const { requirements } = parseRequirementsMarkdown(markdown);
    expect(requirements[0]!.nfr).toEqual(requirement.nfr);
  });

  it('옛 형식(rev·EARS 등이 전혀 없는 문서)도 그대로 읽는다', () => {
    const markdown = serializeRequirementsMarkdown([sample], { R1: '검증됨' });
    expect(markdown).not.toContain('개정:');
    expect(markdown).not.toContain('EARS(');
    const { requirements } = parseRequirementsMarkdown(markdown);
    expect(requirements).toEqual([sample]);
  });

  it('"## 사람이 할 일" 절도 왕복한다', () => {
    const markdown = serializeRequirementsMarkdown([sample], {}, [], ['private 저장소를 만들고 협업자를 추가한다']);
    expect(markdown).toContain('## 사람이 할 일 (에이전트 금지)');
    const { manualSteps } = parseRequirementsMarkdown(markdown);
    expect(manualSteps).toEqual(['private 저장소를 만들고 협업자를 추가한다']);
  });

  it('사람이 몸통에서 title을 고쳐도 hash·rev·revisedAt은 JSON 블록 값을 그대로 지킨다(몸통에 없는 필드라서)', () => {
    const saved = reviseRequirementIfChanged(withEars, '2026-01-01T00:00:00.000Z');
    const markdown = serializeRequirementsMarkdown([saved]);
    const edited = markdown.replace('로그인 API', '로그인 API(이메일)');
    const { requirements } = parseRequirementsMarkdown(edited);
    expect(requirements[0]!.title).toBe('로그인 API(이메일)');
    expect(requirements[0]!.hash).toBe(saved.hash);
    expect(requirements[0]!.rev).toBe(saved.rev);
  });

  it('사람 확인(manualVerification)을 몸통 줄("- 확인: …")로 왕복한다(ADR-103)', () => {
    const requirement: Requirement = { ...sample, manualVerification: { by: '범수', at: '2026-10-01', sha: 'c57d72f', note: '디자인 시안과 화면을 눈으로 맞춰 봤습니다' } };
    const markdown = serializeRequirementsMarkdown([requirement]);
    expect(markdown).toContain('- 확인: 범수 · 2026-10-01 · 체크포인트 c57d72f · 메모 디자인 시안과 화면을 눈으로 맞춰 봤습니다');
    const { requirements } = parseRequirementsMarkdown(markdown);
    expect(requirements).toEqual([requirement]);
  });

  it('사람 확인이 없으면 "- 확인:" 줄 자체를 쓰지 않는다', () => {
    const markdown = serializeRequirementsMarkdown([sample]);
    expect(markdown).not.toContain('- 확인:');
  });

  it('구조가 깨져도 사람 확인은 JSON 블록에서 되돌아온다', () => {
    const requirement: Requirement = { ...sample, manualVerification: { by: '범수', at: '2026-10-01', sha: 'c57d72f', note: '확인함' } };
    const markdown = serializeRequirementsMarkdown([requirement]);
    const broken = `완전히 다시 쓰였습니다.\n\n${markdown.slice(markdown.indexOf('<!--'))}`;
    const { requirements } = parseRequirementsMarkdown(broken);
    expect(requirements).toEqual([requirement]);
  });
});

describe('carryForwardRequirementRevision — 사람 확인(manualVerification)', () => {
  it('다음 값이 manualVerification을 안 보내면 이전 값을 물려받는다(편집 화면이 이 필드를 모를 때 조용히 지워지지 않는다)', () => {
    const saved: Requirement = { ...withEars, manualVerification: { by: '범수', at: '2026-10-01', sha: 'a', note: '확인함' } };
    const next = carryForwardRequirementRevision({ ...withEars, title: '로그인 API(이메일)' }, saved);
    expect(next.manualVerification).toEqual(saved.manualVerification);
  });

  it('다음 값이 이미 manualVerification을 갖고 있으면 그 값을 존중한다', () => {
    const saved: Requirement = { ...withEars, manualVerification: { by: '범수', at: '2026-10-01', sha: 'a', note: '확인함' } };
    const newer = { by: '다른사람', at: '2026-11-01', sha: 'b', note: '다시 확인함' };
    const next = carryForwardRequirementRevision({ ...withEars, manualVerification: newer }, saved);
    expect(next.manualVerification).toEqual(newer);
  });
});

describe('findUnverifiedScenarioIds — 요구사항 카드에서 "왜 시나리오별로는 아직인지" 보여주는 목록(다그푸딩 마찰 140)', () => {
  const twoScenarios: Requirement = {
    ...withEars,
    id: 'R27',
    scenarios: [
      { id: 'R27.1', given: 'g1', when: 'w1', then: 't1' },
      { id: 'R27.2', given: 'g2', when: 'w2', then: 't2' },
    ],
  };

  it('시나리오가 없는 요구사항은 빈 배열이다', () => {
    const requirement: Requirement = { ...withEars, id: 'R1', scenarios: [] };
    expect(findUnverifiedScenarioIds(requirement, [], [], [], [], { checkpoints: [], tests: [], gateChecks: [] })).toEqual([]);
  });

  it('요구사항 id만 단 테스트가 통과해 요구사항 전체는 검증됨이어도, 시나리오 id를 단 테스트가 없으면 두 시나리오 다 미검증으로 남는다', () => {
    // R1이 "요구사항 id만 단 테스트"로 검증됨이 되는 것과 같은 모양(실측 — BE-commerce 세션 R1)
    const testRunRows: MatrixTestRunRow[] = [{ id: 'R27', file: 'a.java', name: 'R27: 바닥 id만', status: 'pass', at: 't', sha: 'a', shortSha: 'a' }];
    const parentEvidence: RequirementEvidence = { checkpoints: [], tests: [], gateChecks: [], testRun: { at: 't', sha: 'a', shortSha: 'a', passed: 1, failed: 0 } };
    const missing = findUnverifiedScenarioIds(twoScenarios, [], [], [], testRunRows, parentEvidence);
    expect(missing).toEqual(['R27.1', 'R27.2']);
  });

  it('시나리오 id를 단 테스트가 통과한 시나리오만 목록에서 빠진다', () => {
    const testRunRows: MatrixTestRunRow[] = [{ id: 'R27.1', file: 'a.java', name: 'R27.1 통과', status: 'pass', at: 't', sha: 'a', shortSha: 'a' }];
    const missing = findUnverifiedScenarioIds(twoScenarios, [], [], [], testRunRows, { checkpoints: [], tests: [], gateChecks: [] });
    expect(missing).toEqual(['R27.2']);
  });

  it('게이트 확인이 그 시나리오 id를 언급하며 통과했으면도 검증됨으로 센다', () => {
    const gateChecks: GateCheckResult[] = [{ name: 'contract_check R27.1', ok: true }];
    const missing = findUnverifiedScenarioIds(twoScenarios, [], [], gateChecks, [], { checkpoints: [], tests: [], gateChecks: [] });
    expect(missing).toEqual(['R27.2']);
  });

  it('두 시나리오 다 통과했으면 빈 배열이다', () => {
    const testRunRows: MatrixTestRunRow[] = [
      { id: 'R27.1', file: 'a.java', name: 'a', status: 'pass', at: 't', sha: 'a', shortSha: 'a' },
      { id: 'R27.2', file: 'a.java', name: 'b', status: 'pass', at: 't', sha: 'a', shortSha: 'a' },
    ];
    expect(findUnverifiedScenarioIds(twoScenarios, [], [], [], testRunRows, { checkpoints: [], tests: [], gateChecks: [] })).toEqual([]);
  });
});

describe('computeRequirementStatus — 시나리오가 미확인이면 자동 근거만으로는 검증됨이 아니다(ADR-155)', () => {
  const testRun = { at: '2026-01-01T09:17:00.000Z', sha: 'a', shortSha: 'a', passed: 1, failed: 0 };
  const base = { checkpoints: [], tests: [], gateChecks: [] };
  const manual: Requirement = { ...withEars, manualVerification: { by: '범수', at: '2026-10-01', sha: 'a', note: '확인함' } };

  it('테스트 탭 실행이 통과해도 missingScenarios가 남아 있으면 작업 중', () => {
    expect(computeRequirementStatus({ ...base, testRun, missingScenarios: ['R1.1'] })).toBe('작업 중');
  });

  it('missingScenarios가 없으면(시나리오가 없거나 전부 확인) 기존처럼 검증됨', () => {
    expect(computeRequirementStatus({ ...base, testRun })).toBe('검증됨');
  });

  it('게이트 확인이 전부 통과여도 missingScenarios가 남아 있으면 작업 중', () => {
    expect(computeRequirementStatus({ ...base, gateChecks: [{ name: 'R1', ok: true }], missingScenarios: ['R1.1'] })).toBe('작업 중');
  });

  it('missingScenarios가 있어도 실패한 테스트·게이트가 있으면 실패가 우선', () => {
    expect(computeRequirementStatus({ ...base, testRun: { ...testRun, failed: 1 }, missingScenarios: ['R1.1'] })).toBe('실패');
    expect(computeRequirementStatus({ ...base, gateChecks: [{ name: 'R1', ok: false }], missingScenarios: ['R1.1'] })).toBe('실패');
  });

  it('게이트가 통과이고 테스트 탭 실행에 실패가 있으면 missingScenarios가 있을 때 실패로 내린다', () => {
    expect(computeRequirementStatus({ ...base, gateChecks: [{ name: 'R1', ok: true }], testRun: { ...testRun, failed: 1 }, missingScenarios: ['R1.1'] })).toBe('실패');
  });

  it('문서 확인·사람 확인은 missingScenarios가 있어도 검증됨을 만든다', () => {
    const docEvidence = { matched: ['a'], missing: [], satisfied: true };
    expect(computeRequirementStatus({ ...base, docEvidence, missingScenarios: ['R1.1'] })).toBe('검증됨');
    expect(computeRequirementStatus({ ...base, testRun, missingScenarios: ['R1.1'] }, manual)).toBe('검증됨');
  });

  it('출처: 자동 근거가 시나리오를 다 덮지 못했으면 사람 확인·문서 확인으로 표시한다', () => {
    const docEvidence = { matched: ['a'], missing: [], satisfied: true };
    expect(requirementVerificationSource({ ...base, testRun, missingScenarios: ['R1.1'] }, manual)).toBe('manual');
    expect(requirementVerificationSource({ ...base, testRun, docEvidence, missingScenarios: ['R1.1'] }, manual)).toBe('docs');
    expect(requirementVerificationSource({ ...base, testRun }, manual)).toBe('test');
    expect(requirementVerificationSource({ ...base, testRun, missingScenarios: ['R1.1'] })).toBe('none');
  });
});

describe('findUnverifiedScenarioIds — 사람·문서 확인은 자동 근거 누락을 가리지 않는다(ADR-155)', () => {
  const requirement: Requirement = {
    ...withEars,
    id: 'R9',
    scenarios: [
      { id: 'R9.1', given: 'g', when: 'w', then: 't' },
      { id: 'R9.2', given: 'g', when: 'w', then: 't' },
    ],
    manualVerification: { by: '범수', at: '2026-10-01', sha: 'a', note: '확인함' },
  };
  const testRunRows: MatrixTestRunRow[] = [{ id: 'R9.1', file: 'a.java', name: 'R9.1', status: 'pass', at: 't', sha: 'a', shortSha: 'a' }];

  it('사람 확인이 있어도 테스트가 덮지 못한 시나리오는 목록에 남는다', () => {
    expect(findUnverifiedScenarioIds(requirement, [], [], [], testRunRows, { checkpoints: [], tests: [], gateChecks: [] })).toEqual(['R9.2']);
  });

  it('문서 확인이 만족돼도 테스트가 덮지 못한 시나리오는 목록에 남는다', () => {
    const { manualVerification: _manual, ...withoutManual } = requirement;
    const docEvidence = { matched: ['a'], missing: [], satisfied: true };
    expect(findUnverifiedScenarioIds(withoutManual, [], [], [], testRunRows, { checkpoints: [], tests: [], gateChecks: [], docEvidence })).toEqual(['R9.2']);
  });
});

describe('findUnexecutedTests — 발견은 됐지만 게이트 실행 결과가 없는 테스트(다그푸딩 마찰 152)', () => {
  it('같은 서비스가 HEAD에서 돈 실행인데 이 요구사항 id가 붙은 행이 status: not-run이면 담는다', () => {
    const testRunRows: MatrixTestRunRow[] = [
      { id: 'R12', file: 'LiveOrderConcurrencyTest.java', name: 'R12: 동시 주문', status: 'not-run', at: 't', sha: 'a', shortSha: 'a', reason: '@Tag("integration")·@Testcontainers' },
    ];
    expect(findUnexecutedTests('R12', testRunRows)).toEqual([{ file: 'LiveOrderConcurrencyTest.java', name: 'R12: 동시 주문', reason: '@Tag("integration")·@Testcontainers' }]);
  });

  it('reason이 없으면(정적 추정이 못 찾았으면) reason 필드 자체가 없다', () => {
    const testRunRows: MatrixTestRunRow[] = [{ id: 'R12', file: 'a.java', name: 'R12 이름만', status: 'not-run', at: 't', sha: 'a', shortSha: 'a' }];
    expect(findUnexecutedTests('R12', testRunRows)).toEqual([{ file: 'a.java', name: 'R12 이름만' }]);
  });

  it('통과·실패한 행은 담지 않는다(실행 기록이 있으므로 "실행 기록 없음"이 아니다)', () => {
    const testRunRows: MatrixTestRunRow[] = [
      { id: 'R12', file: 'a.java', name: 'pass', status: 'pass', at: 't', sha: 'a', shortSha: 'a' },
      { id: 'R12', file: 'a.java', name: 'fail', status: 'fail', at: 't', sha: 'a', shortSha: 'a' },
    ];
    expect(findUnexecutedTests('R12', testRunRows)).toEqual([]);
  });

  it('다른 요구사항 id가 붙은 행은 무시한다', () => {
    const testRunRows: MatrixTestRunRow[] = [{ id: 'R13', file: 'a.java', name: 'x', status: 'not-run', at: 't', sha: 'a', shortSha: 'a' }];
    expect(findUnexecutedTests('R12', testRunRows)).toEqual([]);
  });

  it('같은 file·name이 중복돼도(한 테스트가 여러 id를 언급) 한 번만 담는다', () => {
    const testRunRows: MatrixTestRunRow[] = [
      { id: 'R12', file: 'a.java', name: 'x', status: 'not-run', at: 't', sha: 'a', shortSha: 'a' },
      { id: 'R12', file: 'a.java', name: 'x', status: 'not-run', at: 't', sha: 'a', shortSha: 'a' },
    ];
    expect(findUnexecutedTests('R12', testRunRows)).toHaveLength(1);
  });
});

describe('isManualStepText / partitionManualSteps — 사람이 할 일 가드(ADR-090)', () => {
  it('partitionManualSteps는 사람이 할 일로 보이는 요구사항을 걷어내 manualSteps로 옮긴다', () => {
    const manualStepRequirement: Requirement = {
      id: 'R1',
      title: 'private 저장소 생성, APRCORPORATION을 collaborator로 추가, PR 병합, 메일로 제출',
      kind: 'docs',
      priority: 'must',
      acceptance: ['위 절차대로 제출한다'],
    };
    const normal: Requirement = { ...withEars, id: 'R2' };
    const { requirements, manualSteps } = partitionManualSteps([manualStepRequirement, normal]);
    expect(requirements).toEqual([normal]);
    expect(manualSteps).toHaveLength(1);
    expect(manualSteps[0]).toContain('collaborator');
  });

  it('모델이 이미 manualSteps에 낸 항목은 그대로 유지하면서(중복 없이) 이어 붙인다', () => {
    const { manualSteps } = partitionManualSteps([{ ...withEars, id: 'R2' }], ['기존 사람이 할 일']);
    expect(manualSteps).toEqual(['기존 사람이 할 일']);
  });
});

describe('alignScenarioIds — 요구사항 id가 바뀌면 시나리오 id도 따라간다', () => {
  const scenario = (id: string) => ({ id, given: 'g', when: 'w', then: 't' });

  it('앞부분만 요구사항 id로 바꾸고 뒤 번호는 유지한다', () => {
    const aligned = alignScenarioIds({ id: 'R7', scenarios: [scenario('R6.1'), scenario('R6.2')] });
    expect(aligned.scenarios!.map((item) => item.id)).toEqual(['R7.1', 'R7.2']);
  });

  it('이미 맞으면 그대로 돌려준다(같은 객체)', () => {
    const requirement = { id: 'R7', scenarios: [scenario('R7.1')] };
    expect(alignScenarioIds(requirement)).toBe(requirement);
  });

  it('바꾸다 번호가 겹치면 다음 빈 번호를 쓴다', () => {
    const aligned = alignScenarioIds({ id: 'R7', scenarios: [scenario('R7.1'), scenario('R6.1')] });
    expect(aligned.scenarios!.map((item) => item.id)).toEqual(['R7.1', 'R7.2']);
  });
});

describe('묶음(describe) 제목에 단 id는 정적 스캔에서도 그 안의 테스트의 id다', () => {
  const files = [
    {
      path: 'web/src/liveOrder.test.ts',
      content: [
        "import { describe, it } from 'vitest';",
        "describe('R11.2: 결제 승인 실패는 재시도할 수 있다', () => {",
        "  it('paymentFailed에 서버 message를 담는다', () => {});",
        '});',
        "describe('R12 방송 중 주문', () => {",
        "  it('주문이 만들어진다', () => {});",
        '});',
        "it('아무 id도 없는 테스트', () => {});",
      ].join('\n'),
    },
  ];

  it('scanTestFilesForRequirementId: 묶음의 시나리오 id는 부모 요구사항의, 요구사항 id는 그대로 요구사항의 근거다', () => {
    expect(scanTestFilesForRequirementId(files, 'R11').map((match) => match.name)).toEqual(['paymentFailed에 서버 message를 담는다']);
    expect(scanTestFilesForRequirementId(files, 'R12').map((match) => match.name)).toEqual(['주문이 만들어진다']);
  });
});
