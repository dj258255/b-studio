/**
 * 게이트가 남긴 시험 보고 수거(`jangseung_io::test_report_plan`, H6d-4, ADR-326) 벡터 생성기. 기대값은 진짜 TS가 낸다. 손으로 쓰지 않는다.
 *
 * - `passed`: `servicesWithPassedGateTests`(gate-test-evidence.ts)가 여러 선언·체크 조합에서 고른 서비스 목록(순서 포함)
 * - `scenarios`: 진짜 `collectGateTestReports`(sessions.ts)를 가짜 세션으로 돌린다. 샌드박스 `exec`은 시나리오가 정한 글을 돌려주고, 서비스 폴더 읽기는 임시 폴더의 진짜 파일을 읽는다.
 *   기대값은 호출한 명령(서비스·명령 배열), 메모리의 결과, 사이드카 파일 글, 낸 이벤트, 스냅샷의 `testsRevision`이다.
 *
 * 기계에 달린 값은 없다: 시각은 `Date`를 고정 값으로 바꿔 돌린다(`2026-01-01T00:00:00.000Z`). 임시 폴더 경로는 결과에 없다.
 * 옛 TS와 일부러 다르게 하는 갈래(보고서 수거 명령이 던짐, sha 없음, 잘린 출력)는 여기 넣지 않는다. Rust 시험이 따로 고정한다.
 *
 * 실행(저장소 루트): pnpm exec tsx --tsconfig apps/studio/tsconfig.json crates/jangseung-io/tests/vectors/gen-test-reports-vectors.ts
 * 진짜 docker·모델·GitHub를 쓰지 않는다. 임시 파일은 고유한 임시 폴더에만 두고 끝에 지운다.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { servicesWithPassedGateTests } from '../../../../apps/studio/lib/server/gate-test-evidence';
import { collectGateTestReports } from '../../../../apps/studio/lib/server/sessions';

const OUT = process.env.VECTOR_OUT ?? path.join(import.meta.dirname, 'test-reports-vectors.json');
const NOW = '2026-01-01T00:00:00.000Z';

// 시각을 고정한다(`new Date()`와 `Date.now()`만 바꾼다)
const RealDate = Date;
class FixedDate extends RealDate {
  constructor(...args: ConstructorParameters<typeof RealDate>) {
    if (args.length === 0) super(NOW);
    else super(...args);
  }
  static override now(): number {
    return new RealDate(NOW).getTime();
  }
}
globalThis.Date = FixedDate as unknown as DateConstructor;

// ── passed ───────────────────────────────────────────────────────────
interface Test {
  name: string;
  service: string;
}
interface Check {
  stage: string;
  name: string;
  ok: boolean;
}
const t = (name: string, service: string): Test => ({ name, service });
const c = (name: string, ok: boolean, stage = 'test'): Check => ({ stage, name, ok });

const passedCases: Array<{ label: string; tests: Test[]; checks: Check[] }> = [
  { label: 'empty', tests: [], checks: [] },
  { label: 'no-checks', tests: [t('api-test', 'api')], checks: [] },
  { label: 'wrong-stage', tests: [t('api-test', 'api')], checks: [c('api-test', true, 'browser_check')] },
  { label: 'one-pass', tests: [t('api-test', 'api')], checks: [c('api-test', true)] },
  { label: 'partial', tests: [t('a1', 'api'), t('a2', 'api')], checks: [c('a1', true), c('a2', false)] },
  { label: 'missing-one', tests: [t('a1', 'api'), t('a2', 'api')], checks: [c('a1', true)] },
  { label: 'both-pass', tests: [t('a1', 'api'), t('a2', 'api')], checks: [c('a1', true), c('a2', true)] },
  { label: 'two-services', tests: [t('a1', 'api'), t('w1', 'web')], checks: [c('w1', true), c('a1', true)] },
  { label: 'duplicate-check-one-fails', tests: [t('a1', 'api')], checks: [c('a1', true), c('a1', false)] },
  { label: 'undeclared-check', tests: [t('a1', 'api')], checks: [c('other', true)] },
  { label: 'same-name-two-services', tests: [t('unit', 'api'), t('unit', 'web')], checks: [c('unit', true)] },
  { label: 'order-by-first-declaration', tests: [t('z', 'zeta'), t('a', 'alpha'), t('z2', 'zeta')], checks: [c('a', true), c('z', true), c('z2', true)] },
];
const passed = passedCases.map((entry) => ({ ...entry, expected: [...servicesWithPassedGateTests(entry.tests, entry.checks)] }));

// ── scenarios ────────────────────────────────────────────────────────
interface ServiceDef {
  name: string;
  path: string;
  template: string;
  includes?: string[];
  state?: string;
  /** package.json 글(없으면 파일 없음) */
  packageJson?: string;
  pom?: boolean;
  wrapper?: string;
}
interface Scenario {
  label: string;
  verifiedSha: string;
  status?: string;
  tests: Test[];
  checks: Check[];
  services: ServiceDef[];
  /** 서비스 이름 → 보고서 수거 명령의 stdout */
  exec: Record<string, string>;
  /** 처음에 있는 사이드카 글(없으면 파일 없음) */
  previous?: object;
  /** 처음 사이드카 파일이 이 글 그대로(깨진 파일 시험) */
  previousRaw?: string;
}

const SHA = 'a'.repeat(40);
const JUNIT = (cases: string) => `<?xml version="1.0"?><testsuite name="s" tests="2">${cases}</testsuite>`;
const JUNIT_CASES = JUNIT('<testcase classname="com.A" name="ok" time="0.5"/><testcase classname="com.A" name="bad" time="0.1"><failure message="boom">trace line</failure></testcase>');
const BOUNDARY = '@@@b-studio-test-report@@@';
const JEST_JSON = JSON.stringify({ testResults: [{ name: '/workspace/web/a.test.ts', assertionResults: [{ title: 'works', ancestorTitles: ['suite'], status: 'passed', duration: 12 }] }] });
const STORED_OK = { at: '2025-12-31T00:00:00.000Z', source: 'gate', runner: 'vitest', run: { cases: [{ name: 'old', classOrFile: 'a.test.ts', result: { status: 'pass' } }] }, sha: 'b'.repeat(40) };
const STORED_ERR = { at: '2025-12-31T00:00:00.000Z', source: 'gate', runner: 'vitest', run: { cases: [] }, sha: 'b'.repeat(40), error: '이전 안내' };

const spring: ServiceDef = { name: 'api', path: 'api', template: 'spring-boot', wrapper: '#!/bin/sh\n' };
const web: ServiceDef = { name: 'web', path: 'web', template: 'nextjs', packageJson: JSON.stringify({ devDependencies: { vitest: '^2' } }) };

const scenarios: Scenario[] = [
  { label: 'gradle-junit-two-files', verifiedSha: SHA, tests: [t('api-test', 'api')], checks: [c('api-test', true)], services: [spring], exec: { api: `${BOUNDARY}build/test-results/test/A.xml\n${JUNIT_CASES}\n${BOUNDARY}build/test-results/test/B.xml\n${JUNIT('<testcase classname="com.B" name="two"/>')}\n` } },
  { label: 'gradle-without-wrapper', verifiedSha: SHA, tests: [t('api-test', 'api')], checks: [c('api-test', true)], services: [{ ...spring, wrapper: undefined }], exec: { api: JUNIT_CASES } },
  { label: 'maven-with-includes', verifiedSha: SHA, tests: [t('api-test', 'api')], checks: [c('api-test', true)], services: [{ ...spring, includes: ['shared', 'lib/core', 'bad;name'], pom: true, wrapper: undefined }], exec: { api: JUNIT_CASES } },
  { label: 'vitest-json', verifiedSha: SHA, tests: [t('web-unit', 'web')], checks: [c('web-unit', true)], services: [web], exec: { web: JEST_JSON } },
  { label: 'jest-by-script', verifiedSha: SHA, tests: [t('web-unit', 'web')], checks: [c('web-unit', true)], services: [{ ...web, packageJson: JSON.stringify({ scripts: { test: 'jest --ci' } }) }], exec: { web: JEST_JSON } },
  { label: 'pytest', verifiedSha: SHA, tests: [t('py', 'svc')], checks: [c('py', true)], services: [{ name: 'svc', path: 'svc', template: 'fastapi' }], exec: { svc: JUNIT_CASES } },
  { label: 'partial-pass-not-collected', verifiedSha: SHA, tests: [t('a1', 'api'), t('a2', 'api')], checks: [c('a1', true), c('a2', false)], services: [spring], exec: { api: JUNIT_CASES } },
  { label: 'undeclared-service-not-collected', verifiedSha: SHA, tests: [t('api-test', 'api')], checks: [c('api-test', true)], services: [spring, web], exec: { api: JUNIT_CASES, web: JEST_JSON } },
  { label: 'service-not-ready', verifiedSha: SHA, tests: [t('api-test', 'api')], checks: [c('api-test', true)], services: [{ ...spring, state: 'starting' }], exec: { api: JUNIT_CASES } },
  { label: 'runner-unknown', verifiedSha: SHA, tests: [t('x', 'x')], checks: [c('x', true)], services: [{ name: 'x', path: 'x', template: 'static-site' }], exec: { x: JUNIT_CASES } },
  { label: 'status-not-ready', verifiedSha: SHA, status: 'stopped', tests: [t('api-test', 'api')], checks: [c('api-test', true)], services: [spring], exec: { api: JUNIT_CASES } },
  { label: 'no-report-writes-not-found', verifiedSha: SHA, tests: [t('web-unit', 'web')], checks: [c('web-unit', true)], services: [web], exec: { web: '' } },
  { label: 'malformed-json-writes-not-found', verifiedSha: SHA, tests: [t('web-unit', 'web')], checks: [c('web-unit', true)], services: [web], exec: { web: '{not json' } },
  { label: 'zero-cases-writes-not-found', verifiedSha: SHA, tests: [t('api-test', 'api')], checks: [c('api-test', true)], services: [spring], exec: { api: JUNIT('') } },
  { label: 'not-found-keeps-previous-success', verifiedSha: SHA, tests: [t('web-unit', 'web')], checks: [c('web-unit', true)], services: [web], exec: { web: '' }, previous: { version: 1, savedAt: '2025-12-31T00:00:00.000Z', results: { web: STORED_OK } } },
  { label: 'not-found-replaces-previous-error', verifiedSha: SHA, tests: [t('web-unit', 'web')], checks: [c('web-unit', true)], services: [web], exec: { web: '' }, previous: { version: 1, savedAt: '2025-12-31T00:00:00.000Z', results: { web: STORED_ERR } } },
  { label: 'success-replaces-previous', verifiedSha: SHA, tests: [t('web-unit', 'web')], checks: [c('web-unit', true)], services: [web], exec: { web: JEST_JSON }, previous: { version: 1, savedAt: '2025-12-31T00:00:00.000Z', results: { web: STORED_OK, other: STORED_OK } } },
  { label: 'uncollected-service-untouched', verifiedSha: SHA, tests: [t('api-test', 'api')], checks: [c('api-test', true)], services: [spring, web], exec: { api: JUNIT_CASES }, previous: { version: 1, savedAt: '2025-12-31T00:00:00.000Z', results: { web: STORED_OK } } },
  { label: 'two-services-both-collected', verifiedSha: SHA, tests: [t('api-test', 'api'), t('web-unit', 'web')], checks: [c('web-unit', true), c('api-test', true)], services: [spring, web], exec: { api: JUNIT_CASES, web: JEST_JSON } },
  { label: 'numeric-service-names-order', verifiedSha: SHA, tests: [t('t10', '10'), t('t9', '9'), t('ta', 'a')], checks: [c('t10', true), c('t9', true), c('ta', true)], services: [{ ...web, name: 'a', path: 'a' }, { ...web, name: '10', path: 'n10' }, { ...web, name: '9', path: 'n9' }], exec: { a: JEST_JSON, '10': JEST_JSON, '9': JEST_JSON } },
  { label: 'previous-file-broken-is-ignored', verifiedSha: SHA, tests: [t('web-unit', 'web')], checks: [c('web-unit', true)], services: [web], exec: { web: JEST_JSON }, previousRaw: '{broken' },
  { label: 'korean-and-escapes', verifiedSha: SHA, tests: [t('web-unit', 'web')], checks: [c('web-unit', true)], services: [web], exec: { web: JSON.stringify({ testResults: [{ name: 'a.test.ts', assertionResults: [{ title: '한글 "따옴표" \\ 줄\n바꿈 😀', ancestorTitles: ['묶음'], status: 'failed', duration: 3, failureMessages: ['<oops>\n  at x'] }] }] }) } },
];

interface Outcome {
  label: string;
  calls: Array<{ service: string; command: string[] }>;
  memory: Record<string, unknown> | null;
  sidecar: string | null;
  events: unknown[];
  testsRevision: number | null;
  testsRunning: unknown;
}

async function runScenario(scenario: Scenario): Promise<Outcome> {
  const root = mkdtempSync(path.join(tmpdir(), 'b-studio-gen-reports-'));
  try {
    const stateDir = path.join(root, 'state');
    mkdirSync(path.join(stateDir, '.git', 'b-studio'), { recursive: true });
    const sidecarFile = path.join(stateDir, '.git', 'b-studio', 'test-results.json');
    if (scenario.previous) writeFileSync(sidecarFile, JSON.stringify(scenario.previous, null, 2));
    if (scenario.previousRaw !== undefined) writeFileSync(sidecarFile, scenario.previousRaw);
    for (const service of scenario.services) {
      const dir = path.join(root, service.path);
      mkdirSync(dir, { recursive: true });
      if (service.packageJson !== undefined) writeFileSync(path.join(dir, 'package.json'), service.packageJson);
      if (service.pom) writeFileSync(path.join(dir, 'pom.xml'), '<project/>');
      if (service.wrapper !== undefined) writeFileSync(path.join(dir, service.template.includes('spring') && !service.pom ? 'gradlew' : 'mvnw'), service.wrapper);
    }
    const calls: Outcome['calls'] = [];
    const events: unknown[] = [];
    const session = {
      snapshot: {
        id: 'gen00001',
        status: scenario.status ?? 'ready',
        workDir: stateDir,
        stateDir,
        services: scenario.services.map((service) => ({ name: service.name, state: service.state ?? 'ready' })),
      },
      project: {
        root,
        managed: scenario.services.map((service) => [service.name, { template: service.template, path: service.path, includes: service.includes }] as const),
      },
      sandbox: {
        exec: async (service: string, command: string[]) => {
          calls.push({ service, command });
          return { exitCode: 0, stdout: scenario.exec[service] ?? '', stderr: '' };
        },
        redact: (text: string) => text,
      },
      record: { push: () => false },
      listeners: [(event: unknown) => events.push(event)],
    };
    // eslint 없이 시험용 세션을 넘긴다(필요한 자리만 채웠다)
    await collectGateTestReports(session as never, scenario.verifiedSha, scenario.checks.map((check) => ({ ...check })) as never, scenario.tests);
    const memory = (session as unknown as { testResults?: Map<string, unknown> }).testResults;
    let sidecar: string | null = null;
    try {
      sidecar = readFileSync(sidecarFile, 'utf8');
    } catch {
      sidecar = null;
    }
    return {
      label: scenario.label,
      calls,
      memory: memory ? Object.fromEntries(memory) : null,
      sidecar,
      events,
      testsRevision: (session.snapshot as { testsRevision?: number }).testsRevision ?? null,
      testsRunning: (session.snapshot as { testsRunning?: unknown }).testsRunning ?? null,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const outcomes: Outcome[] = [];
for (const scenario of scenarios) outcomes.push(await runScenario(scenario));

writeFileSync(OUT, `${JSON.stringify({ now: NOW, passed, scenarios: scenarios.map((scenario, i) => ({ ...scenario, expected: outcomes[i] })) }, null, 2)}\n`);
console.log(`wrote ${OUT}: passed=${passed.length} scenarios=${scenarios.length}`);
