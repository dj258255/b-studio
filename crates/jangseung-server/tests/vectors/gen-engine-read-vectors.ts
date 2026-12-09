/**
 * 읽기 엔진 모델 벡터 생성기(ADR-254, #1508). 기대값은 진짜 TS(`listSessions`·`getSnapshot`·`sessionHistory`=`subscribe`의 되감기)가 만든다. 손으로 쓰지 않는다.
 *
 * 사례마다 임시 폴더에 세션 폴더들을 만들고(저장 파일 글자 그대로), 같은 폴더에서 Node의 복구(`recoverSessions`)를 돌린 뒤
 * 목록(`GET /api/sessions`의 `projectId`·`limit` 필터 포함)·스냅샷 하나·되감기 열을 적는다.
 * Rust(tests/engine_read_vectors.rs)가 같은 파일들을 같은 임시 폴더 꼴로 만들어 `Engine`이 같은 답을 내는지 견준다.
 *
 * 비교 규칙: 객체의 키를 정렬한 `JSON.stringify` 글자(기준 사진의 디스크 비교 `apps/studio/server/baseline/harness.ts`의 `sortedKeys`와 같다. 키 순서에는 뜻이 없다).
 * 배열 순서와 값은 그대로다.
 *
 * 실행(저장소 루트): pnpm exec tsx --tsconfig apps/studio/tsconfig.json crates/jangseung-server/tests/vectors/gen-engine-read-vectors.ts
 * 씨앗(VECTOR_SEED)이 같으면 같은 파일이 나온다. 사례 수(VECTOR_RANDOM)로 무작위 사례를 줄이거나 늘린다. 임시 폴더만 쓴다.
 *
 * 진짜 docker를 부르지 않는다. 끼어든 세션(저장된 상태가 ready 등)의 복구는 Node가 샌드박스 정리(`cleanupSandbox`)를 이어서 돌리는데,
 * 그 정리가 부르는 `docker`를 PATH 맨 앞의 가짜(`apps/studio/server/baseline/fake-docker.mjs`)로 바꿨다. 가짜는 모든 호출을 `DELAY_MS` 동안 붙잡는다.
 * 그래서 읽는 동안 정리는 끝나지 않았고, Node의 스냅샷은 정리가 끝나기 전의 모습("정리하는 중입니다")이다. Rust 쪽 순수 복구가 내는 것과 같은 때의 모습이다.
 * PATH에 진짜 docker가 닿지 않는지 시작할 때 확인하고 아니면 멈춘다.
 *
 * 주인 pid가 살아 있는지는 내 기기의 실제 pid에 기대지 않는다: `process.pid`와 `process.kill(pid, 0)`을 이 프로세스 안에서만 가짜로 바꾼다.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pick, randomBody, randomEvent, rng, WEIRD_TEXTS } from '../../../../apps/studio/lib/server/session-persist-fixtures';

const SEED = Number(process.env.VECTOR_SEED ?? 1508);
const RANDOM_CASES = Number(process.env.VECTOR_RANDOM ?? 24);
const OUT = process.env.VECTOR_OUT ?? path.join(import.meta.dirname, 'engine-read-vectors.json');
/** 가짜 docker가 호출을 붙잡아 두는 시간. 이 안에 생성기가 끝난다 */
const DELAY_MS = 90_000;
const SELF_PID = 4242;
const ALIVE_OTHER = 4243;
const EPERM_PID = 4244;
const DEAD_PID = 4300;

const root = mkdtempSync(path.join(tmpdir(), 'engvec-'));
const binDir = path.join(root, 'bin');
mkdirSync(binDir, { recursive: true });
mkdirSync(path.join(root, 'home'), { recursive: true });
mkdirSync(path.join(root, 'tmp'), { recursive: true });
const dockerWrapper = path.join(binDir, 'docker');
writeFileSync(dockerWrapper, `#!/bin/sh\nexec "${process.execPath}" "${path.resolve(import.meta.dirname, '../../../../apps/studio/server/baseline/fake-docker.mjs')}" "${binDir}" "$@"\n`);
chmodSync(dockerWrapper, 0o755);
writeFileSync(path.join(binDir, 'docker-scenario.json'), JSON.stringify({ rules: [{ when: [], delayMs: DELAY_MS, reply: {} }] }));

// 서버가 부르는 `docker`는 언제나 가짜다. 진짜 docker가 PATH에 닿으면 멈춘다
process.env.PATH = [binDir, path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter);
const found = spawnSync('sh', ['-c', 'command -v docker'], { env: process.env, encoding: 'utf8' }).stdout.trim();
if (found !== dockerWrapper) {
  console.error(`PATH의 docker가 가짜가 아닙니다(${found}). 진짜 docker를 부를 수 있어 멈춥니다`);
  process.exit(1);
}
process.env.HOME = path.join(root, 'home');
process.env.TMPDIR = path.join(root, 'tmp');
process.env.JANGSEUNG_AGENT_GATEWAY_DIR = path.join(root, 'gateway');
process.env.JANGSEUNG_USAGE_DIR = path.join(root, 'usage');
delete process.env.DOCKER_HOST;
delete process.env.JANGSEUNG_SANDBOX_PROVIDER;
delete process.env.JANGSEUNG_CONTAINER_RUNTIME;

// 주인 pid 확인을 가짜로: 이 표에 있는 pid만 살아 있다. 그 밖은 ESRCH, EPERM_PID는 권한 없음(살아 있는 것으로 센다)
const alive = new Set<number>();
const realKill = process.kill.bind(process);
process.kill = ((pid: number, signal?: string | number) => {
  if (signal === 0) {
    if (alive.has(pid)) return true;
    const error = new Error(`kill ${pid === EPERM_PID ? 'EPERM' : 'ESRCH'}`) as NodeJS.ErrnoException;
    error.code = pid === EPERM_PID ? 'EPERM' : 'ESRCH';
    throw error;
  }
  return realKill(pid, signal);
}) as typeof process.kill;
Object.defineProperty(process, 'pid', { value: SELF_PID, configurable: true });

const errors: string[] = [];
console.error = (...args: unknown[]) => {
  errors.push(args.map((arg) => (arg instanceof Error ? arg.message : String(arg))).join(' '));
};

const { listSessions, getSnapshot, recoverSessions, sessionHistory } = await import('../../../../apps/studio/lib/server/sessions');
const { recentSessionsFor } = await import('../../../../apps/studio/lib/project-menu');

/** `apps/studio/server/baseline/harness.ts`의 `sortedKeys`와 같다 */
function sortedKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedKeys);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, sortedKeys((value as Record<string, unknown>)[key])]),
  );
}
const canonical = (value: unknown): string | null => JSON.stringify(sortedKeys(value)) ?? null;

const rand = rng(SEED);
const int = (n: number) => Math.floor(rand() * n);
const chance = (p: number) => rand() < p;
const hex = (n: number) => Array.from({ length: n }, () => '0123456789abcdef'[int(16)]).join('');

// ── 세션 파일 만들기 ──

interface SessionSpec {
  /** 폴더 이름의 프로젝트 부분 */
  project: string;
  id: string;
  status: string;
  ownerPid: number;
  savedAt?: unknown;
  sandboxId?: unknown;
  provider?: unknown;
  /** 스냅샷을 고친다(모르는 필드, 빠진 필드 등) */
  snapshot?: (snapshot: Record<string, unknown>) => void;
  /** 이벤트 고르기. 없으면 무작위 */
  events?: unknown[];
  nEvents?: number;
  /** 파일 최상위를 고친다 */
  top?: (top: Record<string, unknown>) => void;
}

const TS = (i: number) => `2026-11-${String(10 + (i % 18)).padStart(2, '0')}T0${i % 10}:${String(i % 60).padStart(2, '0')}:00.000Z`;

function protocolEvents(kind: string, tag: string): unknown[] {
  const at = '2026-11-16T00:00:00.000Z';
  switch (kind) {
    case 'run-open':
      return [{ type: 'run_started', runId: `run-${tag}`, request: `열린 요청 ${tag}`, at }];
    case 'run-closed':
      return [
        { type: 'run_started', runId: `done-${tag}`, request: `끝난 요청 ${tag}`, at },
        { type: 'run_finished', runId: `done-${tag}`, status: 'ok', summary: '끝' },
      ];
    case 'restore':
      return [{ type: 'restore_started', checkpoint: `ckpt-${tag}` }];
    case 'backup':
      return [{ type: 'backup_restore_started', backupId: `bk-${tag}` }];
    case 'remote':
      return [{ type: 'remote_sync_started' }];
    case 'deploy':
      return [{ type: 'deploy_started', action: 'deploy', target: 'prod' }];
    default:
      return [];
  }
}

function snapshotOf(spec: SessionSpec, dirName: string, project: string): Record<string, unknown> {
  const text = pick(rand, WEIRD_TEXTS);
  const snapshot: Record<string, unknown> = {
    id: spec.id,
    projectId: project,
    projectName: `${text}`,
    workDir: `/sessions/${dirName}`,
    status: spec.status,
    mode: pick(rand, ['demo', 'claude-code', 'api']),
    running: spec.status === 'running',
    owner: pick(rand, ['dev', 'user-a', 'user-b']),
    services: Array.from({ length: int(3) }, (_, n) => ({ name: `svc${n}`, state: 'running', url: `http://x/${n}`, previewUrl: `http://p/${n}`, detail: text, port: 3000 + n })),
    checkpoints: Array.from({ length: int(4) }, (_, n) => ({ sha: hex(8), n })),
  };
  if (chance(0.4)) snapshot.backend = pick(rand, ['claude-code', 'codex', 'demo']);
  if (chance(0.3)) snapshot.workspace = pick(rand, ['copy', 'local']);
  if (chance(0.3)) snapshot.accountId = pick(rand, ['acct-1', '', 'claude-code']);
  if (chance(0.3)) snapshot.label = pick(rand, ['라벨', '', text]);
  if (chance(0.4)) snapshot.cancelling = true;
  if (chance(0.4)) snapshot.allowCheckChangesNext = true;
  if (chance(0.4)) snapshot.usage = { inputTokens: int(1000), cost: 0.1 };
  if (chance(0.3)) snapshot.error = '옛 오류';
  if (chance(0.4)) snapshot.repository = { branch: 'b', dirty: chance(0.5) };
  if (chance(0.4)) snapshot.review = { round: int(3) };
  return snapshot;
}

/** 저장 파일의 글자(`JSON.stringify(toPersisted(session))`와 같은 키 순서) */
function sessionText(spec: SessionSpec, dirName: string): string {
  const body = randomBody(rand, `/sessions/${dirName}`, int(1000)) as unknown as Record<string, unknown>;
  const { version, savedAt, owner, snapshot: _unused, history: _history, ...rest } = body;
  void _unused;
  void _history;
  const snapshot = snapshotOf(spec, dirName, spec.project);
  spec.snapshot?.(snapshot);
  const history = spec.events ?? Array.from({ length: spec.nEvents ?? 3 + int(8) }, (_, n) => randomEvent(rand, n));
  const top: Record<string, unknown> = {
    version,
    savedAt: 'savedAt' in spec ? spec.savedAt : savedAt,
    owner: { pid: spec.ownerPid },
    snapshot,
    history,
    ...rest,
    sandbox: { id: 'sandboxId' in spec ? spec.sandboxId : `studio-${spec.project}-${hex(6)}`, provider: 'provider' in spec ? spec.provider : 'local-docker' },
  };
  spec.top?.(top);
  return JSON.stringify(top);
}

const sessionPath = (dir: string) => `${dir}/.git/b-studio/session.json`;

// ── 사례 ──

interface Case {
  name: string;
  selfPid: number;
  alivePids: number[];
  /** 세션 저장 폴더 안의 상대 경로 → 글자 */
  files: Record<string, string>;
  archivedIds: unknown[];
  /** 저장 모양이 틀려 복구가 건너뛴 세션 폴더(세션 저장 폴더 안의 상대 경로, 이름순). 파일은 그대로 두고 그 세션만 표에 오르지 않는다(#1510) */
  malformed: string[];
  list: { ok: string } | { error: string };
  /** `GET /api/sessions`의 쿼리를 거친 목록 */
  queries: { projectId: string | null; limit: string | null; result: { ok: string } | { error: string } }[];
  snapshots: Record<string, string | null>;
  replays: Record<string, string[] | null>;
  /** Rust가 답을 거절해도 되는 사례(Node는 답하지만 같은 답을 확신할 수 없는 자리). 이유를 적는다 */
  rustMayRefuse?: string;
}

const cases: Case[] = [];
const g = globalThis as typeof globalThis & { __bStudio?: { archived?: Map<string, unknown>; recovery?: unknown; sessions: Map<string, unknown> } };

async function run(name: string, files: Record<string, string>, options: { rustMayRefuse?: string; extraIds?: string[]; queryProjects?: string[] } = {}): Promise<void> {
  const dir = path.join(root, 'cases', String(cases.length));
  mkdirSync(dir, { recursive: true });
  for (const [relative, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, relative)), { recursive: true });
    writeFileSync(path.join(dir, relative), text);
  }
  // 이 사례 하나의 복구: 표와 "한 번만 복구" 표시를 비운다
  const store = g.__bStudio;
  if (!store?.archived) throw new Error('세션 저장소 전역이 없습니다');
  store.archived.clear();
  store.recovery = undefined;
  store.sessions.clear();
  process.env.JANGSEUNG_SESSIONS_DIR = dir;
  alive.clear();
  for (const pid of [SELF_PID, ALIVE_OTHER, EPERM_PID, 0, -1]) alive.add(pid);
  errors.length = 0;

  await recoverSessions();
  // 복구가 던져 멈추는 일은 없어야 한다(#1510): 로그에 "읽지 못했습니다"가 없고, 예상 밖으로 던져 건너뛴 세션("복구하지 못해")도 없다
  if (errors.some((line) => line.includes('이전 세션을 읽지 못했습니다') || line.includes('복구하지 못해'))) throw new Error(`복구가 예상 밖으로 던졌습니다: ${name}\n${errors.join('\n')}`);
  const malformed = errors.flatMap((line) => {
    const found = /^\[b-studio\] 세션 폴더 (.*)의 저장 모양이 맞지 않아 복구하지 않았습니다: /.exec(line);
    return found ? [path.relative(dir, found[1]!)] : [];
  });
  const archivedIds = [...store.archived.keys()];

  const call = async <T>(fn: () => Promise<T>): Promise<{ ok: string } | { error: string }> => {
    try {
      return { ok: canonical(await fn()) as string };
    } catch (error) {
      return { error: (error as Error).message };
    }
  };
  const list = await call(() => listSessions());

  // 목록 쿼리(`app/api/sessions/route.ts`의 GET과 같다)
  const DEFAULT_LIMIT = 20;
  const projects = options.queryProjects ?? [];
  const queryInputs: { projectId: string | null; limit: string | null }[] = [{ projectId: null, limit: null }, { projectId: '', limit: '1' }];
  for (const projectId of projects) {
    queryInputs.push({ projectId, limit: null }, { projectId, limit: '1' });
    queryInputs.push({ projectId, limit: pick(rand, ['2.5', '0', '-1', 'abc', '', 'Infinity', '1e1', ' 3 ', '0x2', '3']) });
  }
  const queries: Case['queries'] = [];
  for (const { projectId, limit } of queryInputs) {
    const result = await call(async () => {
      const sessions = await listSessions();
      const n = Number(limit ?? DEFAULT_LIMIT);
      return projectId ? recentSessionsFor(sessions as { projectId: string }[], projectId, Number.isFinite(n) && n > 0 ? n : DEFAULT_LIMIT) : sessions;
    });
    queries.push({ projectId, limit, result });
  }

  const ids = new Set<string>([...archivedIds.filter((id): id is string => typeof id === 'string'), 'nope-id', ...(options.extraIds ?? [])]);
  const snapshots: Case['snapshots'] = {};
  const replays: Case['replays'] = {};
  for (const id of ids) {
    snapshots[id] = canonical(getSnapshot(id));
    try {
      replays[id] = sessionHistory(id).map((event) => canonical(event) as string);
    } catch (error) {
      if ((error as { status?: number }).status !== 404) throw error;
      replays[id] = null;
    }
  }
  cases.push({ name, selfPid: SELF_PID, alivePids: [...alive], files, archivedIds, malformed, list, queries, snapshots, replays, ...(options.rustMayRefuse ? { rustMayRefuse: options.rustMayRefuse } : {}) });
}

const dirName = (project: string, id: string) => `${project}-${id}`;
function put(files: Record<string, string>, spec: SessionSpec): string {
  const name = dirName(spec.project, spec.id);
  files[sessionPath(name)] = sessionText(spec, name);
  return name;
}
const sid = () => `s${hex(7)}`;

// 1. 세션이 하나도 없는 폴더
await run('빈 폴더', {});

// 2. 세션이 아닌 항목만
await run('세션이 아닌 항목', { 'README.txt': '세션 저장소가 아닌 파일', 'orders-aaaa0001/notes.txt': 'session.json이 없다', 'orders-aaaa0002/.git/b-studio/other.json': '{}' });

// 3. 멈춘 세션과 처음 상태 세션(끼어든 요청 없음)
{
  const files: Record<string, string> = {};
  put(files, { project: 'orders', id: sid(), status: 'stopped', ownerPid: DEAD_PID, savedAt: TS(3) });
  put(files, { project: 'orders', id: sid(), status: 'idle', ownerPid: DEAD_PID, savedAt: TS(4), events: [{ type: 'notice', text: '처음' }] });
  await run('멈춘·처음 세션', files, { queryProjects: ['orders'] });
}

// 4. 끼어든 세션(서버가 멈춰 끝나지 못했다): 요청·되돌리기·백업 되돌리기·원격 동기화·배포를 닫는다
{
  const files: Record<string, string> = {};
  for (const [status, kinds] of [
    ['ready', ['run-open', 'restore']],
    ['running', ['run-open', 'run-closed', 'backup', 'remote', 'deploy']],
    ['starting', ['run-closed']],
    ['failed', ['restore', 'backup']],
  ] as const) {
    const tag = hex(3);
    put(files, { project: 'shop', id: sid(), status, ownerPid: DEAD_PID, savedAt: TS(int(20)), events: [{ type: 'notice', text: status }, ...kinds.flatMap((kind) => protocolEvents(kind, tag))] });
  }
  await run('끼어든 세션과 닫는 이벤트', files, { queryProjects: ['shop'] });
}

// 5. 중지된 세션에도 끝나지 못한 요청이 남아 있다(닫는 글이 다르다)
{
  const files: Record<string, string> = {};
  put(files, { project: 'orders', id: sid(), status: 'stopped', ownerPid: DEAD_PID, savedAt: TS(5), events: [...protocolEvents('run-open', 'x'), ...protocolEvents('deploy', 'x')] });
  put(files, { project: 'orders', id: sid(), status: 'idle', ownerPid: DEAD_PID, savedAt: TS(6), events: [...protocolEvents('run-open', 'y')] });
  await run('멈춘 세션의 열린 요청', files);
}

// 6. 주인 pid: 다른 살아 있는 프로세스, 권한 없음(EPERM), 이 프로세스, 죽은 프로세스, 0, 음수
{
  const files: Record<string, string> = {};
  for (const [pid, status] of [
    [ALIVE_OTHER, 'ready'],
    [EPERM_PID, 'running'],
    [SELF_PID, 'ready'],
    [DEAD_PID, 'ready'],
    [0, 'stopped'],
    [-1, 'ready'],
    [1e30, 'ready'],
  ] as const) {
    put(files, { project: 'pids', id: sid(), status, ownerPid: pid, savedAt: TS(int(20)), nEvents: 3 });
  }
  await run('주인 pid가 살아 있는 세션은 건너뛴다', files, { queryProjects: ['pids'] });
}

// 7. 깨진 기록
{
  const files: Record<string, string> = {};
  const ok = put(files, { project: 'broken', id: sid(), status: 'stopped', ownerPid: DEAD_PID, savedAt: TS(7), nEvents: 4 });
  void ok;
  files[sessionPath('broken-bad00001')] = '{ 깨진 JSON';
  files[sessionPath('broken-bad00002')] = '';
  files[sessionPath('broken-bad00003')] = '﻿' + sessionText({ project: 'broken', id: 'bad3', status: 'stopped', ownerPid: DEAD_PID }, 'broken-bad00003');
  files[sessionPath('broken-bad00004')] = JSON.stringify({ version: 2, savedAt: TS(1), owner: { pid: DEAD_PID }, snapshot: { id: 'bad4', workDir: '/w' }, history: [], sandbox: { id: 'studio-broken-aaaaaa' } });
  files[sessionPath('broken-bad00005')] = JSON.stringify({ version: 1, savedAt: TS(1), owner: { pid: DEAD_PID }, snapshot: { workDir: '/w', services: [] }, history: [], sandbox: { id: 'studio-broken-aaaaaa' } });
  files[sessionPath('broken-bad00006')] = JSON.stringify({ version: 1, savedAt: TS(1), owner: { pid: 1.5 }, snapshot: { id: 'bad6', workDir: '/w', services: [] }, history: [], sandbox: { id: 'studio-broken-aaaaaa' } });
  // history가 없다·배열이 아니다·이벤트가 null이다: 그 세션만 건너뛴다
  put(files, { project: 'broken', id: 'hist0001', status: 'stopped', ownerPid: DEAD_PID, top: (top) => void delete top.history });
  put(files, { project: 'broken', id: 'hist0002', status: 'stopped', ownerPid: DEAD_PID, top: (top) => void (top.history = { not: 'array' }) });
  put(files, { project: 'broken', id: 'hist0003', status: 'ready', ownerPid: DEAD_PID, events: [{ type: 'notice' }, null] });
  put(files, { project: 'broken', id: 'hist0004', status: 'ready', ownerPid: DEAD_PID, events: [{ type: 'notice' }, 5, 'x', [1], { type: 'run_started', runId: 'z', request: '열림' }] });
  await run('깨진 파일과 깨진 기록', files, { queryProjects: ['broken'], extraIds: ['hist0001', 'hist0002', 'hist0003', 'hist0004', 'bad4', 'bad3'] });
}

// 8. 같은 id를 가진 폴더 둘: 이름순으로 먼저 읽은 쪽이 남는다
{
  const files: Record<string, string> = {};
  put(files, { project: 'aaa', id: 'dup00001', status: 'stopped', ownerPid: DEAD_PID, savedAt: TS(8), nEvents: 2 });
  put(files, { project: 'bbb', id: 'dup00001', status: 'stopped', ownerPid: DEAD_PID, savedAt: TS(9), nEvents: 5 });
  await run('같은 id', files, { queryProjects: ['aaa', 'bbb'] });
}

// 9. 저장 모양이 틀린 파일 하나는 그 세션만 건너뛴다(#1510): 앞뒤의 멀쩡한 세션은 표에 오른다
{
  const variants: [string, string, Partial<SessionSpec>][] = [
    ['services 없음', 'ab000002', { snapshot: (snapshot) => void delete snapshot.services }],
    ['services가 글자', 'as000002', { snapshot: (snapshot) => void (snapshot.services = 'ab') }],
    ['services가 객체', 'ao000002', { snapshot: (snapshot) => void (snapshot.services = { map: 1 }) }],
    ['sandbox.id가 수', 'an000002', { sandboxId: 5 }],
    ['sandbox.id가 null', 'al000002', { sandboxId: null }],
    ['checkpoints 없음', 'ck000006', { snapshot: (snapshot) => void delete snapshot.checkpoints }],
    ['checkpoints가 null', 'ck000007', { snapshot: (snapshot) => void (snapshot.checkpoints = null) }],
    ['snapshot.id가 수', 'ni000002', { snapshot: (snapshot) => void (snapshot.id = 12) }],
    ['savedAt이 수', 'sa000002', { savedAt: 5 }],
    ['savedAt이 null', 'sb000002', { savedAt: null }],
    ['savedAt 없음', 'sc000002', { top: (top) => void delete top.savedAt }],
  ];
  for (const [label, id, change] of variants) {
    const files: Record<string, string> = {};
    const first = id.slice(0, 2) + '000001';
    const third = id.slice(0, 2) + '000003';
    put(files, { project: 'abort', id: first, status: 'stopped', ownerPid: DEAD_PID, savedAt: TS(10), nEvents: 2 });
    put(files, { project: 'abort', id, status: 'ready', ownerPid: DEAD_PID, savedAt: TS(11), ...change });
    put(files, { project: 'abort', id: third, status: 'ready', ownerPid: DEAD_PID, savedAt: TS(12), nEvents: 2 });
    await run(`모양이 틀린 세션만 건너뛴다(${label})`, files, { queryProjects: ['abort'], extraIds: [first, id, third] });
  }
}
{
  // 틀린 세션이 여럿이어도(savedAt이 글자가 아닌 세션 둘 이상) 목록은 던지지 않고 멀쩡한 세션이 나온다
  const files: Record<string, string> = {};
  put(files, { project: 'multi', id: 'mu000001', status: 'stopped', ownerPid: DEAD_PID, savedAt: TS(10), nEvents: 1 });
  put(files, { project: 'multi', id: 'mu000002', status: 'stopped', ownerPid: DEAD_PID, savedAt: 5, nEvents: 1 });
  put(files, { project: 'multi', id: 'mu000003', status: 'stopped', ownerPid: DEAD_PID, savedAt: null, nEvents: 1 });
  put(files, { project: 'multi', id: 'mu000004', status: 'stopped', ownerPid: DEAD_PID, savedAt: TS(12), snapshot: (snapshot) => void delete snapshot.checkpoints });
  put(files, { project: 'multi', id: 'mu000005', status: 'ready', ownerPid: DEAD_PID, savedAt: TS(13), nEvents: 1 });
  await run('모양이 틀린 세션이 여럿', files, { queryProjects: ['multi'], extraIds: ['mu000001', 'mu000002', 'mu000003', 'mu000004', 'mu000005'] });
}
{
  // 주인이 살아 있는 세션도 모양을 먼저 본다(틀리면 모양 때문에 건너뛴다. 어느 쪽이든 표에는 없다)
  const files: Record<string, string> = {};
  put(files, { project: 'own', id: 'ow000001', status: 'ready', ownerPid: ALIVE_OTHER, savedAt: TS(10), snapshot: (snapshot) => void delete snapshot.services });
  put(files, { project: 'own', id: 'ow000002', status: 'ready', ownerPid: DEAD_PID, savedAt: TS(11), nEvents: 1 });
  await run('주인이 살아 있고 모양이 틀린 세션', files, { extraIds: ['ow000001', 'ow000002'] });
}

// 10. 서비스 항목의 모양이 여러 가지
{
  const files: Record<string, string> = {};
  put(files, {
    project: 'svc',
    id: 'sv000001',
    status: 'stopped',
    ownerPid: DEAD_PID,
    savedAt: TS(13),
    snapshot: (snapshot) => void (snapshot.services = [null, 5, true, 'ab', [7, 8], { name: 'web', state: 'running', url: 'u', previewUrl: 'p', detail: 'd', extra: { a: [1] } }, { state: 'x', '5': 1, '10': 2, b: 3 }]),
  });
  await run('서비스 항목의 여러 모양', files);
}

// 11. 옛 채팅 필드가 든 파일과 모르는 필드가 든 스냅샷
{
  const files: Record<string, string> = {};
  put(files, {
    project: 'old',
    id: 'ol000001',
    status: 'stopped',
    ownerPid: DEAD_PID,
    savedAt: TS(14),
    top: (top) => {
      top.conversation = [{ role: 'user', content: '안녕' }];
      top.settledConversation = [{ role: 'assistant', content: '네' }];
      top.claudeCode = { notes: ['n'], sessionId: 'abc' };
      top.codex = { notes: [], recent: [] };
      top.commandCode = { notes: [] };
      top.openCode = { notes: [] };
      top.gemini = { notes: [] };
    },
  });
  put(files, {
    project: 'unk',
    id: 'un000001',
    status: 'stopped',
    ownerPid: DEAD_PID,
    savedAt: TS(15),
    snapshot: (snapshot) => {
      snapshot.futureField = { nested: [1, 2, { deep: true }], text: '\ud83d', zero: -0, big: 1e21, small: 1e-7, nul: { '\u0000k': 1 }, '2': 'int-key', '10': 'int-key-2' };
      snapshot['한글 키'] = [null, true, 1.5];
      snapshot.allowCheckChangesNext = true;
      snapshot.cancelling = true;
      snapshot.usage = { inputTokens: 5 };
    },
  });
  put(files, {
    project: 'unk',
    id: 'un000002',
    status: 'ready',
    ownerPid: DEAD_PID,
    savedAt: TS(16),
    snapshot: (snapshot) => {
      snapshot.unknownDeep = JSON.parse(`${'['.repeat(40)}1${']'.repeat(40)}`);
      snapshot.repository = { branch: 'x', unknown: { a: 1 } };
      snapshot.review = null;
    },
  });
  await run('옛 채팅 필드와 모르는 필드', files, { queryProjects: ['old', 'unk'] });
}

// 12. 이상한 글자
{
  const files: Record<string, string> = {};
  for (const [n, text] of WEIRD_TEXTS.entries()) {
    put(files, {
      project: 'weird',
      id: `w${String(n).padStart(7, '0')}`,
      status: n % 2 ? 'stopped' : 'ready',
      ownerPid: DEAD_PID,
      savedAt: TS(n),
      snapshot: (snapshot) => {
        snapshot.projectName = text;
        snapshot.label = text || '라벨';
      },
      events: [
        { type: 'run_started', runId: `r${n}`, request: text, at: TS(n) },
        { type: 'agent', runId: `r${n}`, args: { '\u0000k': text, nested: { '\u0000nf': 'NaN' }, n: Number.NaN, i: Infinity, z: -0 } },
        { type: 'log', text, service: 'web' },
        ...(n % 3 === 0 ? [{ type: 'run_finished', runId: `r${n}`, status: 'ok' }] : []),
      ],
    });
  }
  await run('이상한 글자', files, { queryProjects: ['weird'] });
}

// 13. 요청 글(lastRequest)의 모양: 글자가 아닌 값, 마지막 run_started만 쓴다
{
  const files: Record<string, string> = {};
  const requests: unknown[] = ['첫 요청', 5, null, { a: 1, '\u0000k': 2 }, ['x'], true, undefined];
  for (const [n, request] of requests.entries()) {
    put(files, { project: 'req', id: `rq${String(n).padStart(6, '0')}`, status: 'stopped', ownerPid: DEAD_PID, savedAt: TS(n), events: [{ type: 'run_started', runId: 'a', request: '앞 요청' }, { type: 'run_finished', runId: 'a' }, { type: 'run_started', runId: 'b', request }, { type: 'run_finished', runId: 'b' }] });
  }
  put(files, { project: 'req', id: 'rq900001', status: 'stopped', ownerPid: DEAD_PID, savedAt: TS(8), events: [{ type: 'notice' }] });
  await run('마지막 요청의 모양', files, { queryProjects: ['req'] });
}

// 14. checkpoints·updatedAt의 모양
{
  const variants: [string, (snapshot: Record<string, unknown>) => void][] = [
    ['ck000001', (snapshot) => void (snapshot.checkpoints = 'abc')],
    ['ck000002', (snapshot) => void (snapshot.checkpoints = 5)],
    ['ck000003', (snapshot) => void (snapshot.checkpoints = { length: 7 })],
    ['ck000004', (snapshot) => void (snapshot.checkpoints = { other: 1 })],
    ['ck000005', (snapshot) => void (snapshot.checkpoints = true)],
  ];
  for (const [id, change] of variants) {
    const files: Record<string, string> = {};
    put(files, { project: 'ck', id, status: 'stopped', ownerPid: DEAD_PID, savedAt: TS(1), snapshot: change, nEvents: 1 });
    await run(`checkpoints 모양 ${id}`, files, { extraIds: [id] });
  }
}
// savedAt이 글자가 아니면 세션 하나여도 건너뛴다(예전에는 하나뿐이면 그대로 나왔다). 글자면 한글이어도 나온다
for (const [n, savedAt] of ([5, null, { a: 1 }, '한글 시각'] as unknown[]).entries()) {
  const files: Record<string, string> = {};
  put(files, { project: 'one', id: `on00000${n}`, status: 'stopped', ownerPid: DEAD_PID, savedAt, nEvents: 1 });
  await run(`세션 하나의 savedAt ${n}`, files);
}
{
  const files: Record<string, string> = {};
  put(files, { project: 'one', id: 'on100001', status: 'stopped', ownerPid: DEAD_PID, nEvents: 1, top: (top) => void delete top.savedAt });
  await run('세션 하나의 savedAt 없음', files);
}

// 15. 정렬: 같은 시각, 대소문자·기호가 섞인 시각, 모르는 모양(비 ASCII)
{
  const files: Record<string, string> = {};
  const times = ['2026-11-16T00:00:05.000Z', '2026-11-16T00:00:05.000Z', '2026-11-16T00:00:04.999Z', '2026-11-17T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-11-16T00:00:05.000z', 'Z', 'a', 'A', 'a-b', 'ab', 'a_', '', ' ', '10', '9'];
  for (const [n, savedAt] of times.entries()) put(files, { project: n % 2 ? 'sorta' : 'sortb', id: `so${String(n).padStart(6, '0')}`, status: 'stopped', ownerPid: DEAD_PID, savedAt, nEvents: 1 });
  await run('정렬', files, { queryProjects: ['sorta', 'sortb'] });
}
{
  const files: Record<string, string> = {};
  put(files, { project: 'ko', id: 'ko000001', status: 'stopped', ownerPid: DEAD_PID, savedAt: '가나다', nEvents: 1 });
  put(files, { project: 'ko', id: 'ko000002', status: 'stopped', ownerPid: DEAD_PID, savedAt: 'abc', nEvents: 1 });
  await run('비 ASCII 시각(Rust는 정렬을 확신하지 못한다)', files, { rustMayRefuse: 'updatedAt에 보이는 ASCII가 아닌 글자가 있다(Node는 ICU 정렬로 답한다)' });
}
{
  const files: Record<string, string> = {};
  put(files, { project: 'ns', id: 'ns000001', status: 'stopped', ownerPid: DEAD_PID, savedAt: 5, nEvents: 1 });
  put(files, { project: 'ns', id: 'ns000002', status: 'stopped', ownerPid: DEAD_PID, savedAt: TS(1), nEvents: 1 });
  await run('글자가 아닌 시각이 둘 이상 사이에 있다', files);
}

// 16. 필터: 프로젝트 셋, 스물 개를 넘는 세션(기본 limit 20)
{
  const files: Record<string, string> = {};
  for (let n = 0; n < 26; n++) put(files, { project: pick(rand, ['pa', 'pb', 'pc']), id: `pf${String(n).padStart(6, '0')}`, status: 'stopped', ownerPid: DEAD_PID, savedAt: `2026-11-16T00:${String(n).padStart(2, '0')}:00.000Z`, nEvents: 1 });
  await run('필터와 limit', files, { queryProjects: ['pa', 'pb', 'pc', 'none'] });
}

// 17. 무작위 사례
for (let c = 0; c < RANDOM_CASES; c++) {
  const files: Record<string, string> = {};
  const count = 1 + int(5);
  const projects = [pick(rand, ['ra', 'rb']), pick(rand, ['rb', 'rc'])];
  const used = new Set<string>();
  for (let n = 0; n < count; n++) {
    const status = pick(rand, ['stopped', 'idle', 'ready', 'running', 'starting', 'failed', 'stopped', 'ready']);
    const project = pick(rand, projects);
    const id = chance(0.1) && used.size ? [...used][0]! : `r${hex(7)}`;
    used.add(id);
    const kinds = ['run-open', 'run-closed', 'restore', 'backup', 'remote', 'deploy', 'none'];
    const events = [...Array.from({ length: int(8) }, (_, k) => randomEvent(rand, k)), ...protocolEvents(pick(rand, kinds), hex(3)), ...protocolEvents(pick(rand, kinds), hex(3)), ...Array.from({ length: int(3) }, (_, k) => randomEvent(rand, 20 + k))];
    put(files, {
      project,
      id,
      status,
      ownerPid: pick(rand, [DEAD_PID, DEAD_PID, DEAD_PID, SELF_PID, ALIVE_OTHER, EPERM_PID]),
      savedAt: chance(0.2) ? TS(int(4)) : TS(int(30)),
      events,
    });
  }
  await run(`무작위 ${c}`, files, { queryProjects: projects, extraIds: [...used] });
}

rmSync(root, { recursive: true, force: true });
const text = `${JSON.stringify({ seed: SEED, selfPid: SELF_PID, cases })}\n`;
writeFileSync(OUT, text);
console.log(`사례 ${cases.length}개, ${(text.length / 1024).toFixed(0)}KB를 ${OUT}에 썼습니다`);
// 가짜 docker가 호출을 붙잡고 있다. 기다리지 않고 끝낸다(임시 폴더는 그대로 두고, 가짜는 시간이 지나면 스스로 끝난다)
process.exit(0);
