/**
 * 게이트 상태와 만들기(H4d, #1618, ADR-286) 벡터 생성기. 기대값은 진짜 TS `VerificationGate.create`(packages/agent/src/gate.ts)가 낸다. 손으로 쓰지 않는다.
 *
 * 사례마다 임시 폴더를 만들고 파일을 쓴 뒤, 가짜 샌드박스(`endpoint`만 부른 순서를 적는다)와 가짜 계약 가져오기로 `create`를 부른다.
 * 기록하는 것: 만들기가 성공했는지, 샌드박스·가져오기를 부른 순서(`calls`), 만든 직후의 공개 필드(`fields`), 만든 뒤 작업 공간에 한 단계들의 결과(`results`).
 * 단계는 보호 경로 고정이 실제로 걸렸는지(`pin`·`restored`)와 요구사항 문서를 만들 때 고정했는지(`snapshotReq`)를 본다.
 *
 * **Node와 다르게 두는 자리(결정 F1)**: 계약(`contract`)을 선언한 서비스와 평가 자산 선언은 `--engine rust`가 세션을 만들 때 거절한다. 그래서 Rust의 `create`는
 * TS가 성공하는 이 사례들에서 `Err`로 닫는다. `closedBy`가 그 사례를 가른다 — TS가 `endpoint`를 불렀으면 "contract"(계약 기준을 잡았다는 증거라 Rust의 판정 조건이
 * 이것과 같은지 사례마다 견준다), 평가 자산 선언이 있으면 "assets", TS가 던졌으면 "ts-error", 아니면 null(Rust도 성공해야 하고 모든 값이 같아야 한다).
 *
 * 기계에 달린 값을 벡터에 넣지 않는다: 임시 경로·시각·inode가 없고, 대소문자만 다른 이름과 NFC/NFD가 섞인 이름은 쓰지 않는다.
 *
 * 실행(저장소 루트): pnpm exec tsx --tsconfig apps/studio/tsconfig.json crates/jangseung-io/tests/vectors/gen-gate-state-vectors.ts
 * 임시 폴더만 쓴다. docker·git·모델·네트워크를 쓰지 않는다.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { LoadedProject } from '@jangseung/spec';
import { VerificationGate } from '../../../../packages/agent/src/gate';
import { REQUIREMENTS_FILE } from '../../../../packages/agent/src/requirements';
import { Workspace } from '../../../../packages/agent/src/workspace';

const OUT = process.env.VECTOR_OUT ?? path.join(import.meta.dirname, 'gate-state-vectors.json');

type Step =
  | { op: 'write'; path: string; content: string }
  | { op: 'rm'; path: string }
  | { op: 'snapshotReq' }
  | { op: 'pin'; file: string }
  | { op: 'restored'; files: string[] }
  | { op: 'track'; files: string[] }
  | { op: 'observe' };

interface Project {
  /** `spec.workflow` (없으면 workflow 선언 없음) */
  workflow?: Record<string, unknown>;
  /** 이름 → 서비스 선언 가운데 `contract`만 */
  managed: Array<[string, { contract?: unknown }]>;
  offServices?: string[];
  /** TS가 `project.managed.map`에서 던지게 하는 잘못된 모양(Rust도 닫아야 한다) */
  malformedManaged?: boolean;
}

interface Fixture {
  name: string;
  /** 만들기 전에 쓸 파일(프로젝트 기준 상대 경로 → 내용) */
  files: Record<string, string>;
  project: Project;
  maxVerifyAttempts?: number;
  allowCheckChanges?: boolean;
  /** 계약 가져오기가 던지게 한다 */
  fetcherThrows?: boolean;
  /** 샌드박스 `endpoint`가 던지게 한다 */
  endpointThrows?: boolean;
  steps: Step[];
}

const w = (p: string, content = ''): Step => ({ op: 'write', path: p, content });
const pin = (file: string): Step => ({ op: 'pin', file });
const restored = (...files: string[]): Step => ({ op: 'restored', files });
const track = (...files: string[]): Step => ({ op: 'track', files });
const observe = (): Step => ({ op: 'observe' });
const snapshotReq = (): Step => ({ op: 'snapshotReq' });
const api = (contract: unknown = { extract: '/v3/api-docs' }): [string, { contract?: unknown }] => ['api', { contract }];
const plain = (name: string): [string, { contract?: unknown }] => [name, {}];

const fixtures: Fixture[] = [];

// ── 선언 없음 ───────────────────────────────────────────────────────────
fixtures.push({ name: 'no-workflow-nothing-pinned', files: { 'a.txt': 'A' }, project: { managed: [plain('web')] }, steps: [pin('a.txt'), w('a.txt', 'B'), w('a.txt', 'A'), restored('a.txt'), observe()] });
fixtures.push({ name: 'empty-managed', files: {}, project: { managed: [] }, steps: [observe()] });
fixtures.push({ name: 'empty-protected-list', files: { 'docs/a.md': 'A' }, project: { workflow: { protectedPaths: [] }, managed: [plain('web')] }, steps: [pin('docs/a.md'), restored('docs/a.md')] });

// ── 보호 경로 감시가 create 뒤에 걸린다 ─────────────────────────────────
fixtures.push({
  name: 'protected-pinned-normal-not',
  files: { 'docs/a.md': 'A', 'docs.bak/b.md': 'B', '.github/workflows/ci.yml': 'ci', 'app.config.ts': 'cfg', 'app.config.ts.bak': 'cfg', 'src/main.ts': 'm' },
  project: { workflow: { protectedPaths: ['./docs/', '.github/workflows', 'app.config.ts'] }, managed: [plain('web')] },
  steps: [
    pin('docs/a.md'),
    pin('docs.bak/b.md'),
    pin('.github/workflows/ci.yml'),
    pin('app.config.ts'),
    pin('app.config.ts.bak'),
    pin('src/main.ts'),
    // 모두 같은 내용으로 "썼다 되돌림": 고정한 것만 되돌려졌다고 나온다
    w('docs/a.md', 'X'),
    w('docs.bak/b.md', 'X'),
    w('.github/workflows/ci.yml', 'X'),
    w('app.config.ts', 'X'),
    w('src/main.ts', 'X'),
    restored('docs/a.md', 'docs.bak/b.md', '.github/workflows/ci.yml', 'app.config.ts', 'app.config.ts.bak', 'src/main.ts'),
    w('docs/a.md', 'A'),
    w('.github/workflows/ci.yml', 'ci'),
    w('app.config.ts', 'cfg'),
    w('src/main.ts', 'm'),
    restored('docs/a.md', 'docs.bak/b.md', '.github/workflows/ci.yml', 'app.config.ts', 'app.config.ts.bak', 'src/main.ts'),
    observe(),
  ],
});
fixtures.push({
  name: 'protected-pin-once-first-content-wins',
  files: { 'docs/a.md': 'A' },
  project: { workflow: { protectedPaths: ['docs'] }, managed: [plain('web')] },
  steps: [pin('docs/a.md'), w('docs/a.md', 'B'), pin('docs/a.md'), w('docs/a.md', 'A'), restored('docs/a.md'), w('docs/a.md', 'B'), restored('docs/a.md')],
});
fixtures.push({
  name: 'protected-missing-file-and-shapes',
  files: { 'docs/a.md': 'A' },
  project: { workflow: { protectedPaths: ['docs'] }, managed: [plain('web')] },
  steps: [pin('docs/none.md'), pin('../x'), pin('/abs/x'), pin('docs/../.env'), pin('docs//a.md'), pin('./docs/a.md'), w('docs/a.md', 'B'), w('docs/a.md', 'A'), restored('docs/a.md', 'docs/none.md'), observe()],
});
fixtures.push({
  name: 'protected-already-changed-not-pinned',
  files: { 'docs/a.md': 'A' },
  project: { workflow: { protectedPaths: ['docs'] }, managed: [plain('web')] },
  steps: [track('docs/a.md'), pin('docs/a.md'), restored('docs/a.md'), observe()],
});
fixtures.push({
  name: 'protected-hangul-and-spaces',
  files: { 'docs/한글 이름.md': 'A' },
  project: { workflow: { protectedPaths: ['docs'] }, managed: [plain('web')] },
  steps: [pin('docs/한글 이름.md'), w('docs/한글 이름.md', 'B'), w('docs/한글 이름.md', 'A'), restored('docs/한글 이름.md')],
});

// ── 요구사항 문서는 만들 때 고정한다 ────────────────────────────────────
fixtures.push({
  name: 'requirements-snapshot-at-create',
  files: { [REQUIREMENTS_FILE]: 'v1\n' },
  project: { managed: [plain('web')] },
  steps: [w(REQUIREMENTS_FILE, 'v2\n'), snapshotReq(), rmStep(REQUIREMENTS_FILE), snapshotReq()],
});
fixtures.push({ name: 'requirements-missing-at-create', files: {}, project: { managed: [plain('web')] }, steps: [w(REQUIREMENTS_FILE, 'late\n'), snapshotReq()] });
fixtures.push({ name: 'requirements-binary-ish', files: { [REQUIREMENTS_FILE]: 'a\u0000b' }, project: { managed: [plain('web')] }, steps: [snapshotReq()] });

function rmStep(file: string): Step {
  return { op: 'rm', path: file };
}

// ── 옵션: 이 값들은 만들기에서 아무것도 바꾸지 않는다 ───────────────────
for (const max of [0, 1, 3, 10]) fixtures.push({ name: `max-attempts-${max}`, files: {}, project: { managed: [plain('web')] }, maxVerifyAttempts: max, steps: [] });
fixtures.push({ name: 'allow-check-changes-does-not-touch-create', files: { 'docs/a.md': 'A' }, project: { workflow: { protectedPaths: ['docs'] }, managed: [plain('web')] }, allowCheckChanges: true, steps: [pin('docs/a.md'), restored('docs/a.md')] });

// ── 계약 선언(결정 F1: Rust는 닫는다) ───────────────────────────────────
fixtures.push({ name: 'contract-declared', files: {}, project: { managed: [api()] }, steps: [] });
fixtures.push({ name: 'contract-declared-among-plain', files: {}, project: { managed: [plain('web'), api(), plain('worker')] }, steps: [] });
fixtures.push({ name: 'contract-two-services', files: {}, project: { managed: [api(), ['billing', { contract: { extract: '/docs' } }]] }, steps: [] });
fixtures.push({ name: 'contract-declared-service-off', files: {}, project: { managed: [api()], offServices: ['api'] }, steps: [] });
fixtures.push({ name: 'contract-other-service-off', files: {}, project: { managed: [api()], offServices: ['web'] }, steps: [] });
fixtures.push({ name: 'contract-one-of-two-off', files: {}, project: { managed: [api(), ['billing', { contract: { extract: '/docs' } }]], offServices: ['api'] }, steps: [] });
fixtures.push({ name: 'contract-fetcher-throws', files: {}, project: { managed: [api()] }, fetcherThrows: true, steps: [] });
fixtures.push({ name: 'contract-endpoint-throws', files: {}, project: { managed: [api()] }, endpointThrows: true, steps: [] });
fixtures.push({ name: 'contract-empty-object', files: {}, project: { managed: [api({})] }, steps: [] });
fixtures.push({ name: 'contract-null', files: {}, project: { managed: [api(null)] }, steps: [] });
fixtures.push({ name: 'contract-false', files: {}, project: { managed: [api(false)] }, steps: [] });
fixtures.push({ name: 'contract-true', files: {}, project: { managed: [api(true)] }, steps: [] });
fixtures.push({ name: 'contract-zero', files: {}, project: { managed: [api(0)] }, steps: [] });
fixtures.push({ name: 'contract-empty-string', files: {}, project: { managed: [api('')] }, steps: [] });
fixtures.push({ name: 'contract-nonempty-string', files: {}, project: { managed: [api('x')] }, steps: [] });
fixtures.push({ name: 'contract-with-protected-paths-closed-too', files: { 'docs/a.md': 'A' }, project: { workflow: { protectedPaths: ['docs'] }, managed: [api()] }, steps: [pin('docs/a.md'), w('docs/a.md', 'B'), w('docs/a.md', 'A'), restored('docs/a.md')] });

// ── 평가 자산 선언(Rust는 닫는다) ───────────────────────────────────────
fixtures.push({ name: 'assets-declared-existing', files: { 'tests/grade.sh': 'echo ok' }, project: { workflow: { evaluationAssets: ['tests/grade.sh'] }, managed: [plain('web')] }, steps: [pin('tests/grade.sh'), w('tests/grade.sh', 'x'), w('tests/grade.sh', 'echo ok'), restored('tests/grade.sh')] });
fixtures.push({ name: 'assets-declared-missing-file', files: {}, project: { workflow: { evaluationAssets: ['tests/none.sh'] }, managed: [plain('web')] }, steps: [] });
fixtures.push({ name: 'assets-declared-directory', files: { 'tests/a.txt': 'a', 'tests/b/c.txt': 'c' }, project: { workflow: { evaluationAssets: ['tests'] }, managed: [plain('web')] }, steps: [] });
fixtures.push({ name: 'assets-empty-list', files: {}, project: { workflow: { evaluationAssets: [] }, managed: [plain('web')] }, steps: [observe()] });
fixtures.push({ name: 'assets-and-protected', files: { 'docs/a.md': 'A', 'tests/grade.sh': 'g' }, project: { workflow: { protectedPaths: ['docs'], evaluationAssets: ['tests/grade.sh'] }, managed: [plain('web')] }, steps: [] });
fixtures.push({ name: 'assets-and-contract', files: { 'tests/grade.sh': 'g' }, project: { workflow: { evaluationAssets: ['tests/grade.sh'] }, managed: [api()] }, steps: [] });

// ── 잘못된 모양(TS가 던진다. Rust도 닫아야 한다) ─────────────────────────
fixtures.push({ name: 'malformed-managed', files: {}, project: { managed: [], malformedManaged: true }, steps: [] });

// ── 실행 ────────────────────────────────────────────────────────────────
type Json = Record<string, unknown>;

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function projectFor(root: string, fixture: Fixture): LoadedProject {
  const { project } = fixture;
  const managed = project.malformedManaged ? ({} as never) : project.managed.map(([name, service]) => [name, { port: 8080, ...service }] as const);
  return {
    root,
    spec: project.workflow ? { workflow: project.workflow } : {},
    managed,
    ...(project.offServices ? { offServices: new Set(project.offServices) } : {}),
  } as unknown as LoadedProject;
}

function fieldsOf(gate: VerificationGate): Json {
  return {
    attempts: gate.attempts,
    platformFailure: gate.platformFailure ?? null,
    report: gate.report ?? null,
    checks: gate.checks,
    passedStages: [...gate.passedStages],
    skippedStages: gate.skippedStages,
    verified: gate.verified,
    lastOutcome: gate.lastOutcome ?? null,
    passedAtTurnLimit: gate.passedAtTurnLimit,
    // `#maxAttempts`는 비공개다: 예산 0을 주면 `attempts < maxAttempts`만 돌려주고 아무것도 바꾸지 않는다
    canRetry: gate.grantRetryBudget(0),
  };
}

async function run(fixture: Fixture, tmp: string): Promise<Json> {
  const root = path.join(tmp, 'project');
  mkdirSync(root, { recursive: true });
  for (const [file, content] of Object.entries(fixture.files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content);
  }
  const calls: string[] = [];
  const sandbox = {
    endpoint: async (name: string) => {
      calls.push(`endpoint:${name}`);
      if (fixture.endpointThrows) throw new Error('엔드포인트를 읽지 못했습니다');
      return { url: 'http://127.0.0.1:18080' };
    },
    redact: (text: string) => text,
  };
  const fetcher = async (url: string) => {
    calls.push(`fetch:${url}`);
    if (fixture.fetcherThrows) throw new Error('계약을 가져오지 못했습니다');
    return { openapi: '3.0.0', info: { title: 't', version: '1' }, paths: {} };
  };
  const workspace = new Workspace(root);
  let gate: VerificationGate | undefined;
  let created: Json;
  try {
    gate = await VerificationGate.create({
      project: projectFor(root, fixture),
      sandbox: sandbox as never,
      workspace,
      allowBreaking: false,
      maxVerifyAttempts: fixture.maxVerifyAttempts ?? 3,
      ...(fixture.allowCheckChanges ? { allowCheckChanges: true } : {}),
      fetcher: fetcher as never,
      onEvent: () => {},
    });
    created = { ok: true };
  } catch (error) {
    created = { ok: false, error: message(error) };
  }
  const assets = fixture.project.workflow?.evaluationAssets;
  const hasAssets = Array.isArray(assets) && assets.length > 0;
  const closedBy = created.ok === false ? 'ts-error' : calls.some((call) => call.startsWith('endpoint:')) ? 'contract' : hasAssets ? 'assets' : null;
  const results: Json[] = [];
  for (const step of fixture.steps) {
    let result: Json = {};
    try {
      switch (step.op) {
        case 'write':
          mkdirSync(path.dirname(path.join(root, step.path)), { recursive: true });
          writeFileSync(path.join(root, step.path), step.content);
          break;
        case 'rm':
          rmSync(path.join(root, step.path), { force: true });
          break;
        case 'snapshotReq': {
          const read = workspace.snapshotRead(REQUIREMENTS_FILE);
          result = { read: read.kind === 'text' ? { kind: 'text', content: read.content } : read.kind === 'irregular' ? { kind: 'irregular', reason: read.reason } : { kind: 'missing' } };
          break;
        }
        case 'pin':
          await workspace.pinBeforeWrite(step.file);
          break;
        case 'restored':
          result = { restored: workspace.restoredProtectedFiles(step.files) };
          break;
        case 'track':
          workspace.trackExternalChanges(step.files);
          break;
        case 'observe':
          result = { files: workspace.changedFiles(), version: workspace.version };
          break;
      }
    } catch (error) {
      result = { error: message(error) };
    }
    results.push({ ...result, changed: workspace.changedFiles() });
  }
  return { created, closedBy, calls, fields: gate ? fieldsOf(gate) : null, results };
}

const world = realpathSync(mkdtempSync(path.join(tmpdir(), 'gatevec-')));
const out: Array<Fixture & Json> = [];
try {
  for (const [index, fixture] of fixtures.entries()) {
    const tmp = path.join(world, String(index));
    mkdirSync(tmp);
    out.push({ ...fixture, ...(await run(fixture, tmp)) });
  }
} finally {
  rmSync(world, { recursive: true, force: true });
}
const text = `[\n${out.map((f) => ` ${JSON.stringify(f)}`).join(',\n')}\n]\n`;
if (text.includes(world) || text.includes(tmpdir())) {
  console.error('벡터에 임시 경로가 들어갔습니다');
  process.exit(1);
}
writeFileSync(OUT, text);
console.log(`${out.length}개 사례 -> ${OUT}`);
