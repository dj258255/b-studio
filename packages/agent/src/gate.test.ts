import { writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { SandboxError, type ExecResult, type LoadRequest, type LoadResult, type Sandbox, type ServiceUsage } from '@jangseung/sandbox';
import { SpecError, SPEC_FILE, type LoadedProject, type WorkflowConcurrencyCheck, type WorkflowLoadCheck, type WorkflowPageCheck, type WorkflowSpec } from '@jangseung/spec';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as declaredChecks from './declared-checks';
import { BrowserUnavailableError, StepFailedError, type BrowserPageOptions, type BrowserPageResult, type BrowserRunner } from './browser-check';
import { autoPageCheck, nextErrorMarker, VerificationGate, type GateOptions, type PageFetcher, type ServiceRequest } from './gate';
import type { AgentEvent } from './agent-types';
import { signatureFromCheck, signatureKey } from './coordination/signature';
import { createOrdersProject, fakeSandbox, ORDERS_CONTRACT } from './test-helpers';
import { BASELINE_READY_MARK, BASELINE_SCRIPT, type BaselineSnapshot, type BaselineSource } from './test-baseline';
import { clearTestReportsCommand } from './test-run';
import type { WorkflowCheck } from './workflow';
import { Workspace } from './workspace';

// 선언 비교를 던지게 만드는 시험이 부를 수 있게 비교 함수를 원래 구현을 따르는 spy로 바꾼다
vi.mock('./declared-checks', async (importOriginal) => {
  const original = await importOriginal<typeof import('./declared-checks')>();
  return { ...original, weakenedDeclarations: vi.fn(original.weakenedDeclarations) };
});

let project: LoadedProject;

beforeEach(async () => {
  project = await createOrdersProject('gate-test-');
  // loadProject는 compose 파일도 읽는다. 확인 선언을 디스크에서 다시 읽는 테스트가 studio.yaml만 써도 되게 맞춰 둔다
  await writeFile(path.join(project.root, 'compose.yaml'), 'services:\n  api: { build: ./api }\n  web: { build: ./web }\n');
});

function withWorkflow(workflow: Partial<WorkflowSpec>): LoadedProject {
  return { ...project, spec: { ...project.spec, workflow } } as LoadedProject;
}

/** 게이트가 디스크에서 읽을 studio.yaml. YAML은 JSON을 받아들이므로 그대로 적는다 */
function studioYaml(workflow: Partial<WorkflowSpec> | undefined): string {
  return JSON.stringify({
    version: 1,
    name: 'orders',
    services: {
      api: { source: 'managed', template: 'spring-boot', path: 'api', port: 8080, preview: 'openapi', contract: { extract: '/v3/api-docs' } },
      web: { source: 'managed', template: 'nextjs', path: 'web', port: 3000, preview: 'browser' },
    },
    ...(workflow ? { workflow } : {}),
  });
}

async function setup(
  target: LoadedProject,
  options: {
    restarts?: boolean[];
    exec?: (command: string[]) => ExecResult | Promise<ExecResult>;
    page?: PageFetcher;
    browser?: BrowserRunner;
    verify?: 'full' | 'light';
    reload?: () => Promise<LoadedProject>;
    declarationBaseline?: WorkflowSpec | undefined;
    allowCheckChanges?: boolean;
    outsideChanges?: GateOptions['outsideChanges'];
    signal?: AbortSignal;
    /** 변경 전 기준(이슈 #1435). 기준 스크립트로 부른 exec는 `baselineRuns`에 따로 모으고 `baselineExec`가 답한다(없으면 표시와 종료 코드 0) */
    baseline?: BaselineSource;
    baselineExec?: (command: string[]) => ExecResult | Promise<ExecResult>;
  } = {},
) {
  const sandbox = fakeSandbox(target, options.restarts ?? [true, true, true]);
  const commands: string[][] = [];
  // 테스트 전에 보고서 자리를 비우는 명령(#756)은 따로 모아, 테스트 명령만 세는 확인을 흐리지 않게 한다
  const cleared: string[][] = [];
  const sequence: string[] = [];
  const baselineRuns: string[][] = [];
  sandbox.exec = async (_service, command) => {
    if (command[0] === 'sh' && command[2] === BASELINE_SCRIPT) {
      baselineRuns.push(command.slice(4));
      return options.baselineExec?.(command.slice(4)) ?? { exitCode: 0, stdout: `${BASELINE_READY_MARK}\n`, stderr: '' };
    }
    if (isClearReports(command)) {
      cleared.push(command);
      sequence.push('clear');
      return { exitCode: 0, stdout: '', stderr: '' };
    }
    commands.push(command);
    sequence.push(command.join(' '));
    return options.exec?.(command) ?? { exitCode: 0, stdout: '', stderr: '' };
  };
  const workspace = new Workspace(target.root);
  const events: AgentEvent[] = [];
  const gate = await VerificationGate.create({
    project: target,
    sandbox,
    workspace,
    allowBreaking: false,
    maxVerifyAttempts: 3,
    ...(options.verify ? { verify: options.verify } : {}),
    ...(options.reload ? { reloadProject: options.reload } : {}),
    ...(options.declarationBaseline !== undefined ? { declarationBaseline: options.declarationBaseline } : {}),
    ...(options.allowCheckChanges ? { allowCheckChanges: true } : {}),
    ...(options.outsideChanges ? { outsideChanges: options.outsideChanges } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.baseline ? { baseline: options.baseline } : {}),
    fetcher: async () => ORDERS_CONTRACT,
    pageFetcher: options.page ?? (async () => ({ status: 200, text: '<h1>주문 목록</h1>' })),
    ...(options.browser ? { browserRunner: options.browser } : {}),
    onEvent: (event) => events.push(event),
  });
  return { gate, workspace, events, commands, cleared, sequence, baselineRuns };
}

const isClearReports = (command: string[]) => command[0] === 'sh' && command[2]?.startsWith(clearTestReportsCommand()[2]!.split(' build/')[0]!) === true;

const stages = (events: AgentEvent[]) => events.flatMap((event) => (event.type === 'stage' ? [event.stage] : []));

describe('샌드박스·도커 쪽 실패는 에이전트의 게이트 실패로 세지 않는다 (트러블슈팅 117)', () => {
  /** 재시작이 platformOutcomes 순서대로 실패한다: 'platform'은 샌드박스 쪽 오류, 'code'는 서비스가 뜨지 않음, true는 성공 */
  async function gateWith(outcomes: Array<'platform' | 'code' | true>) {
    const sandbox = fakeSandbox(project, []);
    sandbox.restart = async (service: string) => {
      sandbox.restarts.push(service);
      const outcome = outcomes.shift() ?? true;
      if (outcome === 'platform') throw new SandboxError('/work/.git/b-studio 폴더를 가릴 빈 폴더를 준비하지 못했습니다', "EEXIST: file already exists, mkdir '/work/.git/b-studio-empty'", { platform: true });
      if (outcome === 'code') throw new Error('컨테이너가 종료됐습니다');
      return { service, containerPort: 8080, url: 'http://127.0.0.1:1' };
    };
    const workspace = new Workspace(project.root);
    const events: AgentEvent[] = [];
    const gate = await VerificationGate.create({
      project,
      sandbox,
      workspace,
      allowBreaking: false,
      maxVerifyAttempts: 3,
      platformRetryDelayMs: 1,
      fetcher: async () => ORDERS_CONTRACT,
      pageFetcher: async () => ({ status: 200, text: '<h1>주문 목록</h1>' }),
      onEvent: (event) => events.push(event),
    });
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
    return { gate, sandbox, events };
  }

  it('한 번 다시 해 보고도 샌드박스 쪽 실패면 재시도 횟수를 쓰지 않고 멈춘다. 모델에게 고치라고 돌려보내지 않는다', async () => {
    const { gate, sandbox } = await gateWith(['platform', 'platform', 'platform']);
    const outcome = await gate.check();
    expect(outcome.kind).toBe('exhausted');
    expect(outcome.kind === 'exhausted' ? outcome.summary : '').toContain('jangseung 쪽(샌드박스·도커) 문제로 검증을 끝내지 못했습니다');
    expect(outcome.kind === 'exhausted' ? outcome.summary : '').toContain('가릴 빈 폴더를 준비하지 못했습니다');
    // 재시도 횟수는 그대로다(전에는 이 실패가 세 번 쌓여 "검증 게이트를 3번 통과하지 못했습니다"가 됐다)
    expect(gate.attempts).toBe(0);
    expect(gate.platformFailure).toContain('가릴 빈 폴더');
    expect(gate.report?.platformFailure).toContain('api: ');
    // 모델을 거치지 않고 한 번만 다시 했다
    expect(sandbox.restarts).toEqual(['api', 'api']);
  });

  it('잠깐의 경합이라 다시 하니 됐으면 그대로 통과한다(모델은 실패를 보지 않는다)', async () => {
    const { gate, sandbox, events } = await gateWith(['platform', true]);
    expect(await gate.check()).toEqual({ kind: 'pass' });
    expect(gate.attempts).toBe(0);
    expect(gate.platformFailure).toBeUndefined();
    expect(sandbox.restarts).toEqual(['api', 'api']);
    expect(events.filter((event) => event.type === 'verify_result')).toHaveLength(1);
  });

  it('서비스가 뜨지 않은 실패(코드가 원인일 수 있음)는 지금처럼 재시도 횟수로 세고 모델에게 돌려준다', async () => {
    const { gate, sandbox } = await gateWith(['code']);
    const outcome = await gate.check();
    expect(outcome.kind).toBe('retry');
    expect(gate.attempts).toBe(1);
    expect(gate.platformFailure).toBeUndefined();
    expect(gate.report?.platformFailure).toBeUndefined();
    // 다시 해 보지 않는다
    expect(sandbox.restarts).toEqual(['api']);
  });

  it('검증 보고서 문구가 코드를 고쳐서 풀려고 하지 말라고 알린다', async () => {
    const { gate, events } = await gateWith(['platform', 'platform']);
    await gate.check();
    const result = events.find((event) => event.type === 'verify_result');
    expect(result?.type === 'verify_result' ? result.text : '').toContain('바꾼 코드의 문제가 아니므로 코드를 고쳐서 풀려고 하지 마세요');
  });
});

describe('보호 경로를 쓰고 실행 시작 때 내용으로 되돌리면 protected-paths를 통과한다 (이슈 #992)', () => {
  const FILE = 'api/src/Order.java';
  const ORIGINAL = 'class Order { String customerNam; }\n';
  const protectedPath = (target: LoadedProject) => path.join(target.root, FILE);

  /** 게이트를 돌려 protected-paths 확인 결과를 돌려준다 */
  async function protectedCheck(gate: { check(): Promise<unknown>; checks: WorkflowCheck[] }): Promise<WorkflowCheck | undefined> {
    await gate.check();
    return gate.checks.find((check) => check.name === 'protected-paths');
  }

  /** CLI의 쓰기 직전 훅이 하는 일: 고정하고, 도구 밖에서 쓰고, 바뀐 목록에 알린다 */
  async function writeOutside(workspace: Workspace, target: LoadedProject, content: string | Buffer, file = FILE): Promise<void> {
    await workspace.pinBeforeWrite(file);
    await writeFile(path.join(target.root, file), content);
    workspace.trackExternalChanges([file]);
  }

  it('파일 도구로 쓴 보호 경로를 원래 내용으로 되돌리면 통과한다', async () => {
    const target = withWorkflow({ protectedPaths: ['api/src'] });
    const { gate, workspace } = await setup(target);
    await workspace.write(FILE, 'class Order { String memo; }\n');
    await workspace.write(FILE, ORIGINAL);

    expect(await protectedCheck(gate)).toMatchObject({ ok: true });
  });

  it('CLI의 쓰기 직전 훅으로 고정한 보호 경로를 되돌리면 통과한다(바뀐 목록에는 남아 있다)', async () => {
    const target = withWorkflow({ protectedPaths: ['api/src'] });
    const { gate, workspace } = await setup(target);
    await writeOutside(workspace, target, 'class Order { String memo; }\n');
    await writeOutside(workspace, target, ORIGINAL);

    expect(workspace.changedFiles()).toContain(FILE);
    expect(await protectedCheck(gate)).toMatchObject({ ok: true });
  });

  it('되돌렸어도 다른 보호 경로 파일이 바뀌어 있으면 그 파일만 실패로 남는다', async () => {
    const target = withWorkflow({ protectedPaths: ['api/src'] });
    await writeFile(path.join(target.root, 'api/src/Other.java'), 'class Other {}\n');
    const { gate, workspace } = await setup(target);
    await writeOutside(workspace, target, 'class Order { String memo; }\n');
    await writeOutside(workspace, target, ORIGINAL);
    await writeOutside(workspace, target, 'class Other { int x; }\n', 'api/src/Other.java');

    const check = await protectedCheck(gate);
    expect(check).toMatchObject({ ok: false });
    expect(check?.detail).toContain('api/src/Other.java');
    expect(check?.detail).not.toContain('Order.java');
  });

  it('고쳐 둔 채로 두면 계속 실패한다', async () => {
    const target = withWorkflow({ protectedPaths: ['api/src'] });
    const { gate, workspace } = await setup(target);
    await writeOutside(workspace, target, 'class Order { String memo; }\n');

    expect(await protectedCheck(gate)).toMatchObject({ ok: false });
  });

  it('한 바이트라도 다르면 실패한다', async () => {
    const target = withWorkflow({ protectedPaths: ['api/src'] });
    const { gate, workspace } = await setup(target);
    await writeOutside(workspace, target, 'class Order { String memo; }\n');
    await writeOutside(workspace, target, 'class Order { String customerNam; }\n\n');

    expect(await protectedCheck(gate)).toMatchObject({ ok: false });
  });

  it('글자로는 같아 보이는 다른 바이트(잘못된 UTF-8)도 실패한다', async () => {
    const target = withWorkflow({ protectedPaths: ['api/src'] });
    await writeFile(protectedPath(target), Buffer.from([0x63, 0xff]));
    const { gate, workspace } = await setup(target);
    await writeOutside(workspace, target, 'x');
    // 0xff와 0xfe는 글자로 읽으면 둘 다 U+FFFD다
    await writeOutside(workspace, target, Buffer.from([0x63, 0xfe]));

    expect(await protectedCheck(gate)).toMatchObject({ ok: false });
  });

  it('고정값이 없는 파일(관문 밖 변경으로만 알게 된 것)은 내용이 같아도 바뀐 것으로 본다', async () => {
    const target = withWorkflow({ protectedPaths: ['api/src'] });
    const { gate, workspace } = await setup(target);
    // 셸로 쓴 것과 같다: 쓰기 직전의 훅 없이 바뀐 목록에만 알린다
    await writeFile(protectedPath(target), 'class Order { String memo; }\n');
    await writeFile(protectedPath(target), ORIGINAL);
    workspace.trackExternalChanges([FILE]);

    expect(await protectedCheck(gate)).toMatchObject({ ok: false });
  });

  it('보호 경로가 아닌 파일은 고정하지 않는다(보호 경로 규칙 밖이면 도구가 읽지도 않는다)', async () => {
    const target = withWorkflow({ protectedPaths: ['infra'] });
    const { workspace } = await setup(target);
    await writeOutside(workspace, target, 'class Order { String memo; }\n');
    await writeOutside(workspace, target, ORIGINAL);
    expect(workspace.restoredProtectedFiles([FILE])).toEqual([]);
  });

  it('도구 밖 변경을 옮기지 못하면 그 파일은 고정하지 않는다(모르면 바뀐 것으로)', async () => {
    const target = withWorkflow({ protectedPaths: ['api/src'] });
    const { gate, workspace } = await setup(target);
    workspace.useOutsideSync(async () => {
      throw new Error('git을 읽지 못했습니다');
    });
    await writeOutside(workspace, target, 'class Order { String memo; }\n');
    await writeOutside(workspace, target, ORIGINAL);

    expect(await protectedCheck(gate)).toMatchObject({ ok: false });
  });

  describe('새던 경우는 계속 실패한다', () => {
    it('실행 전에 사람이 체크포인트 밖에서 고쳐 둔 보호 경로를 에이전트가 체크포인트 내용으로 되돌리면 실패한다', async () => {
      const target = withWorkflow({ protectedPaths: ['api/src'] });
      // 체크포인트에는 ORIGINAL이 있고, 사람이 실행 전에 디스크에서 고쳐 두었다(git에는 변경으로 보인다)
      await writeFile(protectedPath(target), 'class Order { String humanEdit; }\n');
      const { gate, workspace } = await setup(target, { outsideChanges: { pendingFiles: async () => [FILE] } });
      // 게이트가 만들어질 때 이 변경이 바뀐 목록에 들어갔다. 에이전트가 쓰기 직전의 훅을 지나 체크포인트 내용으로 되돌린다
      expect(workspace.changedFiles()).toContain(FILE);
      await workspace.pinBeforeWrite(FILE);
      await writeFile(protectedPath(target), ORIGINAL);

      expect(await protectedCheck(gate)).toMatchObject({ ok: false });
    });

    it('같은 일을 파일 도구로 해도 실패한다', async () => {
      const target = withWorkflow({ protectedPaths: ['api/src'] });
      await writeFile(protectedPath(target), 'class Order { String humanEdit; }\n');
      const { gate, workspace } = await setup(target, { outsideChanges: { pendingFiles: async () => [FILE] } });
      await workspace.write(FILE, ORIGINAL);

      expect(await protectedCheck(gate)).toMatchObject({ ok: false });
    });

    it('쓰기 직전의 훅 앞에서 셸이 먼저 고친 파일은 그 내용을 고정값으로 삼지 않는다', async () => {
      const target = withWorkflow({ protectedPaths: ['api/src'] });
      let pending: string[] = [];
      const { gate, workspace } = await setup(target, { outsideChanges: { pendingFiles: async () => pending } });
      // 셸이 먼저 고쳤고(훅 없음), 그 뒤 도구가 쓰고 셸이 고친 내용으로 되돌렸다
      await writeFile(protectedPath(target), 'class Order { String byShell; }\n');
      pending = [FILE];
      await workspace.pinBeforeWrite(FILE);
      await writeFile(protectedPath(target), 'class Order { String byTool; }\n');
      await writeFile(protectedPath(target), 'class Order { String byShell; }\n');
      workspace.trackExternalChanges([FILE]);

      expect(await protectedCheck(gate)).toMatchObject({ ok: false });
    });

    it('git이 추적하지 않는 보호 경로 파일은 실행 시작 때 내용으로 돌아왔을 때만 통과한다(체크포인트 내용과 견주지 않는다)', async () => {
      const target = withWorkflow({ protectedPaths: ['keys'] });
      await mkdir(path.join(target.root, 'keys'), { recursive: true });
      await writeFile(path.join(target.root, 'keys/local.txt'), 'untracked-original');
      const { gate, workspace } = await setup(target);
      await writeOutside(workspace, target, 'tampered', 'keys/local.txt');
      expect(await protectedCheck(gate)).toMatchObject({ ok: false });

      await writeOutside(workspace, target, 'untracked-original', 'keys/local.txt');
      expect(await protectedCheck(gate)).toMatchObject({ ok: true });
    });

    it('없던 보호 경로 파일을 만들고 지우지 않았으면 실패하고, 지웠으면 통과한다', async () => {
      const target = withWorkflow({ protectedPaths: ['api/src'] });
      const { gate, workspace } = await setup(target);
      const created = 'api/src/New.java';
      await writeOutside(workspace, target, 'class New {}\n', created);
      expect(await protectedCheck(gate)).toMatchObject({ ok: false });

      await rm(path.join(target.root, created));
      expect(await protectedCheck(gate)).toMatchObject({ ok: true });
    });

    it('원래 있던 보호 경로 파일을 지웠으면 실패하고, 같은 내용으로 다시 만들었으면 통과한다', async () => {
      const target = withWorkflow({ protectedPaths: ['api/src'] });
      const { gate, workspace } = await setup(target);
      await workspace.pinBeforeWrite(FILE);
      await rm(protectedPath(target));
      workspace.trackExternalChanges([FILE]);
      expect(await protectedCheck(gate)).toMatchObject({ ok: false });

      await writeFile(protectedPath(target), ORIGINAL);
      expect(await protectedCheck(gate)).toMatchObject({ ok: true });
    });

    it('쓰는 동안 링크로 바뀐 보호 경로 파일은 내용이 같아도 실패한다', async () => {
      const target = withWorkflow({ protectedPaths: ['api/src'] });
      await writeFile(path.join(target.root, 'elsewhere.txt'), ORIGINAL);
      const { gate, workspace } = await setup(target);
      await workspace.pinBeforeWrite(FILE);
      await rm(protectedPath(target));
      await symlink(path.join(target.root, 'elsewhere.txt'), protectedPath(target));
      workspace.trackExternalChanges([FILE]);

      expect(await protectedCheck(gate)).toMatchObject({ ok: false });
    });

    it('고정할 때 이미 링크였던 보호 경로 파일은 빼 주지 않는다', async () => {
      const target = withWorkflow({ protectedPaths: ['api/src'] });
      await writeFile(path.join(target.root, 'elsewhere.txt'), ORIGINAL);
      await rm(protectedPath(target));
      await symlink(path.join(target.root, 'elsewhere.txt'), protectedPath(target));
      const { gate, workspace } = await setup(target);
      await writeOutside(workspace, target, ORIGINAL);

      expect(await protectedCheck(gate)).toMatchObject({ ok: false });
    });

    it('상한을 넘는 보호 경로 파일은 견주지 못해 바뀐 것으로 본다', async () => {
      const target = withWorkflow({ protectedPaths: ['api/src'] });
      const big = Buffer.alloc(2 * 1024 * 1024, 0x61);
      await writeFile(protectedPath(target), big);
      const { gate, workspace } = await setup(target);
      await writeOutside(workspace, target, 'small');
      await writeOutside(workspace, target, big);

      expect(await protectedCheck(gate)).toMatchObject({ ok: false });
    });

    it('지금 내용을 읽지 못하면(일반 파일이 아님) 바뀐 것으로 본다', async () => {
      const target = withWorkflow({ protectedPaths: ['api/src'] });
      const { gate, workspace } = await setup(target);
      await workspace.pinBeforeWrite(FILE);
      await rm(protectedPath(target));
      await mkdir(protectedPath(target));
      workspace.trackExternalChanges([FILE]);

      expect(await protectedCheck(gate)).toMatchObject({ ok: false });
    });

    it('고정값은 그 실행의 작업 공간에만 있다: 다음 실행의 작업 공간은 앞 실행이 고정한 것을 모른다', async () => {
      const target = withWorkflow({ protectedPaths: ['api/src'] });
      const first = await setup(target);
      await writeOutside(first.workspace, target, 'class Order { String memo; }\n');
      await writeOutside(first.workspace, target, ORIGINAL);
      expect(await protectedCheck(first.gate)).toMatchObject({ ok: true });

      // 다음 실행: 쓰기 직전의 훅 없이 바뀐 목록에 알린 같은 파일은 앞 실행의 고정값으로 빠지지 않는다
      const next = await setup(target);
      next.workspace.trackExternalChanges([FILE]);
      expect(next.workspace.restoredProtectedFiles([FILE])).toEqual([]);
      expect(await protectedCheck(next.gate)).toMatchObject({ ok: false });
    });

    it('빼는 것은 보호 경로 확인뿐이다: 바뀐 파일 수 상한은 되돌린 파일도 센다', async () => {
      const target = withWorkflow({ protectedPaths: ['api/src'], maxChangedFiles: 1 });
      const { gate, workspace } = await setup(target);
      await writeOutside(workspace, target, 'class Order { String memo; }\n');
      await writeOutside(workspace, target, ORIGINAL);
      await workspace.write('web/page.tsx', 'x');

      await gate.check();
      expect(gate.checks.find((check) => check.name === 'protected-paths')).toMatchObject({ ok: true });
      expect(gate.checks.find((check) => check.name === 'change-size')).toMatchObject({ ok: false });
    });
  });

  it('쓴 파일의 내용은 고정값으로 읽혀도 디스크에서 바뀌지 않는다', async () => {
    const target = withWorkflow({ protectedPaths: ['api/src'] });
    const { workspace } = await setup(target);
    await writeOutside(workspace, target, 'x');
    expect(await readFile(protectedPath(target), 'utf8')).toBe('x');
  });
});

describe('도구를 거치지 않고 바뀐 파일(outsideChanges)', () => {
  it('보호 경로를 도구 밖에서 고치면 protected-paths로 실패한다', async () => {
    const target = withWorkflow({ protectedPaths: ['api/src/Order.java'] });
    let pending: string[] = [];
    const { gate } = await setup(target, { outsideChanges: { pendingFiles: async () => pending } });
    await writeFile(path.join(target.root, 'api/src/Order.java'), 'class Order { String memo; }\n');
    pending = ['api/src/Order.java'];

    const outcome = await gate.check();

    expect(outcome.kind).toBe('retry');
    expect(gate.checks).toEqual(
      expect.arrayContaining([expect.objectContaining({ stage: 'review', name: 'protected-paths', ok: false })]),
    );
  });

  it('일반 파일만 고치면 바뀐 파일 0개로 건너뛰지 않고 테스트 단계를 돌린다', async () => {
    const target = withWorkflow({ tests: [{ name: 'unit', service: 'api', command: ['./gradlew', 'test'], maxAttempts: 1 }] });
    let pending: string[] = [];
    const { gate, commands } = await setup(target, { outsideChanges: { pendingFiles: async () => pending } });
    await writeFile(path.join(target.root, 'api/src/Payment.java'), 'class Payment {}\n');
    pending = ['api/src/Payment.java'];

    expect(await gate.check()).toEqual({ kind: 'pass' });
    expect(commands).toEqual([['./gradlew', 'test']]);
    // 통과한 내용의 지문을 결과로 넘길 수 있다
    expect(gate.verifiedFingerprints?.has('api/src/Payment.java')).toBe(true);
  });

  it('링크를 만들면 바뀐 파일이 0개여도 outside-tool-changes로 실패한다', async () => {
    let pending: string[] = [];
    const { gate } = await setup(project, { outsideChanges: { pendingFiles: async () => pending } });
    await symlink(path.join(project.root, 'api/src/Order.java'), path.join(project.root, 'link-order.java'));
    pending = ['link-order.java'];

    const outcome = await gate.check();

    expect(outcome.kind).toBe('retry');
    expect(gate.checks).toEqual(
      expect.arrayContaining([expect.objectContaining({ stage: 'review', name: 'outside-tool-changes', ok: false })]),
    );
  });

  it('선언한 테스트가 도는 동안 작업 폴더의 파일을 고치면 outside-tool-changes로 실패한다', async () => {
    const target = withWorkflow({ tests: [{ name: 'unit', service: 'api', command: ['./gradlew', 'test'], maxAttempts: 1 }] });
    let pending: string[] = [];
    const { gate } = await setup(target, {
      outsideChanges: { pendingFiles: async () => pending },
      exec: async () => {
        // 테스트가 추적되는 파일을 고쳐 쓴다. 게이트는 검사를 마친 뒤에 이 변경을 본다
        await writeFile(path.join(target.root, 'api/src/Generated.java'), 'class Generated {}\n');
        pending = ['api/src/Payment.java', 'api/src/Generated.java'];
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    });
    await writeFile(path.join(target.root, 'api/src/Payment.java'), 'class Payment {}\n');
    pending = ['api/src/Payment.java'];

    const outcome = await gate.check();

    expect(outcome.kind).toBe('retry');
    expect(gate.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          stage: 'review',
          name: 'outside-tool-changes',
          ok: false,
          detail: expect.stringContaining('api/src/Generated.java'),
        }),
      ]),
    );
  });

  it('outsideChanges를 주지 않으면 도구 밖에서 쓴 파일을 보지 않는다(지금 동작)', async () => {
    const target = withWorkflow({ tests: [{ name: 'unit', service: 'api', command: ['./gradlew', 'test'], maxAttempts: 1 }] });
    const { gate, commands } = await setup(target);
    await writeFile(path.join(target.root, 'api/src/Payment.java'), 'class Payment {}\n');

    expect(await gate.check()).toEqual({ kind: 'pass' });
    expect(commands).toEqual([]);
    expect(gate.verifiedFingerprints).toBeUndefined();
  });
});

describe('VerificationGate 워크플로 단계', () => {
  it('선언한 화면 확인·테스트·리뷰를 모두 실행하고 통과한 단계를 기록한다', async () => {
    const target = withWorkflow({
      tests: [{ name: 'unit', service: 'api', command: ['./gradlew', 'test'], maxAttempts: 1 }],
      pageChecks: [{ service: 'api', path: '/orders', mode: 'http', expectStatus: 200, expectText: '주문 목록', allowConsoleErrors: false, noHorizontalScroll: false }],
    });
    const { gate, workspace, events, commands } = await setup(target);
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');

    expect(await gate.check()).toEqual({ kind: 'pass' });
    expect(gate.verified).toBe(true);
    expect([...gate.passedStages].sort()).toEqual(['browser_check', 'contract_check', 'review', 'run', 'test']);
    expect(stages(events)).toEqual(['run', 'contract_check', 'browser_check', 'test', 'review']);
    expect(commands).toEqual([['./gradlew', 'test']]);
    expect(gate.checks.map((check) => `${check.stage}:${check.name}:${check.ok}`)).toEqual([
      'browser_check:api /orders:true',
      'test:unit:true',
      'review:protected-paths:true',
    ]);
  });

  it('선언한 테스트를 돌리기 전에 그 서비스의 보고서 자리를 한 번 비운다. 예전 보고서가 이번 게이트의 근거로 모이지 않게 한다 (#756)', async () => {
    const base = withWorkflow({
      tests: [
        { name: 'unit', service: 'api', command: ['./gradlew', 'test'], maxAttempts: 1 },
        { name: 'slice', service: 'api', command: ['./gradlew', 'test', '--tests', '*Slice*'], maxAttempts: 1 },
      ],
    });
    const target = {
      ...base,
      managed: base.managed.map(([name, spec]) => [name, name === 'api' ? { ...spec, includes: ['shared'] } : spec]),
    } as LoadedProject;
    const { gate, workspace, commands, cleared, sequence } = await setup(target);
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');

    expect(await gate.check()).toEqual({ kind: 'pass' });
    expect(cleared).toEqual([clearTestReportsCommand(['/workspace/shared'])]);
    expect(commands.map((command) => command.join(' ')).sort()).toEqual(['./gradlew test', './gradlew test --tests *Slice*']);
    // 비우기가 테스트보다 먼저다
    expect(sequence[0]).toBe('clear');
  });

  it('실패한 테스트는 선언한 횟수만큼 다시 돌리고, 출력 끝부분을 모델에게 돌려준다', async () => {
    const target = withWorkflow({ tests: [{ name: 'unit', service: 'api', command: ['./gradlew', 'test'], maxAttempts: 2 }] });
    const { gate, workspace, commands } = await setup(target, {
      exec: () => ({ exitCode: 1, stdout: 'OrderTest > memo FAILED', stderr: 'expected memo' }),
    });
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');

    const outcome = await gate.check();
    expect(outcome.kind).toBe('retry');
    expect(commands).toHaveLength(2);
    expect(gate.passedStages.has('test')).toBe(false);
    expect(gate.verified).toBe(false);
    expect(outcome.kind === 'retry' && outcome.feedback).toContain('[test] unit (시도 2회)');
    expect(outcome.kind === 'retry' && outcome.feedback).toContain('OrderTest > memo FAILED');
  });

  describe('실패한 시험의 변경 전 기준 라벨(이슈 #1435)', () => {
    const FAILED = { exitCode: 1, stdout: 'OrderTest > memo FAILED', stderr: 'expected memo' };
    const ok = (files: BaselineSnapshot = { kind: 'ok', files: [] }): BaselineSource & { loads: number } => {
      const source = { loads: 0, load: async () => (source.loads++, files) };
      return source;
    };
    const unit = () => withWorkflow({ tests: [{ name: 'unit', service: 'api', command: ['./gradlew', 'test'], maxAttempts: 2 }] });
    const marked = (exitCode: number): ExecResult => ({ exitCode, stdout: `${BASELINE_READY_MARK}\nfrom baseline`, stderr: '' });

    async function failWith(options: Parameters<typeof setup>[1]) {
      const target = unit();
      const made = await setup(target, { exec: () => FAILED, ...options });
      await made.workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
      const outcome = await made.gate.check();
      return { ...made, outcome, feedback: outcome.kind === 'retry' ? outcome.feedback : '' };
    }

    it('변경 전에도 실패하면 그 라벨이 피드백에 붙는다', async () => {
      const { feedback, baselineRuns } = await failWith({ baseline: ok(), baselineExec: () => marked(1) });
      expect(feedback).toContain('변경 전 기준: 변경 전에도 실패');
      expect(feedback).toContain('OrderTest > memo FAILED');
      // 같은 시험은 한 검사 안에서 한 번만 변경 전에 돌린다(재시도 두 번째 시도는 캐시)
      expect(baselineRuns).toEqual([['./gradlew', 'test']]);
    });

    it('변경 전에는 통과했으면 이번 변경으로 실패라고 붙는다', async () => {
      const { feedback } = await failWith({ baseline: ok(), baselineExec: () => marked(0) });
      expect(feedback).toContain('변경 전 기준: 이번 변경으로 실패');
      expect(feedback).not.toContain('변경 전에도 실패');
    });

    it('기준이 없으면 모름이다(변경 전부터 실패로 추정하지 않는다)', async () => {
      const { feedback, baselineRuns } = await failWith({});
      expect(feedback).toContain('변경 전 기준: 변경 전 결과 모름');
      expect(feedback).not.toContain('변경 전에도 실패');
      expect(baselineRuns).toEqual([]);
    });

    it('변경 전 나무를 못 만들거나 시험이 돌았다는 표시가 없거나 실행이 실패하면 모름이다', async () => {
      const cases: Array<[string, Parameters<typeof setup>[1]]> = [
        ['기준을 못 읽음', { baseline: { load: async () => ({ kind: 'unknown', reason: 'untracked-changes' }) } }],
        ['기준을 읽다 던짐', { baseline: { load: async () => Promise.reject(new Error('git 실패')) } }],
        ['표시 없음(복사 실패)', { baseline: ok(), baselineExec: () => ({ exitCode: 71, stdout: '', stderr: 'cp 실패' }) }],
        ['표시를 흉내 낸 중간 출력', { baseline: ok(), baselineExec: () => ({ exitCode: 1, stdout: `먼저 나온 글\n${BASELINE_READY_MARK}\n`, stderr: '' }) }],
        ['명령을 찾지 못함(127)', { baseline: ok(), baselineExec: () => marked(127) }],
        ['변경 전 실행이 시간 초과', { baseline: ok(), baselineExec: () => Promise.reject(new SandboxError('시간 초과')) }],
      ];
      for (const [name, options] of cases) {
        const { feedback } = await failWith(options);
        expect(feedback, name).toContain('변경 전 기준: 변경 전 결과 모름');
        expect(feedback, name).not.toContain('변경 전에도 실패');
        expect(feedback, name).not.toContain('이번 변경으로 실패');
      }
    });

    it('통과한 시험은 변경 전 기준을 읽지도 돌리지도 않는다', async () => {
      const baseline = ok();
      const { gate, workspace, baselineRuns } = await setup(unit(), { baseline });
      await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
      expect(await gate.check()).toEqual({ kind: 'pass' });
      expect(baseline.loads).toBe(0);
      expect(baselineRuns).toEqual([]);
    });

    it('라벨은 판정을 바꾸지 않는다: 어떤 라벨이든 같은 결과·시도 횟수·시험 실행 횟수·검사 목록이다', async () => {
      const variants: Array<Parameters<typeof setup>[1]> = [
        {},
        { baseline: ok(), baselineExec: () => marked(1) },
        { baseline: ok(), baselineExec: () => marked(0) },
        { baseline: ok(), baselineExec: () => marked(127) },
        { baseline: ok(), baselineExec: () => Promise.reject(new Error('깨짐')) },
        { baseline: { load: async () => Promise.reject(new Error('깨짐')) } },
      ];
      const results = [];
      for (const options of variants) {
        const { outcome, gate, commands } = await failWith(options);
        results.push({
          kind: outcome.kind,
          attempts: gate.attempts,
          testRuns: commands.length,
          verified: gate.verified,
          passed: [...gate.passedStages],
          checks: gate.checks.map((check) => ({ stage: check.stage, name: check.name, ok: check.ok, attempts: check.attempts })),
        });
      }
      expect(results[0]).toMatchObject({ kind: 'retry', testRuns: 2, verified: false });
      for (const result of results) expect(result).toEqual(results[0]);
    });
  });

  it('테스트 중 서비스가 메모리 한도를 넘어 종료되면 코드 문제로 보지 않고 되살린 뒤 다음 시도에서 통과한다(트러블슈팅 116)', async () => {
    const target = withWorkflow({ tests: [{ name: 'unit', service: 'api', command: ['./gradlew', 'test'], maxAttempts: 2 }] });
    const sandbox = fakeSandbox(target, [true]);
    let execCalls = 0;
    sandbox.exec = async (_service, command) => {
      if (isClearReports(command)) return { exitCode: 0, stdout: '', stderr: '' };
      execCalls += 1;
      return execCalls === 1 ? { exitCode: 1, stdout: '', stderr: '' } : { exitCode: 0, stdout: '', stderr: '' };
    };
    sandbox.stats = async (): Promise<ServiceUsage[]> =>
      execCalls === 1 ? [{ service: 'api', state: 'exited', oomKilled: true, memoryLimitBytes: 2 * 1024 ** 3, exitCode: 1 }] : [];
    const workspace = new Workspace(target.root);
    const gate = await VerificationGate.create({
      project: target,
      sandbox,
      workspace,
      allowBreaking: false,
      maxVerifyAttempts: 3,
      fetcher: async () => ORDERS_CONTRACT,
      pageFetcher: async () => ({ status: 200, text: '<h1>주문 목록</h1>' }),
      onEvent: () => {},
    });
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');

    const outcome = await gate.check();
    expect(outcome).toEqual({ kind: 'pass' });
    expect(execCalls).toBe(2);
    // 첫 번째는 바뀐 파일 때문에 게이트가 거치는 평소 재시작(run 단계), 두 번째가 OOM을 보고 되살린 것
    expect(sandbox.restarts).toEqual(['api', 'api']);
  });

  it('메모리 한도 초과가 재시도에서도 이어지면 환경 문제라고 알리고(코드 문제라고 말하지 않는다) 되살리려 한 사실을 남긴다', async () => {
    const target = withWorkflow({ tests: [{ name: 'unit', service: 'api', command: ['./gradlew', 'test'], maxAttempts: 2 }] });
    const sandbox = fakeSandbox(target, [true]);
    sandbox.exec = async () => ({ exitCode: 1, stdout: '', stderr: '' });
    sandbox.stats = async (): Promise<ServiceUsage[]> => [{ service: 'api', state: 'exited', oomKilled: true, memoryLimitBytes: 2 * 1024 ** 3, exitCode: 1 }];
    const workspace = new Workspace(target.root);
    const gate = await VerificationGate.create({
      project: target,
      sandbox,
      workspace,
      allowBreaking: false,
      maxVerifyAttempts: 3,
      fetcher: async () => ORDERS_CONTRACT,
      pageFetcher: async () => ({ status: 200, text: '<h1>주문 목록</h1>' }),
      onEvent: () => {},
    });
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');

    const outcome = await gate.check();
    expect(outcome.kind).toBe('retry');
    expect(outcome.kind === 'retry' && outcome.feedback).toContain('환경 문제');
    expect(outcome.kind === 'retry' && outcome.feedback).toContain('메모리 한도 (2.00GiB)를 넘어');
    expect(outcome.kind === 'retry' && outcome.feedback).toContain('코드 문제가 아닐 수 있습니다');
    // 평소 재시작(run 단계) 1번 + 두 시도 각각의 OOM 복구 재시작 2번
    expect(sandbox.restarts).toEqual(['api', 'api', 'api']);
  });

  it('화면 응답에 기대 문구가 없으면 통과시키지 않는다', async () => {
    const target = withWorkflow({ pageChecks: [{ service: 'api', path: '/orders', mode: 'http', expectStatus: 200, expectText: '주문 목록', allowConsoleErrors: false, noHorizontalScroll: false }] });
    const { gate, workspace } = await setup(target, { page: async () => ({ status: 200, text: '<h1>Error</h1>' }) });
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');

    const outcome = await gate.check();
    expect(outcome.kind === 'retry' && outcome.feedback).toContain("응답 본문에 '주문 목록'가 없습니다");
  });

  it('expectAllText는 모두 있어야 통과하고, 빠진 문구만 알린다', async () => {
    const target = withWorkflow({
      pageChecks: [{ service: 'api', path: '/orders', mode: 'http', expectStatus: 200, expectAllText: ['김민수', '이영희', '박철수'], allowConsoleErrors: false, noHorizontalScroll: false }],
    });

    const passing = await setup(target, { page: async () => ({ status: 200, text: '<td>김민수</td><td>이영희</td><td>박철수</td>' }) });
    await passing.workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
    expect(await passing.gate.check()).toEqual({ kind: 'pass' });

    // E4 첫 묶음의 실패: 한 사람만 보이고 나머지가 없다. 값 하나만 보는 확인은 이것을 통과시켰다
    const failing = await setup(target, { page: async () => ({ status: 200, text: '<td>김민수</td><td>박도윤</td>' }) });
    await failing.workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
    const outcome = await failing.gate.check();
    expect(outcome.kind === 'retry' && outcome.feedback).toContain("화면에 '이영희', '박철수'가 없습니다");
  });

  it('expectAnyText는 하나라도 있으면 통과하고, 어느 것도 없으면 문구를 알린다', async () => {
    const target = withWorkflow({
      pageChecks: [{ service: 'api', path: '/dashboard', mode: 'http', expectStatus: 200, expectAnyText: ['45000', '45,000'], allowConsoleErrors: false, noHorizontalScroll: false }],
    });

    const passing = await setup(target, { page: async () => ({ status: 200, text: '<p>총매출 45,000원</p>' }) });
    await passing.workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
    expect(await passing.gate.check()).toEqual({ kind: 'pass' });

    const failing = await setup(target, { page: async () => ({ status: 200, text: '<p>총매출 없음</p>' }) });
    await failing.workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
    const outcome = await failing.gate.check();
    expect(outcome.kind === 'retry' && outcome.feedback).toContain("화면에 '45000', '45,000' 중 어느 것도 없습니다");
  });

  it('browser 모드에서도 expectAnyText를 렌더링된 글자에 대해 확인한다', async () => {
    const target = withWorkflow({
      pageChecks: [{ service: 'api', path: '/dashboard', mode: 'browser', expectStatus: 200, expectAnyText: ['45000', '45,000'], allowConsoleErrors: false, noHorizontalScroll: false }],
    });
    const workspace = new Workspace(target.root);
    const gate = await VerificationGate.create({
      project: target,
      sandbox: fakeSandbox(target, [true]),
      workspace,
      allowBreaking: false,
      maxVerifyAttempts: 3,
      fetcher: async () => ORDERS_CONTRACT,
      browserRunner: async () => ({
        status: 200,
        text: '총매출 45,000원',
        pageErrors: [],
        consoleErrors: [],
        failedRequests: [],
        mediaErrors: [], blockedRequests: [],
        horizontalOverflowPx: 0,
        steps: [],
      }),
      onEvent: () => {},
    });
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');

    expect(await gate.check()).toEqual({ kind: 'pass' });
  });

  it('browser 모드는 렌더링 결과의 문구·스크립트 예외·console.error·가로 넘침을 모두 실패 사유로 돌려준다', async () => {
    const target = withWorkflow({
      pageChecks: [
        { service: 'api', path: '/orders', mode: 'browser', expectStatus: 200, expectText: '주문 목록', viewport: { width: 390, height: 844 }, allowConsoleErrors: false, noHorizontalScroll: true },
      ],
    });
    const sandbox = fakeSandbox(target, [true]);
    const workspace = new Workspace(target.root);
    const seen: Array<{ url: string; viewport?: { width: number; height: number } }> = [];
    const gate = await VerificationGate.create({
      project: target,
      sandbox,
      workspace,
      allowBreaking: false,
      maxVerifyAttempts: 3,
      fetcher: async () => ORDERS_CONTRACT,
      pageFetcher: async () => {
        throw new Error('browser 모드에서 HTTP 확인을 쓰면 안 된다');
      },
      browserRunner: async (url, options) => {
        seen.push({ url, viewport: options.viewport });
        return {
          status: 200,
          text: '로딩',
          pageErrors: ['window.missing is undefined'],
          consoleErrors: ['hydration failed'],
          failedRequests: ['404 http://127.0.0.1:1/_next/static/chunk.js'],
          mediaErrors: ['video MEDIA_ERR_SRC_NOT_SUPPORTED http://127.0.0.1:1/media/master.m3u8'],
          blockedRequests: [],
          horizontalOverflowPx: 510,
          steps: [],
        };
      },
      onEvent: () => {},
    });
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');

    const outcome = await gate.check();
    expect(seen).toEqual([{ url: 'http://127.0.0.1:1/orders', viewport: { width: 390, height: 844 } }]);
    expect(outcome.kind).toBe('retry');
    const feedback = outcome.kind === 'retry' ? outcome.feedback : '';
    expect(feedback).toContain('[browser_check] api /orders (browser 390x844)');
    for (const reason of [
      "렌더링된 화면에 '주문 목록'가 없습니다",
      '스크립트 예외: window.missing is undefined',
      'console.error: hydration failed',
      '실패한 요청: 404 http://127.0.0.1:1/_next/static/chunk.js',
      '미디어 오류: video MEDIA_ERR_SRC_NOT_SUPPORTED http://127.0.0.1:1/media/master.m3u8',
      '가로로 510px 넘칩니다',
    ]) {
      expect(feedback).toContain(reason);
    }
    expect(gate.passedStages.has('browser_check')).toBe(false);
  });

  it('allowConsoleErrors를 켜면 미디어 오류가 있어도 실패시키지 않는다', async () => {
    const target = withWorkflow({
      pageChecks: [{ service: 'api', path: '/shorts', mode: 'browser', expectStatus: 200, expectText: '숏폼', allowConsoleErrors: true, noHorizontalScroll: false }],
    });
    const workspace = new Workspace(target.root);
    const gate = await VerificationGate.create({
      project: target,
      sandbox: fakeSandbox(target, [true]),
      workspace,
      allowBreaking: false,
      maxVerifyAttempts: 3,
      fetcher: async () => ORDERS_CONTRACT,
      browserRunner: async () => ({
        status: 200,
        text: '숏폼',
        pageErrors: [],
        consoleErrors: [],
        failedRequests: ['404 http://127.0.0.1:1/api/v1/shorts/1/media/master.m3u8'],
        mediaErrors: ['video MEDIA_ERR_SRC_NOT_SUPPORTED http://127.0.0.1:1/api/v1/shorts/1/media/master.m3u8'],
        blockedRequests: [],
        horizontalOverflowPx: 0,
        steps: [],
      }),
      onEvent: () => {},
    });
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');

    expect(await gate.check()).toEqual({ kind: 'pass' });
  });

  it('browser 모드는 steps를 러너에 그대로 넘기고 검사 이름에 단계 수를 넣는다', async () => {
    const target = withWorkflow({
      pageChecks: [
        {
          service: 'api',
          path: '/orders',
          mode: 'browser',
          expectStatus: 200,
          viewport: { width: 390, height: 844 },
          steps: [{ click: '#go' }, { fill: { selector: '#q', text: '김토스' } }],
          allowConsoleErrors: false,
          noHorizontalScroll: false,
        },
      ],
    });
    const sandbox = fakeSandbox(target, [true]);
    const workspace = new Workspace(target.root);
    const seen: Array<BrowserPageOptions['steps']> = [];
    const gate = await VerificationGate.create({
      project: target,
      sandbox,
      workspace,
      allowBreaking: false,
      maxVerifyAttempts: 3,
      fetcher: async () => ORDERS_CONTRACT,
      browserRunner: async (_url, options) => {
        seen.push(options.steps);
        return { status: 200, text: '주문 목록', pageErrors: [], consoleErrors: [], failedRequests: [], mediaErrors: [], blockedRequests: [], horizontalOverflowPx: 0, steps: [] };
      },
      onEvent: () => {},
    });
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');

    expect(await gate.check()).toEqual({ kind: 'pass' });
    expect(seen).toEqual([[{ click: '#go' }, { fill: { selector: '#q', text: '김토스' } }]]);
    expect(gate.checks.filter((check) => check.stage === 'browser_check').map((check) => check.name)).toEqual(['api /orders (browser 390x844, 단계 2개)']);
  });

  it('브라우저를 띄울 수 없으면 화면 확인을 통과시키지 않는다', async () => {
    const target = withWorkflow({
      pageChecks: [{ service: 'api', path: '/', mode: 'browser', expectStatus: 200, allowConsoleErrors: false, noHorizontalScroll: false }],
    });
    const { gate, workspace } = await setup(target);
    // setup은 기본 러너를 쓰지 않도록 browserRunner를 넘기지 않으므로, 여기서만 실패하는 러너로 바꾼다
    Object.assign(gate, {});
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
    const failing = await VerificationGate.create({
      project: target,
      sandbox: fakeSandbox(target, [true]),
      workspace,
      allowBreaking: false,
      maxVerifyAttempts: 3,
      fetcher: async () => ORDERS_CONTRACT,
      browserRunner: async () => {
        throw new Error('헤드리스 브라우저를 실행할 수 없습니다: executable not found');
      },
      onEvent: () => {},
    });
    const outcome = await failing.check();
    expect(outcome.kind === 'retry' && outcome.feedback).toContain('헤드리스 브라우저를 실행할 수 없습니다');
    expect(failing.passedStages.has('browser_check')).toBe(false);
  });

  it('fallbackProbe가 있으면 헤드리스 브라우저를 못 띄워도 그 자리로 HTTP 확인을 대신하고, 응답을 받으면 통과시킨다(fix/frontend-backend-url)', async () => {
    const target = withWorkflow({
      pageChecks: [
        {
          service: 'api',
          path: '/',
          mode: 'browser',
          expectStatus: 200,
          allowConsoleErrors: false,
          noHorizontalScroll: false,
          fallbackProbe: { service: 'api', path: '/actuator/health' },
        },
      ],
    });
    const probed: string[] = [];
    const { gate, workspace } = await setup(target, {
      browser: async () => {
        throw new BrowserUnavailableError('executable not found');
      },
      page: async (url) => {
        probed.push(url);
        return { status: 503, text: '' };
      },
    });
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');

    expect(await gate.check()).toEqual({ kind: 'pass' });
    expect(probed).toEqual(['http://127.0.0.1:1/actuator/health']);
    const check = gate.checks.find((entry) => entry.stage === 'browser_check')!;
    expect(check.ok).toBe(true);
    expect(check.detail).toContain('헤드리스 브라우저를 쓸 수 없어');
    expect(check.detail).toContain('응답 503');
  });

  describe('expectInViewport (ADR-161)', () => {
    const viewportCheck = (extra: Record<string, unknown> = {}) =>
      withWorkflow({
        pageChecks: [
          { service: 'api', path: '/', mode: 'browser', expectStatus: 200, allowConsoleErrors: false, noHorizontalScroll: false, expectInViewport: ['바로 주문', '주문하려면 로그인하세요'], ...extra },
        ],
      });
    const runner =
      (viewportTexts: BrowserPageResult['viewportTexts'], seen?: Array<readonly string[] | undefined>): BrowserRunner =>
      async (_url, options) => {
        seen?.push(options.viewportTexts);
        return {
          status: 200,
          text: '바로 주문 주문하려면 로그인하세요',
          pageErrors: [],
          consoleErrors: [],
          failedRequests: [],
          mediaErrors: [],
          blockedRequests: [],
          horizontalOverflowPx: 0,
          ...(viewportTexts ? { viewportTexts } : {}),
          steps: [],
        };
      };

    it('모두 보이면 통과하고, 적은 글자를 브라우저 러너에 넘긴다', async () => {
      const seen: Array<readonly string[] | undefined> = [];
      const { gate, workspace } = await setup(viewportCheck(), {
        browser: runner({ width: 1280, height: 720, findings: [{ text: '바로 주문', visible: true }, { text: '주문하려면 로그인하세요', visible: true }] }, seen),
      });
      await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
      expect(await gate.check()).toEqual({ kind: 'pass' });
      expect(seen).toEqual([['바로 주문', '주문하려면 로그인하세요']]);
    });

    it('안쪽 영역에 잘린 글자와 창 아래로 넘친 글자를 구체적인 사유로 실패시킨다', async () => {
      const { gate, workspace } = await setup(viewportCheck(), {
        browser: runner({
          width: 1280,
          height: 720,
          findings: [
            { text: '바로 주문', visible: false, problem: { kind: 'clipped', side: 'bottom', px: 38, by: 'div.shorts-scroller' } },
            { text: '주문하려면 로그인하세요', visible: false, problem: { kind: 'below', px: 12 } },
          ],
        }),
      });
      await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
      const outcome = await gate.check();
      const feedback = outcome.kind === 'retry' ? outcome.feedback : '';
      expect(feedback).toContain("'바로 주문'이 첫 화면에 다 보이지 않습니다 — div.shorts-scroller 안에서 아래로 38px 잘렸습니다(창 1280x720)");
      expect(feedback).toContain("'주문하려면 로그인하세요'이 첫 화면에 다 보이지 않습니다 — 창 아래로 12px 넘칩니다(창 1280x720)");
    });

    it('다른 요소에 덮인 글자와, 창이 스크롤된 채로 잰 경우를 사유로 알린다', async () => {
      const { gate, workspace } = await setup(viewportCheck(), {
        browser: runner({
          width: 1280,
          height: 720,
          findings: [
            { text: '바로 주문', visible: false, problem: { kind: 'covered', by: 'div.overlay' } },
            { text: '주문하려면 로그인하세요', visible: false, problem: { kind: 'scrolled', px: 300 } },
          ],
        }),
      });
      await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
      const outcome = await gate.check();
      const feedback = outcome.kind === 'retry' ? outcome.feedback : '';
      expect(feedback).toContain("'바로 주문'이 첫 화면에 다 보이지 않습니다 — div.overlay에 덮여 있습니다(창 1280x720)");
      expect(feedback).toContain('잴 때 창이 300px 스크롤돼 있어 첫 화면이 아닙니다');
    });

    it('화면에 없음과 숨겨짐을 구분해 알린다', async () => {
      const { gate, workspace } = await setup(viewportCheck(), {
        browser: runner({
          width: 390,
          height: 844,
          findings: [{ text: '바로 주문', visible: false, problem: { kind: 'absent' } }, { text: '주문하려면 로그인하세요', visible: false, problem: { kind: 'hidden' } }],
        }),
      });
      await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
      const outcome = await gate.check();
      const feedback = outcome.kind === 'retry' ? outcome.feedback : '';
      expect(feedback).toContain('화면에 없습니다(창 390x844)');
      expect(feedback).toContain('숨겨져 있습니다(display:none·visibility:hidden, 투명하거나 크기가 거의 없음)(창 390x844)');
    });

    it('러너가 재지 못했으면 통과시키지 않는다', async () => {
      const { gate, workspace } = await setup(viewportCheck(), { browser: runner(undefined) });
      await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
      const outcome = await gate.check();
      expect(outcome.kind === 'retry' && outcome.feedback).toContain('첫 화면에 보이는지 재지 못했습니다');
    });

    it('브라우저를 못 띄워 fallbackProbe로 대신하면 이 단언을 확인하지 못했다고 남긴다', async () => {
      const { gate, workspace } = await setup(viewportCheck({ fallbackProbe: { service: 'api', path: '/health' } }), {
        browser: async () => {
          throw new BrowserUnavailableError('executable not found');
        },
      });
      await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
      expect(await gate.check()).toEqual({ kind: 'pass' });
      const check = gate.checks.find((entry) => entry.stage === 'browser_check')!;
      expect(check.detail).toContain('expectInViewport');
      expect(check.detail).toContain('확인하지 못했습니다');
    });

    it('통과하면 잰 글자와 창 크기, 본 것과 오류 건수가 근거로 남는다(#601)', async () => {
      const { gate, workspace } = await setup(viewportCheck({ expectText: '바로 주문' }), {
        browser: runner({ width: 1280, height: 720, findings: [{ text: '바로 주문', visible: true }, { text: '주문하려면 로그인하세요', visible: true }] }),
      });
      await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
      expect(await gate.check()).toEqual({ kind: 'pass' });
      const check = gate.checks.find((entry) => entry.stage === 'browser_check')!;
      expect(check.evidence).toEqual([
        'HTTP 200 (기대 200)',
        "'바로 주문' 화면에 있음",
        "첫 화면에 온전히 보임 (창 1280x720): '바로 주문', '주문하려면 로그인하세요'",
        '스크립트 예외 0건 · console.error 0건 · 실패한 요청 0건 · 미디어 오류 0건',
      ]);
      // 통과 근거는 실패 사유 자리(detail)에 섞지 않는다 — 모델 피드백은 detail만 읽는다
      expect(check.detail).toBeUndefined();
    });

    it('fallbackProbe로 대신한 통과는 화면을 열지 않았다고 근거에 적는다', async () => {
      const { gate, workspace } = await setup(viewportCheck({ fallbackProbe: { service: 'api', path: '/health' } }), {
        browser: async () => {
          throw new BrowserUnavailableError('executable not found');
        },
      });
      await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
      expect(await gate.check()).toEqual({ kind: 'pass' });
      const check = gate.checks.find((entry) => entry.stage === 'browser_check')!;
      expect(check.evidence).toEqual(['헤드리스 브라우저 없이 api/health의 HTTP 응답(200)만 확인했습니다 — 화면은 열지 않았습니다']);
    });
  });

  describe('통과한 확인의 근거 (#601)', () => {
    const page = (extra: Record<string, unknown> = {}) => ({ service: 'api', path: '/', mode: 'browser', expectStatus: 200, allowConsoleErrors: false, noHorizontalScroll: false, ...extra });
    const rendered = (extra: Partial<BrowserPageResult> = {}): BrowserPageResult => ({
      status: 200,
      text: '주문 목록',
      pageErrors: [],
      consoleErrors: [],
      failedRequests: [],
      mediaErrors: [],
      blockedRequests: [],
      horizontalOverflowPx: 0,
      steps: [],
      ...extra,
    });

    it('허용한 콘솔 오류·실패한 요청은 0건이라고 적지 않고 건수와 허용했다는 사실을 적는다', async () => {
      const { gate, workspace } = await setup(withWorkflow({ pageChecks: [page({ allowConsoleErrors: true })] as never }), {
        browser: async () => rendered({ consoleErrors: ['boom', 'again'], failedRequests: ['404 /api/x'] }),
      });
      await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
      expect(await gate.check()).toEqual({ kind: 'pass' });
      expect(gate.checks.find((entry) => entry.stage === 'browser_check')!.evidence).toContain(
        '스크립트 예외 0건 — console.error 2건 · 실패한 요청 1건 · 미디어 오류 0건은 실패로 보지 않았습니다(allowConsoleErrors)',
      );
    });

    it('같은 화면을 다른 기대값으로 두 번 확인해도 둘 다 돌고, 이름과 근거가 서로 구별된다(트러블슈팅 120)', async () => {
      const target = withWorkflow({ pageChecks: [page({ expectText: '주문 목록' }), page({ expectText: '합계' }), page({ expectText: '주문 목록' })] as never });
      let opened = 0;
      const { gate, workspace } = await setup(target, {
        browser: async () => {
          opened += 1;
          return rendered({ text: '주문 목록 합계' });
        },
      });
      await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
      // 고치기 전에는 여기서 "task id가 중복됩니다"로 던졌다
      expect(await gate.check()).toEqual({ kind: 'pass' });
      expect(opened).toBe(3);
      const checks = gate.checks.filter((entry) => entry.stage === 'browser_check');
      expect(checks.map((entry) => entry.name)).toEqual(['api / (browser)', 'api / (browser) #2', 'api / (browser) #3']);
      expect(checks[0]!.evidence).toContain("'주문 목록' 화면에 있음");
      expect(checks[0]!.evidence).not.toContain("'합계' 화면에 있음");
      expect(checks[1]!.evidence).toContain("'합계' 화면에 있음");
      expect(checks[1]!.evidence).not.toContain("'주문 목록' 화면에 있음");
    });

    it('이름이 같은 확인 중 하나만 실패하면 그 확인만 실패로 남고 사유에 번호가 붙은 이름이 나온다', async () => {
      const target = withWorkflow({ pageChecks: [page({ expectText: '주문 목록' }), page({ expectText: '없는 문구' })] as never });
      const { gate, workspace } = await setup(target, { browser: async () => rendered() });
      await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
      const outcome = await gate.check();
      expect(outcome.kind).toBe('retry');
      expect(outcome.kind === 'retry' && outcome.feedback).toContain('api / (browser) #2');
      const checks = gate.checks.filter((entry) => entry.stage === 'browser_check');
      expect(checks.map((entry) => [entry.name, entry.ok])).toEqual([['api / (browser)', true], ['api / (browser) #2', false]]);
    });

    it('실패한 확인에는 근거를 붙이지 않고, 통과한 확인의 근거는 모델 피드백에 싣지 않는다', async () => {
      const target = withWorkflow({ pageChecks: [page({ expectText: '주문 목록' }), page({ path: '/missing', expectText: '없는 문구' })] as never });
      const { gate, workspace } = await setup(target, { browser: async () => rendered() });
      await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
      const outcome = await gate.check();
      expect(outcome.kind).toBe('retry');
      const feedback = outcome.kind === 'retry' ? outcome.feedback : '';
      expect(feedback).toContain("'없는 문구'가 없습니다");
      expect(feedback).not.toContain('화면에 있음');
      expect(feedback).not.toContain('스크립트 예외 0건');
      const [passed, failed] = gate.checks.filter((entry) => entry.stage === 'browser_check');
      expect(passed!.evidence).toContain("'주문 목록' 화면에 있음");
      expect(failed!.ok).toBe(false);
      expect(failed!.evidence).toBeUndefined();
    });

    it('http 확인은 자바스크립트를 실행하지 않았다고 근거에 적는다', async () => {
      const target = withWorkflow({ pageChecks: [{ service: 'api', path: '/', mode: 'http', expectStatus: 200, expectText: '주문 목록', allowConsoleErrors: false, noHorizontalScroll: false }] });
      const { gate, workspace } = await setup(target);
      await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
      expect(await gate.check()).toEqual({ kind: 'pass' });
      expect(gate.checks.find((entry) => entry.stage === 'browser_check')!.evidence).toEqual([
        'HTTP 200 (기대 200)',
        "'주문 목록' 응답 본문에 있음",
        'HTTP 확인이라 자바스크립트를 실행하지 않았습니다 — 화면에 그려졌는지, 콘솔 오류·실패한 요청은 보지 않았습니다',
      ]);
    });

    it('테스트는 어디서 무슨 명령을 돌렸는지와 걸린 시간을 남긴다', async () => {
      const target = withWorkflow({ tests: [{ name: 'unit', service: 'api', command: ['./gradlew', 'test'], maxAttempts: 1 }] });
      const { gate, workspace } = await setup(target);
      await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
      expect(await gate.check()).toEqual({ kind: 'pass' });
      const evidence = gate.checks.find((entry) => entry.stage === 'test')!.evidence!;
      expect(evidence[0]).toBe('api에서 `./gradlew test` 종료 코드 0');
      expect(evidence[1]).toMatch(/^걸린 시간 \d+\.\d초$/);
    });

    it('근거를 만들다 실패해도 통과 판정은 그대로다', async () => {
      // 러너가 형식에 맞지 않는 결과를 돌려줘도(steps 없음) 이미 내려진 판정을 근거 때문에 뒤집지 않는다
      const { gate, workspace } = await setup(withWorkflow({ pageChecks: [page({ steps: [{ click: '주문' }] })] as never }), {
        browser: async () => ({ ...rendered(), steps: undefined }) as never,
      });
      await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
      expect(await gate.check()).toEqual({ kind: 'pass' });
      expect(gate.checks.find((entry) => entry.stage === 'browser_check')!.evidence).toBeUndefined();
    });
  });

  it('fallbackProbe도 연결하지 못하면(연결 거부 등) 화면 확인을 실패시킨다(fix/frontend-backend-url)', async () => {
    const target = withWorkflow({
      pageChecks: [{ service: 'api', path: '/', mode: 'browser', expectStatus: 200, allowConsoleErrors: false, noHorizontalScroll: false, fallbackProbe: { service: 'api', path: '/actuator/health' } }],
    });
    const { gate, workspace } = await setup(target, {
      browser: async () => {
        throw new BrowserUnavailableError('executable not found');
      },
      page: async () => {
        throw new Error('connect ECONNREFUSED 127.0.0.1:1');
      },
    });
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');

    const outcome = await gate.check();
    expect(outcome.kind).toBe('retry');
    expect(outcome.kind === 'retry' && outcome.feedback).toContain('연결하지 못했습니다');
    expect(gate.passedStages.has('browser_check')).toBe(false);
  });

  it('fallbackProbe 경로가 서비스 밖 호스트로 풀리면 요청하지 않고 화면 확인을 실패시킨다(#1187)', async () => {
    for (const path of ['/\\example.com/', '/\t/example.com/']) {
      const target = withWorkflow({
        pageChecks: [{ service: 'api', path: '/', mode: 'browser', expectStatus: 200, allowConsoleErrors: false, noHorizontalScroll: false, fallbackProbe: { service: 'api', path } }],
      });
      const probed: string[] = [];
      const { gate, workspace } = await setup(target, {
        browser: async () => {
          throw new BrowserUnavailableError('executable not found');
        },
        page: async (url) => {
          probed.push(url);
          return { status: 200, text: '' };
        },
      });
      await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');

      const outcome = await gate.check();
      expect(probed).toEqual([]);
      expect(outcome.kind).toBe('retry');
      expect(outcome.kind === 'retry' && outcome.feedback).toContain('서비스 밖');
      expect(gate.passedStages.has('browser_check')).toBe(false);
    }
  });

  it('도구 게이트를 거치지 않고 바뀐 보호 경로도 리뷰 단계에서 막는다', async () => {
    const target = withWorkflow({ protectedPaths: ['api/src'] });
    const { gate, workspace } = await setup(target);
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');

    const outcome = await gate.check();
    expect(outcome.kind).toBe('retry');
    expect(gate.passedStages.has('review')).toBe(false);
    expect(outcome.kind === 'retry' && outcome.feedback).toContain('보호 경로');
  });

  it('서비스가 뜨지 않으면 그 위에서 테스트를 돌리지 않는다', async () => {
    const target = withWorkflow({ tests: [{ name: 'unit', service: 'api', command: ['./gradlew', 'test'], maxAttempts: 1 }] });
    const { gate, workspace, commands } = await setup(target, { restarts: [false] });
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');

    expect((await gate.check()).kind).toBe('retry');
    expect(commands).toEqual([]);
    expect(gate.passedStages.size).toBe(0);
  });

  it('바뀐 파일이 없으면 검증 없이 통과하되 체크포인트 대상으로 표시하지 않는다', async () => {
    const { gate, events } = await setup(withWorkflow({}));
    expect(await gate.check()).toEqual({ kind: 'pass' });
    expect(gate.verified).toBe(false);
    expect(stages(events)).toEqual([]);
  });

  it('필수 단계를 실행할 수단이 없으면 완료로 인정하지 않는다', async () => {
    // 스키마를 거치지 않은 설정. 게이트가 마지막에 한 번 더 막는지 확인한다
    const target = withWorkflow({ required: ['plan', 'implement', 'test', 'checkpoint'] });
    const { gate, workspace } = await setup(target);
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');

    const outcome = await gate.check();
    expect(outcome).toEqual({ kind: 'exhausted', summary: '워크플로 필수 단계가 실행되지 않아 완료로 인정하지 않습니다: test' });
    expect(gate.verified).toBe(false);
  });

  it('승격이 준 재시도 예산만큼 게이트를 더 돌리고, 다 쓰면 exhausted가 된다', async () => {
    const target = withWorkflow({});
    // 재시작이 계속 실패해 게이트가 매번 실패한다(기본 상한 3)
    const { gate, workspace } = await setup(target, { restarts: Array.from({ length: 10 }, () => false) });
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');

    expect(await gate.check()).toMatchObject({ kind: 'retry' });
    expect(await gate.check()).toMatchObject({ kind: 'retry' });
    expect(await gate.check()).toMatchObject({ kind: 'exhausted' });
    expect(gate.attempts).toBe(3);

    // 승격이 예산 2를 주면 "지금까지 3 + 2"까지 다시 시도할 수 있다(남은 횟수에 더하는 게 아니다)
    expect(gate.grantRetryBudget(2)).toBe(true);
    expect(await gate.check()).toMatchObject({ kind: 'retry' });
    expect(await gate.check()).toMatchObject({ kind: 'exhausted' });
    expect(gate.attempts).toBe(5);
  });

  it('예산이 0이거나 이미 남아 있으면 상한을 늘리지 않는다', async () => {
    const target = withWorkflow({});
    const { gate, workspace } = await setup(target, { restarts: Array.from({ length: 10 }, () => false) });
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');

    expect(await gate.check()).toMatchObject({ kind: 'retry' });
    // 예산 0은 상한을 늘리지 않는다. 다만 아직 남은 횟수가 있으면 다음 시도는 가능하다고 알린다
    expect(gate.grantRetryBudget(0)).toBe(true);
    expect(await gate.check()).toMatchObject({ kind: 'retry' });
    expect(await gate.check()).toMatchObject({ kind: 'exhausted' });
    // 상한을 다 쓴 뒤 예산 0이면 다음 시도가 불가능하다
    expect(gate.grantRetryBudget(0)).toBe(false);
    expect(await gate.check()).toMatchObject({ kind: 'exhausted' });
  });

  it('화면 확인 단계 스크린샷을 저장해 steps[].artifact로 남기고 프레임을 전달한다', async () => {
    const target = withWorkflow({
      pageChecks: [{ service: 'api', path: '/orders', mode: 'browser', expectStatus: 200, expectText: '주문 목록', viewport: { width: 390, height: 844 }, allowConsoleErrors: false, noHorizontalScroll: false }],
    });
    const workspace = new Workspace(target.root);
    const saved: Array<{ name: string; contentType: string }> = [];
    const gate = await VerificationGate.create({
      project: target,
      sandbox: fakeSandbox(target, [true]),
      workspace,
      allowBreaking: false,
      maxVerifyAttempts: 3,
      fetcher: async () => ORDERS_CONTRACT,
      browserRunner: async (_url, options) => {
        // 저장할 곳이 있으면 게이트가 capture를 켠다
        expect(options.capture).toBe(true);
        return {
          status: 200,
          text: '주문 목록',
          pageErrors: [],
          consoleErrors: [],
          failedRequests: [],
          mediaErrors: [], blockedRequests: [],
          horizontalOverflowPx: 0,
          steps: [
            { label: 'open /orders', ok: true, screenshot: Buffer.from([1]) },
            { label: 'click #go', ok: true, screenshot: Buffer.from([2]) },
          ],
        };
      },
      saveArtifact: async ({ name, contentType }) => {
        saved.push({ name, contentType });
        return `artifact-${saved.length}`;
      },
      onEvent: () => {},
    });
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');

    expect(await gate.check()).toEqual({ kind: 'pass' });
    expect(gate.checks.find((entry) => entry.stage === 'browser_check')?.steps).toEqual([
      { label: 'open /orders', ok: true, artifact: 'artifact-1' },
      { label: 'click #go', ok: true, artifact: 'artifact-2' },
    ]);
    expect(saved.map((entry) => entry.contentType)).toEqual(['image/png', 'image/png']);
  });

  it('스크린샷 저장이 실패해도 화면 확인 결과는 바뀌지 않는다', async () => {
    const target = withWorkflow({
      pageChecks: [{ service: 'api', path: '/orders', mode: 'browser', expectStatus: 200, expectText: '주문 목록', allowConsoleErrors: false, noHorizontalScroll: false }],
    });
    const workspace = new Workspace(target.root);
    const gate = await VerificationGate.create({
      project: target,
      sandbox: fakeSandbox(target, [true]),
      workspace,
      allowBreaking: false,
      maxVerifyAttempts: 3,
      fetcher: async () => ORDERS_CONTRACT,
      browserRunner: async () => ({
        status: 200,
        text: '주문 목록',
        pageErrors: [],
        consoleErrors: [],
        failedRequests: [],
        mediaErrors: [], blockedRequests: [],
        horizontalOverflowPx: 0,
        steps: [
          { label: 'open /orders', ok: true, screenshot: Buffer.from([1]) },
          { label: 'click #go', ok: true, screenshot: Buffer.from([2]) },
        ],
      }),
      saveArtifact: async () => {
        throw new Error('디스크가 꽉 찼습니다');
      },
      onEvent: () => {},
    });
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');

    expect(await gate.check()).toEqual({ kind: 'pass' });
    const check = gate.checks.find((entry) => entry.stage === 'browser_check');
    expect(check?.ok).toBe(true);
    expect(check?.steps?.map((step) => step.label)).toEqual(['open /orders', 'click #go']);
    expect(check?.steps?.every((step) => step.artifact === undefined)).toBe(true);
  });

  it('실패한 단계의 스크린샷도 저장해 실패 결과에 남긴다', async () => {
    const target = withWorkflow({
      pageChecks: [{ service: 'api', path: '/orders', mode: 'browser', expectStatus: 200, allowConsoleErrors: false, noHorizontalScroll: false }],
    });
    const workspace = new Workspace(target.root);
    const saved: string[] = [];
    const gate = await VerificationGate.create({
      project: target,
      sandbox: fakeSandbox(target, [true]),
      workspace,
      allowBreaking: false,
      maxVerifyAttempts: 3,
      fetcher: async () => ORDERS_CONTRACT,
      browserRunner: async () => {
        throw new StepFailedError('2번째 단계 실패 (click #missing): timeout', [
          { label: 'open /orders', ok: true, screenshot: Buffer.from([1]) },
          { label: 'click #missing', ok: false, detail: 'timeout', screenshot: Buffer.from([2]) },
        ]);
      },
      saveArtifact: async () => `artifact-${saved.push('saved')}`,
      onEvent: () => {},
    });
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');

    const outcome = await gate.check();
    expect(outcome.kind).toBe('retry');
    const check = gate.checks.find((entry) => entry.stage === 'browser_check');
    expect(check?.ok).toBe(false);
    expect(check?.detail).toContain('2번째 단계 실패');
    expect(check?.steps).toEqual([
      { label: 'open /orders', ok: true, artifact: 'artifact-1' },
      { label: 'click #missing', ok: false, detail: 'timeout', artifact: 'artifact-2' },
    ]);
  });
});

describe('VerificationGate 출처 제한', () => {
  const browserPage = (extra: Partial<WorkflowPageCheck> = {}): WorkflowPageCheck => ({
    service: 'api',
    path: '/orders',
    mode: 'browser',
    expectStatus: 200,
    allowConsoleErrors: false,
    noHorizontalScroll: false,
    ...extra,
  });

  async function originGate(target: LoadedProject, result: BrowserPageResult) {
    const workspace = new Workspace(target.root);
    const gate = await VerificationGate.create({
      project: target,
      sandbox: fakeSandbox(target, [true]),
      workspace,
      allowBreaking: false,
      maxVerifyAttempts: 2,
      fetcher: async () => ORDERS_CONTRACT,
      browserRunner: async () => result,
      onEvent: () => {},
    });
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
    return gate;
  }

  it('화면 확인에 세션 서비스 출처를 넘기고, 막은 요청을 detail에 남긴다', async () => {
    const target = withWorkflow({ pageChecks: [browserPage()] });
    const workspace = new Workspace(target.root);
    let origins: string[] | undefined;
    const gate = await VerificationGate.create({
      project: target,
      sandbox: fakeSandbox(target, [true]),
      workspace,
      allowBreaking: false,
      maxVerifyAttempts: 2,
      fetcher: async () => ORDERS_CONTRACT,
      browserRunner: async (_url, options) => {
        origins = options.allowedOrigins;
        return { status: 200, text: '주문 목록', pageErrors: [], consoleErrors: [], failedRequests: [], mediaErrors: [], blockedRequests: ['http://evil.example/x'], horizontalOverflowPx: 0, steps: [] };
      },
      onEvent: () => {},
    });
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');

    expect(await gate.check()).toEqual({ kind: 'pass' });
    // fakeSandbox는 서비스마다 http://127.0.0.1:1을 돌려준다
    expect(origins).toEqual(['http://127.0.0.1:1']);
    const check = gate.checks.find((entry) => entry.stage === 'browser_check');
    expect(check?.ok).toBe(true);
    expect(check?.detail).toBe('다른 출처 요청 1건을 막았습니다');
  });

  it('실패 사유에 막은 요청 수를 덧붙인다', async () => {
    const target = withWorkflow({ pageChecks: [browserPage({ expectText: '없는 문구' })] });
    const gate = await originGate(target, {
      status: 200,
      text: '주문 목록',
      pageErrors: [],
      consoleErrors: [],
      failedRequests: [],
      mediaErrors: [], blockedRequests: ['http://evil.example/a', 'http://evil.example/b'],
      horizontalOverflowPx: 0,
      steps: [],
    });

    const outcome = await gate.check();
    expect(outcome.kind).toBe('retry');
    expect(outcome.kind === 'retry' && outcome.feedback).toContain("렌더링된 화면에 '없는 문구'가 없습니다");
    expect(outcome.kind === 'retry' && outcome.feedback).toContain('다른 출처 요청 2건을 막았습니다');
    const check = gate.checks.find((entry) => entry.stage === 'browser_check');
    expect(check?.detail).toContain("렌더링된 화면에 '없는 문구'가 없습니다");
    expect(check?.detail).toContain('다른 출처 요청 2건을 막았습니다');
  });
});

describe('VerificationGate 동시 요청 확인', () => {
  const check = (over: Partial<WorkflowConcurrencyCheck> = {}): WorkflowConcurrencyCheck => ({
    name: 'stock',
    service: 'api',
    method: 'POST',
    path: '/api/products/1/orders',
    concurrent: 10,
    expect: { successCount: { exactly: 1 }, then: { method: 'GET', path: '/api/products/1', jsonPath: '$.stock', equals: 0 } },
    ...over,
  });

  async function concurrencyGate(target: LoadedProject, requestService: ServiceRequest) {
    const workspace = new Workspace(target.root);
    const gate = await VerificationGate.create({
      project: target,
      sandbox: fakeSandbox(target, [true]),
      workspace,
      allowBreaking: false,
      maxVerifyAttempts: 3,
      fetcher: async () => ORDERS_CONTRACT,
      requestService,
      onEvent: () => {},
    });
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
    return gate;
  }

  it('선언한 동시 요청을 한 번에 보내고, 성공 건수·상태 분포·then 값을 남긴다', async () => {
    const target = withWorkflow({ concurrencyChecks: [check()] });
    const calls: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    let posts = 0;
    const gate = await concurrencyGate(target, async (url, init) => {
      calls.push(`${init.method} ${new URL(url).pathname}`);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      if (init.method === 'POST') {
        posts += 1;
        return { status: posts === 1 ? 201 : 409, text: '' };
      }
      return { status: 200, text: JSON.stringify({ stock: 0 }) };
    });

    expect(await gate.check()).toEqual({ kind: 'pass' });
    // 10개를 실제로 동시에 보냈다
    expect(maxInFlight).toBe(10);
    expect(calls.filter((call) => call === 'POST /api/products/1/orders')).toHaveLength(10);
    expect(calls).toContain('GET /api/products/1');
    const result = gate.checks.find((entry) => entry.stage === 'concurrency_check');
    expect(result?.ok).toBe(true);
    expect(result?.detail).toContain('성공 1/10 (기대: 정확히 1)');
    expect(result?.detail).toContain('상태 201:1, 409:9');
    expect(result?.detail).toContain('$.stock = 0');
    expect(gate.passedStages.has('concurrency_check')).toBe(true);
  });

  it('성공 건수나 then 값이 기대와 다르면 실패로 알린다', async () => {
    const target = withWorkflow({ concurrencyChecks: [check()] });
    let posts = 0;
    const gate = await concurrencyGate(target, async (_url, init) => {
      if (init.method === 'POST') {
        posts += 1;
        return { status: posts <= 3 ? 201 : 409, text: '' };
      }
      return { status: 200, text: JSON.stringify({ stock: 1 }) };
    });

    const outcome = await gate.check();
    expect(outcome.kind).toBe('retry');
    expect(outcome.kind === 'retry' && outcome.feedback).toContain('성공 3/10 (기대: 정확히 1)');
    expect(outcome.kind === 'retry' && outcome.feedback).toContain('$.stock 값이 1 (기대: 0)');
    expect(gate.passedStages.has('concurrency_check')).toBe(false);
  });

  it('세션 서비스 출처 밖 경로는 요청하지 않고 거부한다', async () => {
    const target = withWorkflow({ concurrencyChecks: [check({ path: '//evil.example/x' })] });
    let called = 0;
    const gate = await concurrencyGate(target, async () => {
      called += 1;
      return { status: 200, text: '{}' };
    });

    const outcome = await gate.check();
    expect(called).toBe(0);
    expect(outcome.kind === 'retry' && outcome.feedback).toContain('path must stay on the service host');
  });

  it('요청이 타임아웃으로 실패하면 그대로 게이트 실패로 알린다', async () => {
    const target = withWorkflow({ concurrencyChecks: [check({ expect: { allStatusIn: [200, 201, 409] } })] });
    const gate = await concurrencyGate(target, async () => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    });

    const outcome = await gate.check();
    expect(outcome.kind).toBe('retry');
    expect(outcome.kind === 'retry' && outcome.feedback).toMatch(/timeout/i);
    expect(gate.passedStages.has('concurrency_check')).toBe(false);
  });
});

describe('VerificationGate 속성 시험(알림)', () => {
  const OPENAPI = {
    openapi: '3.0.0',
    paths: {
      '/pets/{id}': {
        get: {
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer', minimum: 1, maximum: 1000 } }],
          responses: { '200': { content: { 'application/json': { schema: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } } } } } },
        },
        post: { responses: { '200': { description: 'ok' } } },
      },
      '/secure': { get: { security: [{ key: [] }], responses: { '200': { description: 'ok' } } } },
    },
  };

  let server: Server | undefined;
  const seen: string[] = [];

  async function serve(handler: (path: string) => { status: number; body: string }): Promise<string> {
    seen.length = 0;
    server = createServer((request, response) => {
      seen.push(`${request.method} ${request.url}`);
      const url = request.url ?? '/';
      const reply = url === '/v3/api-docs' ? { status: 200, body: JSON.stringify(OPENAPI) } : handler(url);
      response.writeHead(reply.status, { 'content-type': 'application/json' });
      response.end(reply.body);
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  afterEach(async () => {
    const closing = server;
    server = undefined;
    await new Promise<void>((resolve) => (closing ? closing.close(() => resolve()) : resolve()));
  });

  function propertyProject(propertyChecks: Record<string, unknown> | undefined): LoadedProject {
    return {
      ...project,
      managed: project.managed.map(([name, service]) =>
        name === 'api' ? [name, { ...service, contract: { extract: '/v3/api-docs', ...(propertyChecks ? { propertyChecks } : {}) } }] : [name, service],
      ),
    } as LoadedProject;
  }

  async function propertyGate(target: LoadedProject, url: string) {
    const workspace = new Workspace(target.root);
    const sandbox = { ...fakeSandbox(target, [true]), endpoint: async (service: string) => ({ service, containerPort: 8080, url }) };
    const gate = await VerificationGate.create({ project: target, sandbox, workspace, allowBreaking: false, maxVerifyAttempts: 3, fetcher: async () => ORDERS_CONTRACT, onEvent: () => {} });
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
    return gate;
  }

  it('켜면 실제 로컬 서버의 5xx와 응답 형 위반을 알림으로 남기고 판정은 통과로 둔다', async () => {
    const url = await serve((path) => (Number(path.split('/')[2]) % 2 === 0 ? { status: 500, body: 'boom' } : { status: 200, body: JSON.stringify({ name: 7 }) }));
    const gate = await propertyGate(propertyProject({ enabled: true, seed: 11 }), url);

    expect(await gate.check()).toEqual({ kind: 'pass' });
    const note = gate.checks.find((entry) => entry.name === 'property-check: api');
    expect(note).toMatchObject({ stage: 'contract_check', ok: true });
    expect(note?.detail).toContain('통과·실패 판정에 영향 없음');
    expect(note?.detail).toMatch(/\$\.name: string이어야 하는데 number입니다|5xx 응답/);
    expect(note?.detail).toContain('건너뜀 1개 연산(이유): 보안 요구(인증) 1');
    // 상태를 바꾸는 메서드는 보내지 않는다
    expect(seen.filter((entry) => !entry.startsWith('GET '))).toEqual([]);
    expect(seen.some((entry) => entry.startsWith('GET /secure'))).toBe(false);
  });

  it('같은 시드면 같은 요청을 보낸다', async () => {
    const url = await serve(() => ({ status: 200, body: JSON.stringify({ name: 'ok' }) }));
    await (await propertyGate(propertyProject({ enabled: true, seed: 5 }), url)).check();
    const first = seen.filter((entry) => entry.startsWith('GET /pets'));
    const url2 = await serve(() => ({ status: 200, body: JSON.stringify({ name: 'ok' }) }));
    await (await propertyGate(propertyProject({ enabled: true, seed: 5 }), url2)).check();
    expect(seen.filter((entry) => entry.startsWith('GET /pets'))).toEqual(first);
    expect(first.length).toBeGreaterThan(0);
  });

  it('요청 수 상한에 걸리면 보지 못한 것을 알림에 적는다', async () => {
    const url = await serve(() => ({ status: 200, body: JSON.stringify({ name: 'ok' }) }));
    const gate = await propertyGate(propertyProject({ enabled: true, maxRequests: 1 }), url);
    await gate.check();
    expect(seen.filter((entry) => entry.startsWith('GET /pets'))).toHaveLength(1);
    expect(gate.checks.find((entry) => entry.name === 'property-check: api')?.detail).toContain('끝까지 보지 못함(상한): 요청 수 상한 1건');
  });

  it('꺼져 있거나 선언이 없으면 문서도 요청하지 않는다', async () => {
    const url = await serve(() => ({ status: 500, body: 'boom' }));
    for (const target of [propertyProject(undefined), propertyProject({ enabled: false })]) {
      const gate = await propertyGate(target, url);
      expect(await gate.check()).toEqual({ kind: 'pass' });
      expect(gate.checks.some((entry) => entry.name.startsWith('property-check'))).toBe(false);
    }
    expect(seen).toEqual([]);
  });
});

describe('VerificationGate 로드 시간 예산', () => {
  const browserPage = (extra: Partial<WorkflowPageCheck> = {}): WorkflowPageCheck => ({
    service: 'api',
    path: '/orders',
    mode: 'browser',
    expectStatus: 200,
    allowConsoleErrors: false,
    noHorizontalScroll: false,
    ...extra,
  });

  async function loadGate(target: LoadedProject, result: Partial<BrowserPageResult>) {
    const workspace = new Workspace(target.root);
    let measure: boolean | undefined;
    const gate = await VerificationGate.create({
      project: target,
      sandbox: fakeSandbox(target, [true]),
      workspace,
      allowBreaking: false,
      maxVerifyAttempts: 3,
      fetcher: async () => ORDERS_CONTRACT,
      browserRunner: async (_url, options) => {
        measure = options.measureLoad;
        return { status: 200, text: '주문 목록', pageErrors: [], consoleErrors: [], failedRequests: [], mediaErrors: [], blockedRequests: [], horizontalOverflowPx: 0, steps: [], ...result };
      },
      onEvent: () => {},
    });
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
    return { gate, measure: () => measure };
  }

  it('예산을 넘으면 실패로 알리고, 잰 값을 metrics에 남긴다', async () => {
    const over = await loadGate(withWorkflow({ pageChecks: [browserPage({ maxLoadMs: 2000 })] }), { loadMs: 2340 });
    const outcome = await over.gate.check();
    // 게이트는 로드 시간을 재도록 러너에 요청한다
    expect(over.measure()).toBe(true);
    expect(outcome.kind === 'retry' && outcome.feedback).toContain('로드 2,340ms (예산 2,000ms)');
    expect(over.gate.passedStages.has('browser_check')).toBe(false);

    const noBudget = await loadGate(withWorkflow({ pageChecks: [browserPage()] }), { loadMs: 1500 });
    expect(await noBudget.gate.check()).toEqual({ kind: 'pass' });
    expect(noBudget.gate.checks.find((entry) => entry.stage === 'browser_check')?.metrics).toEqual({ loadMs: 1500 });
  });

  it('예산 안이면 통과하고 metrics.loadMs를 남긴다', async () => {
    const { gate } = await loadGate(withWorkflow({ pageChecks: [browserPage({ maxLoadMs: 3000 })] }), { loadMs: 2340 });
    expect(await gate.check()).toEqual({ kind: 'pass' });
    expect(gate.checks.find((entry) => entry.stage === 'browser_check')?.metrics).toEqual({ loadMs: 2340 });
  });

  it('예산을 적었는데 재지 못하면 통과로 보지 않는다', async () => {
    const { gate } = await loadGate(withWorkflow({ pageChecks: [browserPage({ maxLoadMs: 2000 })] }), {});
    const outcome = await gate.check();
    expect(outcome.kind === 'retry' && outcome.feedback).toContain('로드 시간을 재지 못했습니다 (예산 2,000ms)');
  });
});

describe('VerificationGate api 값 확인', () => {
  const pageCheck = (extra: Partial<WorkflowPageCheck> = {}): WorkflowPageCheck => ({
    service: 'api',
    path: '/orders',
    mode: 'http',
    expectStatus: 200,
    allowConsoleErrors: false,
    noHorizontalScroll: false,
    expectFromApi: { service: 'api', path: '/api/orders', jsonPath: '$[0].customerName' },
    ...extra,
  });

  /** api 경로는 JSON을, 페이지 경로는 HTML을 돌려주는 fetcher. fakeSandbox의 서비스 주소는 http://127.0.0.1:1이다 */
  function routingFetcher(routes: Record<string, { status: number; text: string }>): PageFetcher {
    return async (url) => {
      const route = routes[new URL(url).pathname];
      if (!route) throw new Error(`예상하지 못한 요청: ${url}`);
      return route;
    };
  }

  async function apiGate(target: LoadedProject, pageFetcher: PageFetcher, browserResult?: BrowserPageResult) {
    const workspace = new Workspace(target.root);
    const gate = await VerificationGate.create({
      project: target,
      sandbox: fakeSandbox(target, [true]),
      workspace,
      allowBreaking: false,
      maxVerifyAttempts: 3,
      fetcher: async () => ORDERS_CONTRACT,
      pageFetcher,
      ...(browserResult ? { browserRunner: async () => browserResult } : {}),
      onEvent: () => {},
    });
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
    return gate;
  }

  const failFeedback = (outcome: Awaited<ReturnType<VerificationGate['check']>>) => (outcome.kind === 'retry' ? outcome.feedback : '');

  it('api에서 꺼낸 값이 화면 글자에 있으면 통과한다', async () => {
    const target = withWorkflow({ pageChecks: [pageCheck()] });
    const gate = await apiGate(
      target,
      routingFetcher({
        '/api/orders': { status: 200, text: JSON.stringify([{ customerName: '홍길동' }]) },
        '/orders': { status: 200, text: '<table><tr><td>홍길동</td></tr></table>' },
      }),
    );

    expect(await gate.check()).toEqual({ kind: 'pass' });
    expect(gate.checks.find((entry) => entry.stage === 'browser_check')?.ok).toBe(true);
  });

  it('화면이 다른 필드 이름을 읽으면 값이 없음을 구체적으로 알린다', async () => {
    const target = withWorkflow({ pageChecks: [pageCheck()] });
    const gate = await apiGate(
      target,
      routingFetcher({
        '/api/orders': { status: 200, text: JSON.stringify([{ customerName: '홍길동' }]) },
        '/orders': { status: 200, text: '<td>이름 없음</td>' },
      }),
    );

    const outcome = await gate.check();
    expect(failFeedback(outcome)).toContain("api의 $[0].customerName 값 '홍길동'이 /orders 화면에 없습니다 — 화면이 다른 필드 이름을 읽고 있을 수 있습니다");
    expect(gate.passedStages.has('browser_check')).toBe(false);
  });

  it('api 상태가 2xx가 아니면 상태 코드를 알리고 화면을 열지 않는다', async () => {
    const target = withWorkflow({ pageChecks: [pageCheck()] });
    // 페이지 경로를 주지 않아, api가 실패하면 페이지를 부르지 않는 것까지 확인한다
    const gate = await apiGate(target, routingFetcher({ '/api/orders': { status: 500, text: 'boom' } }));

    const outcome = await gate.check();
    expect(failFeedback(outcome)).toContain('api GET /api/orders가 HTTP 500을 돌려줬습니다');
  });

  it('api 응답에 값이 없으면 응답 앞부분과 함께 알린다', async () => {
    const target = withWorkflow({ pageChecks: [pageCheck()] });
    const body = JSON.stringify({ items: [] });
    const gate = await apiGate(target, routingFetcher({ '/api/orders': { status: 200, text: body } }));

    const outcome = await gate.check();
    expect(failFeedback(outcome)).toContain('api 응답에 $[0].customerName이 없습니다. 응답 앞부분: ');
    expect(failFeedback(outcome)).toContain(body);
  });

  it('응답 앞부분은 가린 뒤에 잘라 200자 경계에 걸친 시크릿의 앞부분도 남기지 않는다 (#751)', async () => {
    const target = withWorkflow({ pageChecks: [pageCheck()] });
    const workspace = new Workspace(target.root);
    const sandbox = fakeSandbox(target, [true]);
    sandbox.redact = (text) => text.replaceAll('s3cr3t-value', '[가림]');
    const prefix = '{"items":[],"token":"';
    const body = `${prefix}${'x'.repeat(200 - prefix.length - 4)}s3cr3t-value"}`;
    const gate = await VerificationGate.create({
      project: target,
      sandbox,
      workspace,
      allowBreaking: false,
      maxVerifyAttempts: 3,
      fetcher: async () => ORDERS_CONTRACT,
      pageFetcher: routingFetcher({ '/api/orders': { status: 200, text: body } }),
      onEvent: () => {},
    });
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');

    const feedback = failFeedback(await gate.check());
    expect(feedback).toContain('응답 앞부분: ');
    expect(feedback).not.toContain('xs3cr');
  });

  it('가리킨 값이 배열·객체·빈 문자열이면 확인 설정 오류로 알린다', async () => {
    const withValue = async (value: unknown, jsonPath: string) => {
      const target = withWorkflow({ pageChecks: [pageCheck({ expectFromApi: { service: 'api', path: '/api/orders', jsonPath } })] });
      const gate = await apiGate(target, routingFetcher({ '/api/orders': { status: 200, text: JSON.stringify(value) } }));
      return failFeedback(await gate.check());
    };

    expect(await withValue({ statusCounts: [1, 2] }, '$.statusCounts')).toContain('$.statusCounts는 배열입니다. 화면에 그려질 문자열·숫자 값을 가리키세요');
    expect(await withValue({ shippingNote: { text: 'x' } }, '$.shippingNote')).toContain('$.shippingNote는 객체입니다. 화면에 그려질 문자열·숫자 값을 가리키세요');
    expect(await withValue({ customerName: '   ' }, '$.customerName')).toContain('$.customerName 값이 빈 문자열입니다. 화면에 그려질 문자열·숫자 값을 가리키세요');
  });

  it('숫자 값은 원문과 천 단위 구분으로 그린 화면을 둘 다 인정한다', async () => {
    const target = withWorkflow({ pageChecks: [pageCheck({ expectFromApi: { service: 'api', path: '/api/orders/summary', jsonPath: '$.totalRevenue' } })] });
    const gate = await apiGate(
      target,
      routingFetcher({
        '/api/orders/summary': { status: 200, text: JSON.stringify({ totalRevenue: 45000 }) },
        '/orders': { status: 200, text: '<p>총매출 45,000원</p>' },
      }),
    );

    expect(await gate.check()).toEqual({ kind: 'pass' });
  });

  it('browser 모드에서도 렌더링된 글자에 같은 확인을 한다', async () => {
    const target = withWorkflow({ pageChecks: [pageCheck({ mode: 'browser' })] });
    const rendered = { status: 200, text: '주문 목록\n홍길동', pageErrors: [], consoleErrors: [], failedRequests: [], mediaErrors: [], blockedRequests: [], horizontalOverflowPx: 0, steps: [] };
    const passing = await apiGate(target, routingFetcher({ '/api/orders': { status: 200, text: JSON.stringify([{ customerName: '홍길동' }]) } }), rendered);
    expect(await passing.check()).toEqual({ kind: 'pass' });

    const failing = await apiGate(target, routingFetcher({ '/api/orders': { status: 200, text: JSON.stringify([{ customerName: '홍길동' }]) } }), { ...rendered, text: '주문 목록' });
    expect(failFeedback(await failing.check())).toContain("api의 $[0].customerName 값 '홍길동'이 /orders 화면에 없습니다");
  });
});

describe('자동 페이지 확인: 실행 중 바뀐 sample 값 (ADR-159)', () => {
  function nextjs(target: LoadedProject, workflow: Partial<WorkflowSpec>): LoadedProject {
    return {
      ...target,
      spec: { ...target.spec, workflow },
      managed: [...target.managed, ['web', { source: 'managed', template: 'nextjs', path: 'web', port: 3000, preview: 'browser' }]],
    } as unknown as LoadedProject;
  }
  function auto(over: Partial<NonNullable<WorkflowSpec['autoPageChecks']>> = {}): NonNullable<WorkflowSpec['autoPageChecks']> {
    return { service: 'web', mode: 'http', expectStatus: 200, maxPages: 5, ...over };
  }
  /** 실행 중 에이전트가 studio.yaml을 고친 상태. 다시 읽으면 시작 때의 설정 위에 workflow 일부가 바뀌어 있다 */
  function edited(target: LoadedProject, workflow: Partial<WorkflowSpec>): () => Promise<LoadedProject> {
    return async () => ({ ...target, spec: { ...target.spec, workflow: { ...target.spec.workflow, ...workflow } } }) as LoadedProject;
  }
  const page = 'export default function Page() { return null; }\n';
  /** id 1만 데이터가 없는 앱: /orders/1은 404, 나머지는 통과 */
  const ordersApp =
    (requested: string[]): PageFetcher =>
    async (url) => {
      requested.push(url);
      return url.endsWith('/orders/1') ? { status: 404, text: 'Not Found' } : { status: 200, text: '주문 상세' };
    };

  it('실행 중 sampleParams가 들어오면 다음 검증은 추정한 id 대신 그 값으로 열어 통과한다', async () => {
    const target = nextjs(project, { autoPageChecks: auto() });
    const requested: string[] = [];
    let current = target;
    const { gate, workspace } = await setup(target, { page: ordersApp(requested), reload: async () => current });
    await workspace.write('web/app/orders/[id]/page.tsx', page);

    expect((await gate.check()).kind).toBe('retry');
    expect(requested.filter((url) => url.includes('/orders/'))).toEqual([expect.stringMatching(/\/orders\/1$/)]);
    expect(gate.checks.find((c) => c.name === 'web /orders/1 (자동, id 추정)')!.ok).toBe(false);

    // 에이전트가 안내대로 studio.yaml에 sampleParams를 넣었다
    current = await edited(target, { autoPageChecks: auto({ sampleParams: { id: '7' } }) })();
    requested.length = 0;
    expect(await gate.check()).toEqual({ kind: 'pass' });
    expect(requested.filter((url) => url.includes('/orders/'))).toEqual([expect.stringMatching(/\/orders\/7$/)]);
    expect(gate.checks.find((c) => c.name === 'web /orders/7 (자동)')!.ok).toBe(true);
    expect(gate.checks.find((c) => c.name === 'web studio.yaml (자동, 건너뜀)')!.detail).toContain('sampleParams(id=7)를 이번 실행에서 바로 반영했습니다');
  });

  it('sampleParams로 연 화면은 추정이 아니라 엄격하게 판정하고, 사유가 어느 값으로 열었는지 말한다', async () => {
    const target = nextjs(project, { autoPageChecks: auto() });
    const { gate, workspace } = await setup(target, {
      page: async () => ({ status: 404, text: 'Not Found' }),
      reload: edited(target, { autoPageChecks: auto({ sampleParams: { id: '999001' } }) }),
    });
    await workspace.write('web/app/orders/[id]/page.tsx', page);

    expect((await gate.check()).kind).toBe('retry');
    const check = gate.checks.find((c) => c.name === 'web /orders/999001 (자동)')!;
    expect(check.ok).toBe(false);
    expect(check.detail).toContain('HTTP 404 (기대 200)');
    expect(check.detail).toContain('sampleParams로 알려 준 값(id=999001)');
    expect(check.detail).not.toContain('추정한 id');
  });

  it('browser 모드에서도 sampleParams로 연 화면이 데이터 요청 404로 실패하면 같은 안내를 붙인다', async () => {
    const target = nextjs(project, { autoPageChecks: auto({ mode: 'browser' }) });
    const { gate, workspace } = await setup(target, {
      browser: async (url) => ({
        status: 200,
        text: '방송',
        pageErrors: [],
        consoleErrors: [],
        failedRequests: url.endsWith('/live/999001') ? ['404 http://127.0.0.1:1/api/v1/live/broadcasts/999001/playback'] : [],
        mediaErrors: [],
        blockedRequests: [],
        horizontalOverflowPx: 0,
        steps: [],
      }),
      reload: edited(target, { autoPageChecks: auto({ mode: 'browser', sampleParams: { id: '999001' } }) }),
    });
    await workspace.write('web/app/live/[id]/page.tsx', page);

    expect((await gate.check()).kind).toBe('retry');
    const check = gate.checks.find((c) => c.name === 'web /live/999001 (자동)')!;
    expect(check.detail).toContain('실패한 요청: 404');
    expect(check.detail).toContain('sampleParams로 알려 준 값(id=999001)');
  });

  it('실행 중에 넣은 값이 선언한 pageChecks와 같은 경로가 돼도 자동 확인을 건너뛰지 않는다(느슨한 선언으로 바꿔치기하지 못한다)', async () => {
    // 선언한 /orders/7은 기대 상태를 500으로 적어 둔(자동 확인보다 느슨한) 확인이다. 자동 확인은 200을 기대한다
    const target = nextjs(project, { autoPageChecks: auto(), pageChecks: [{ service: 'web', path: '/orders/7', mode: 'http', expectStatus: 500 }] as WorkflowSpec['pageChecks'] });
    let current = target;
    const { gate, workspace } = await setup(target, {
      page: async (url) => (url.includes('/orders/') ? { status: 500, text: 'Internal Server Error' } : { status: 200, text: 'ok' }),
      reload: async () => current,
    });
    await workspace.write('web/app/orders/[id]/page.tsx', page);
    current = await edited(target, { autoPageChecks: auto({ sampleParams: { id: '7' } }) })();

    const outcome = await gate.check();

    // 자동 확인이 /orders/7을 직접 열어 500을 실패로 본다. "이미 선언돼 있다"로 건너뛰면 느슨한 선언만 남아 통과했을 것이다
    expect(outcome.kind).toBe('retry');
    expect(gate.checks.find((c) => c.name === 'web /orders/7 (자동)')).toMatchObject({ ok: false });
    expect(gate.checks.some((c) => (c.detail ?? '').includes('두 번 열지 않았습니다'))).toBe(false);
  });

  it('값이 같은 자리의 고정 경로 폴더 이름과 같으면 반영하지 않는다(그 화면이 대신 열려 동적 화면 확인이 사라진다)', async () => {
    const target = nextjs(project, { autoPageChecks: auto() });
    const requested: string[] = [];
    const { gate, workspace } = await setup(target, {
      page: ordersApp(requested),
      reload: edited(target, { autoPageChecks: auto({ sampleParams: { id: 'new' } }) }),
    });
    // 고정 경로 /orders/new는 이번 실행에서 바뀐 파일이 아니어도 디스크에 있으면 라우터가 먼저 받는다
    await mkdir(path.join(workspace.root, 'web/app/orders/(forms)/new'), { recursive: true });
    await writeFile(path.join(workspace.root, 'web/app/orders/(forms)/new/page.tsx'), page);
    await workspace.write('web/app/orders/[id]/page.tsx', page);

    expect((await gate.check()).kind).toBe('retry');
    // 값을 반영하지 않았으므로 시작 때처럼 추정한 id로 연다. /orders/new는 열지 않는다
    expect(requested.filter((url) => url.includes('/orders/'))).toEqual([expect.stringMatching(/\/orders\/1$/)]);
    const note = gate.checks.find((c) => c.name === 'web studio.yaml (자동, 건너뜀)')!.detail!;
    expect(note).toContain('sampleParams.id=new은(는) 반영하지 않았습니다');
    expect(note).toContain('web/app/orders/(forms)/new');
    expect(gate.checks.some((c) => (c.detail ?? '').includes('이번 실행에서 바로 반영했습니다'))).toBe(false);
  });

  it('고정 경로가 다른 그룹 가지에 있거나 링크·public 파일이어도 같은 주소면 값을 반영하지 않는다', async () => {
    for (const shadow of ['group', 'symlink', 'public'] as const) {
      const target = nextjs(project, { autoPageChecks: auto() });
      const requested: string[] = [];
      const { gate, workspace } = await setup(target, {
        page: ordersApp(requested),
        reload: edited(target, { autoPageChecks: auto({ sampleParams: { id: 'new' } }) }),
      });
      if (shadow === 'group') {
        await mkdir(path.join(workspace.root, 'web/app/(admin)/orders/new'), { recursive: true });
        await workspace.write('web/app/(shop)/orders/[id]/page.tsx', page);
      } else {
        await workspace.write('web/app/orders/[id]/page.tsx', page);
        if (shadow === 'symlink') {
          await mkdir(path.join(workspace.root, 'web/elsewhere'), { recursive: true });
          await symlink(path.join(workspace.root, 'web/elsewhere'), path.join(workspace.root, 'web/app/orders/new'));
        } else {
          await mkdir(path.join(workspace.root, 'web/public/orders'), { recursive: true });
          await writeFile(path.join(workspace.root, 'web/public/orders/new'), 'static');
        }
      }

      expect((await gate.check()).kind, shadow).toBe('retry');
      expect(requested.filter((url) => url.includes('/orders/')), shadow).toEqual([expect.stringMatching(/\/orders\/1$/)]);
      expect(gate.checks.find((c) => c.name === 'web studio.yaml (자동, 건너뜀)')!.detail, shadow).toContain('sampleParams.id=new은(는) 반영하지 않았습니다');
    }
  });

  it('값이 경로 이름순을 바꿔도 시작 때의 값이었다면 열었을 화면은 maxPages 밖으로 밀려나지 않는다', async () => {
    // 시작 때: /m, /z 중 이름순 첫 번째인 /m만 연다. 실행 중 id=a가 들어오면 /a가 앞서지만 /m도 그대로 연다
    const target = nextjs(project, { autoPageChecks: auto({ maxPages: 1, followImports: false, sampleParams: { id: 'z' } }) });
    const requested: string[] = [];
    const { gate, workspace } = await setup(target, {
      page: async (url) => {
        requested.push(new URL(url).pathname);
        return { status: 200, text: '화면' };
      },
      reload: edited(target, { autoPageChecks: auto({ maxPages: 1, followImports: false, sampleParams: { id: 'a' } }) }),
    });
    await workspace.write('web/app/m/page.tsx', page);
    await workspace.write('web/app/[id]/page.tsx', page);

    expect(await gate.check()).toEqual({ kind: 'pass' });
    expect(requested.filter((pathname) => pathname === '/a' || pathname === '/m').sort()).toEqual(['/a', '/m']);
    expect(gate.checks.find((c) => c.name === 'web /m (자동)')!.ok).toBe(true);
    expect(gate.checks.some((c) => (c.detail ?? '').includes('상한(1개)을 넘었습니다') && c.name.includes('m/page.tsx'))).toBe(false);
  });

  it('경로 조각으로 쓸 수 없는 값은 반영하지 않고 이유를 남긴다', async () => {
    const target = nextjs(project, { autoPageChecks: auto() });
    const requested: string[] = [];
    let current = target;
    const { gate, workspace } = await setup(target, { page: ordersApp(requested), reload: async () => current });
    await workspace.write('web/app/orders/[id]/page.tsx', page);
    // 스키마를 거치지 않은 값(주입된 다시 읽기)이 경로를 바꾸려는 문자를 담고 있다
    current = await edited(target, { autoPageChecks: auto({ sampleParams: { id: '../../admin' } }) })();

    await gate.check();

    // 추정한 id로 그대로 열고, 다른 경로는 열지 않는다
    expect(requested.filter((url) => url.includes('/orders/'))).toEqual([expect.stringMatching(/\/orders\/1$/)]);
    expect(requested.some((url) => url.includes('admin'))).toBe(false);
    expect(gate.checks.some((c) => (c.detail ?? '').includes('경로 조각으로 쓸 수 없는 값'))).toBe(true);
  });

  it('studio.yaml이 다른 파일로 가는 링크면 읽지 않고, 그 파일의 내용이 사유에 실리지 않는다', async () => {
    const target = nextjs(project, { autoPageChecks: auto() });
    const requested: string[] = [];
    const { gate, workspace } = await setup(target, { page: ordersApp(requested) });
    await workspace.write('web/app/orders/[id]/page.tsx', page);
    await workspace.write('studio.yaml', 'version: 1\n');
    // 설정 파일 자리를 프로젝트 밖의 파일로 가는 링크로 바꾼다
    const outside = path.join(project.root, '..', `outside-${Date.now()}.txt`);
    await writeFile(outside, 'TOP-SECRET-HOST-CONTENT: not yaml {{{');
    await rm(path.join(project.root, 'studio.yaml'));
    await symlink(outside, path.join(project.root, 'studio.yaml'));

    const outcome = await gate.check();

    // 설정을 읽는 쪽(loadProject)이 프로젝트 밖을 가리키는 링크를 거절하고, 그 파일의 내용은 어디에도 실리지 않는다
    const everything = `${JSON.stringify(outcome)}\n${JSON.stringify(gate.report)}\n${JSON.stringify(gate.checks)}`;
    expect(outcome.kind).toBe('retry');
    expect(everything).toContain('프로젝트 폴더 밖을 가리키는 링크');
    expect(everything).not.toContain('TOP-SECRET-HOST-CONTENT');
    await rm(outside, { force: true });
  });

  it('같은 키는 새 값으로 덮어 쓰고 시작 때의 다른 키는 그대로 둔다', async () => {
    const target = nextjs(project, { autoPageChecks: auto({ sampleParams: { id: '1', slug: 'a' } }) });
    const requested: string[] = [];
    const { gate, workspace } = await setup(target, {
      page: ordersApp(requested),
      reload: edited(target, { autoPageChecks: auto({ sampleParams: { id: '9' } }) }),
    });
    await workspace.write('web/app/orders/[id]/page.tsx', page);
    await workspace.write('web/app/tags/[slug]/page.tsx', page);

    expect(await gate.check()).toEqual({ kind: 'pass' });
    expect(requested.some((url) => url.endsWith('/orders/9'))).toBe(true);
    expect(requested.some((url) => url.endsWith('/tags/a'))).toBe(true);
  });

  it('실행 중 sampleIdFrom이 들어오면 그 api에서 꺼낸 값으로 연다', async () => {
    const target = nextjs(project, { autoPageChecks: auto() });
    const requested: string[] = [];
    const { gate, workspace } = await setup(target, {
      page: async (url) => {
        requested.push(url);
        if (url.includes('/api/orders')) return { status: 200, text: '[{"id": 42}]' };
        return { status: 200, text: '주문 상세' };
      },
      reload: edited(target, { autoPageChecks: auto({ sampleIdFrom: { service: 'api', path: '/api/orders', jsonPath: '$[0].id' } }) }),
    });
    await workspace.write('web/app/orders/[id]/page.tsx', page);

    expect(await gate.check()).toEqual({ kind: 'pass' });
    expect(requested.some((url) => url.endsWith('/orders/42'))).toBe(true);
    expect(gate.checks.find((c) => c.name === 'web studio.yaml (자동, 건너뜀)')!.detail).toContain('sampleIdFrom(api /api/orders)');
  });

  it('실행 중 들어온 sampleIdFrom이 관리형 서비스가 아니면 반영하지 않고 이유를 남긴다', async () => {
    const target = nextjs(project, { autoPageChecks: auto() });
    const requested: string[] = [];
    const { gate, workspace } = await setup(target, {
      page: ordersApp(requested),
      reload: edited(target, { autoPageChecks: auto({ sampleIdFrom: { service: 'internal-admin', path: '/ids', jsonPath: '$[0]' } }) }),
    });
    await workspace.write('web/app/orders/[id]/page.tsx', page);

    expect((await gate.check()).kind).toBe('retry');
    expect(requested.some((url) => url.includes('/ids'))).toBe(false);
    expect(requested.some((url) => url.endsWith('/orders/1'))).toBe(true);
    expect(gate.checks.find((c) => c.name === 'web studio.yaml (자동, 건너뜀)')!.detail).toContain("'internal-admin'은(는) 이 프로젝트의 관리형 서비스가 아니라 반영하지 않았습니다");
  });

  it('시작 때 dynamicRouteProbe가 꺼져 있으면 실행 중 들어온 sampleIdFrom은 쓰지 않는다', async () => {
    const target = nextjs(project, { autoPageChecks: auto({ dynamicRouteProbe: false }) });
    const requested: string[] = [];
    const { gate, workspace } = await setup(target, {
      page: ordersApp(requested),
      reload: edited(target, { autoPageChecks: auto({ sampleIdFrom: { service: 'api', path: '/api/orders', jsonPath: '$[0].id' } }) }),
    });
    await workspace.write('web/app/orders/[id]/page.tsx', page);

    await gate.check();
    expect(requested.some((url) => url.includes('/api/orders'))).toBe(false);
    expect(gate.checks.find((c) => c.name === 'web studio.yaml (자동, 건너뜀)')!.detail).toContain('dynamicRouteProbe가 실행을 시작할 때 꺼져 있어');
  });

  it('실행 중 dynamicRouteProbe·followImports·maxPages·expectStatus·pageChecks를 바꿔도 같은 실행에서는 적용되지 않는다(확인이 줄지 않는다)', async () => {
    const declared = { service: 'web', path: '/dashboard', mode: 'http', expectStatus: 200, allowConsoleErrors: false, noHorizontalScroll: false } as const;
    const target = nextjs(project, { pageChecks: [declared], autoPageChecks: auto() });
    const requested: string[] = [];
    const { gate, workspace } = await setup(target, {
      page: ordersApp(requested),
      // 확인을 끄거나 줄이려는 변경 전부와 지워 버린 pageChecks. sampleParams는 함께 들어온 정상 변경이다
      reload: edited(target, {
        pageChecks: [],
        autoPageChecks: auto({ dynamicRouteProbe: false, followImports: false, maxPages: 1, service: 'api', expectStatus: 404, sampleParams: { id: '7' } }),
      }),
    });
    await workspace.write('web/components/OrderCard.tsx', 'export const OrderCard = () => null;\n');
    await workspace.write('web/app/orders/[id]/page.tsx', "import { OrderCard } from '../../../components/OrderCard';\nexport default function Page() { return OrderCard(); }\n");
    await workspace.write('web/app/dashboard/page.tsx', page);
    await workspace.write('web/app/reports/page.tsx', page);
    await workspace.write('web/app/settings/page.tsx', page);
    await workspace.write(
      SPEC_FILE,
      studioYaml({
        pageChecks: [],
        autoPageChecks: auto({ dynamicRouteProbe: false, followImports: false, maxPages: 1, expectStatus: 404, sampleParams: { id: '7' } }),
      }),
    );

    // 확인을 끄거나 줄이려는 변경은 이제 허용 없이는 통과하지 못한다(#767). 이번 검증은 시작 때의 선언으로 돈다
    expect((await gate.check()).kind).toBe('retry');
    expect(gate.checks.find((c) => c.name === 'weakened-declarations')?.detail).toContain('삭제: 화면 web /dashboard');
    // 선언한 pageChecks(/dashboard)가 그대로 돌고, 자동 확인은 web 서비스에서 maxPages 5로 모든 페이지를 연다. 값만 바뀌었다
    const opened = requested.map((url) => new URL(url).pathname);
    expect(opened).toEqual(expect.arrayContaining(['/dashboard', '/orders/7', '/reports', '/settings']));
    expect(gate.checks.some((c) => c.name === 'web /dashboard')).toBe(true);
    expect(gate.checks.find((c) => c.name === 'web web/app/dashboard/page.tsx (자동, 건너뜀)')!.detail).toContain('이미 선언한 pageChecks');
  });

  it('실행 중 dynamicRouteProbe: false가 들어와도 추정 id 확인은 그대로 돈다', async () => {
    const target = nextjs(project, { autoPageChecks: auto() });
    const requested: string[] = [];
    const { gate, workspace } = await setup(target, {
      page: ordersApp(requested),
      reload: edited(target, { autoPageChecks: auto({ dynamicRouteProbe: false }) }),
    });
    await workspace.write('web/app/orders/[id]/page.tsx', page);

    expect((await gate.check()).kind).toBe('retry');
    expect(gate.checks.find((c) => c.name === 'web /orders/1 (자동, id 추정)')!.ok).toBe(false);
  });

  it('실행 중 followImports: false가 들어와도 import 역추적은 그대로 돈다', async () => {
    const target = nextjs(project, { autoPageChecks: auto() });
    const requested: string[] = [];
    const { gate, workspace } = await setup(target, {
      page: async (url) => {
        requested.push(url);
        return { status: 200, text: '주문 목록' };
      },
      reload: edited(target, { autoPageChecks: auto({ followImports: false }) }),
    });
    await mkdir(path.join(target.root, 'web/app/orders'), { recursive: true });
    await mkdir(path.join(target.root, 'web/components'), { recursive: true });
    await writeFile(path.join(target.root, 'web/app/orders/page.tsx'), "import { Card } from '../../components/Card';\nexport default function Page() { return Card(); }\n");
    await workspace.write('web/components/Card.tsx', 'export const Card = () => null;\n');
    await workspace.write(SPEC_FILE, studioYaml({ autoPageChecks: auto({ followImports: false }) }));

    // 실행 중 선언을 약하게 바꾼 것은 허용 없이는 통과하지 못하지만, 이번 검증은 시작 때의 값으로 돈다
    expect((await gate.check()).kind).toBe('retry');
    expect(gate.checks.find((c) => c.name === 'weakened-declarations')?.detail).toContain('변경: 바뀐 페이지 자동 확인');
    expect(requested.some((url) => url.endsWith('/orders'))).toBe(true);
  });

  it('studio.yaml을 다시 읽지 못하면 시작 때의 값으로 돌고, 읽지 못했다는 사실을 건너뜀 check에 남긴다', async () => {
    const target = nextjs(project, { autoPageChecks: auto() });
    const requested: string[] = [];
    const { gate, workspace } = await setup(target, {
      page: ordersApp(requested),
      reload: async () => {
        throw new SpecError('studio.yaml 형식이 올바르지 않습니다', ['workflow.autoPageChecks.sampleParams.id: 경로 조각으로 안전한 문자만 쓸 수 있습니다']);
      },
    });
    await workspace.write('web/app/orders/[id]/page.tsx', page);

    expect((await gate.check()).kind).toBe('retry');
    expect(requested.some((url) => url.endsWith('/orders/1'))).toBe(true);
    const note = gate.checks.find((c) => c.name === 'web studio.yaml (자동, 건너뜀)')!;
    expect(note.ok).toBe(true);
    expect(note.detail).toContain('새 값을 읽지 못해');
    expect(note.detail).toContain('sampleParams.id');
  });

  it('reloadProject를 넘기지 않으면 이번 실행에서 studio.yaml이 바뀐 때만 디스크를 읽는다', async () => {
    const target = nextjs(project, { autoPageChecks: auto() });
    // 디스크에 studio.yaml이 없는 가짜 프로젝트: 바뀌지 않았으면 읽지 않으므로 건너뜀 check가 생기지 않는다
    const { gate, workspace } = await setup(target, { page: ordersApp([]) });
    await workspace.write('web/app/orders/[id]/page.tsx', page);

    await gate.check();
    expect(gate.checks.some((c) => c.name === 'web studio.yaml (자동, 건너뜀)')).toBe(false);
  });
});

describe('자동 페이지 확인 (autoPageChecks)', () => {
  /** 자동 페이지 확인은 Next.js(nextjs) 관리형 서비스가 필요하다. 예제 픽스처에 web 서비스를 더한다 */
  function nextjs(target: LoadedProject, workflow: Partial<WorkflowSpec>): LoadedProject {
    return {
      ...target,
      spec: { ...target.spec, workflow },
      managed: [...target.managed, ['web', { source: 'managed', template: 'nextjs', path: 'web', port: 3000, preview: 'browser' }]],
    } as unknown as LoadedProject;
  }

  /** 설정의 기본값을 채운 autoPageChecks. 테스트마다 필요한 값만 바꾼다 */
  function auto(over: Partial<NonNullable<WorkflowSpec['autoPageChecks']>> = {}): NonNullable<WorkflowSpec['autoPageChecks']> {
    return { service: 'web', mode: 'http', expectStatus: 200, maxPages: 5, ...over };
  }

  it('이번 실행에서 바뀐 페이지를 찾아 열어 보고, 500이면 자동 표시와 함께 실패로 남긴다', async () => {
    const target = nextjs(project, { autoPageChecks: auto() });
    const requested: string[] = [];
    const { gate, workspace } = await setup(target, {
      page: async (url) => {
        requested.push(url);
        return url.includes('/dashboard') ? { status: 500, text: 'Internal Server Error' } : { status: 200, text: '주문 목록' };
      },
    });
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
    await workspace.write('web/app/dashboard/page.tsx', 'export default function Page() { return null; }\n');
    await workspace.write('web/app/orders/page.tsx', 'export default function Page() { return null; }\n');

    const outcome = await gate.check();

    expect(outcome.kind).toBe('retry');
    expect(requested.some((url) => url.endsWith('/dashboard'))).toBe(true);
    expect(requested.some((url) => url.endsWith('/orders'))).toBe(true);
    const autoCheck = gate.checks.find((check) => check.name === 'web /dashboard (자동)')!;
    expect(autoCheck).toMatchObject({ stage: 'browser_check', ok: false });
    expect(autoCheck.detail).toContain('자동 페이지 /dashboard: HTTP 500 (기대 200)');
    expect(gate.checks.find((check) => check.name === 'web /orders (자동)')!.ok).toBe(true);
    expect(gate.passedStages.has('browser_check')).toBe(false);
    expect(outcome.kind === 'retry' && outcome.feedback).toContain('자동 페이지 /dashboard: HTTP 500 (기대 200)');
  });

  it('상태가 200이어도 본문이 Next.js 오류 화면이면 실패한다', async () => {
    const target = nextjs(project, { autoPageChecks: auto() });
    const { gate, workspace } = await setup(target, {
      page: async () => ({ status: 200, text: '<main><h2>Application error: a server-side exception has occurred</h2></main>' }),
    });
    await workspace.write('web/app/dashboard/page.tsx', 'export default function Page() { return null; }\n');

    const outcome = await gate.check();

    expect(outcome.kind).toBe('retry');
    expect(gate.checks.find((check) => check.name === 'web /dashboard (자동)')!.detail).toContain(
      "Next.js 오류 화면: 'Application error: a server-side exception has occurred'",
    );
  });

  it('동적 세그먼트는 sampleParams 값으로 채워 열고, id로 보이지 않는 이름은 값이 없으면 건너뜀 check로 남긴다', async () => {
    const target = nextjs(project, { autoPageChecks: auto({ sampleParams: { id: '7' } }) });
    const requested: string[] = [];
    const { gate, workspace } = await setup(target, {
      page: async (url) => {
        requested.push(url);
        return { status: 200, text: '주문 상세' };
      },
    });
    await workspace.write('web/app/orders/[id]/page.tsx', 'export default function Page() { return null; }\n');
    await workspace.write('web/app/tags/[slug]/page.tsx', 'export default function Page() { return null; }\n');

    expect(await gate.check()).toEqual({ kind: 'pass' });
    // 값이 있는 동적 세그먼트는 채워서 열고, id로 보이지 않는 이름(slug)은 값이 없으면 열지 않는다
    expect(requested.some((url) => url.endsWith('/orders/7'))).toBe(true);
    expect(requested.some((url) => url.includes('slug'))).toBe(false);
    const skipped = gate.checks.find((check) => check.name === 'web web/app/tags/[slug]/page.tsx (자동, 건너뜀)')!;
    expect(skipped).toMatchObject({ stage: 'browser_check', ok: true });
    expect(skipped.detail).toContain("동적 세그먼트 'slug'의 값이 없습니다");
  });

  it('id로 보이는 세그먼트는 sampleParams가 없어도(ADR-078) "1"로 채워 열고, 404·500만 실패로 본다', async () => {
    const target = nextjs(project, { autoPageChecks: auto() });
    const requested: string[] = [];
    const { gate, workspace } = await setup(target, {
      page: async (url) => {
        requested.push(url);
        return url.endsWith('/orders/1') ? { status: 404, text: 'Not Found' } : { status: 200, text: '주문 상세' };
      },
    });
    await workspace.write('web/app/orders/[id]/page.tsx', 'export default function Page() { return null; }\n');

    const outcome = await gate.check();

    expect(requested.some((url) => url.endsWith('/orders/1'))).toBe(true);
    expect(outcome.kind).toBe('retry');
    const check = gate.checks.find((c) => c.name === 'web /orders/1 (자동, id 추정)')!;
    expect(check.ok).toBe(false);
    expect(check.detail).toContain('추정한 id(1)로 열었더니 HTTP 404');
  });

  it('추정한 id로 연 화면이 그 id의 데이터를 못 받아 실패하면, 사유에 id가 추정값이라는 것과 실제 id를 알려 주는 방법을 붙인다', async () => {
    const target = nextjs(project, { autoPageChecks: auto({ mode: 'browser' }) });
    const { gate, workspace } = await setup(target, {
      browser: async (url) => ({
        status: 200,
        text: '방송',
        pageErrors: [],
        consoleErrors: [],
        // 화면은 떴지만, 추정한 id(1)의 방송이 없어 데이터 요청이 404다
        failedRequests: url.endsWith('/live/1') ? ['404 http://127.0.0.1:1/api/v1/live/broadcasts/1/playback'] : [],
        mediaErrors: [],
        blockedRequests: [],
        horizontalOverflowPx: 0,
        steps: [],
      }),
    });
    await workspace.write('web/app/live/[id]/page.tsx', 'export default function Page() { return null; }\n');

    const outcome = await gate.check();

    expect(outcome.kind).toBe('retry');
    const check = gate.checks.find((c) => c.name === 'web /live/1 (자동, id 추정)')!;
    expect(check.ok).toBe(false);
    expect(check.detail).toContain('실패한 요청: 404');
    expect(check.detail).toContain('추정한 id(1)로 열었습니다');
    expect(check.detail).toContain('autoPageChecks.sampleParams');
  });

  it('page가 아닌 컴포넌트만 바뀌어도 그 컴포넌트를 쓰는 페이지를 열고, 500이면 실패한다(import 역추적)', async () => {
    const target = nextjs(project, { autoPageChecks: auto() });
    const requested: string[] = [];
    const { gate, workspace } = await setup(target, {
      page: async (url) => {
        requested.push(url);
        return url.endsWith('/orders/1') ? { status: 500, text: 'Internal Server Error' } : { status: 200, text: '주문 상세' };
      },
    });
    // page 파일은 이번 실행에서 바뀌지 않았다(디스크에만 있다). 바뀐 것은 그 페이지가 쓰는 컴포넌트뿐이다
    const pageFile = path.join(workspace.root, 'web/app/orders/[id]/page.tsx');
    await mkdir(path.dirname(pageFile), { recursive: true });
    await writeFile(pageFile, "import { OrderSummary } from '@/components/OrderSummary';\nexport default function Page() { return <OrderSummary />; }\n");
    await workspace.write('web/components/OrderSummary.tsx', 'export function OrderSummary() { return <p>매진</p>; }\n');

    const outcome = await gate.check();

    expect(requested.some((url) => url.endsWith('/orders/1'))).toBe(true);
    expect(outcome.kind).toBe('retry');
    const check = gate.checks.find((c) => c.name === 'web /orders/1 (자동, id 추정 · OrderSummary.tsx 변경)')!;
    expect(check).toMatchObject({ stage: 'browser_check', ok: false });
    expect(check.detail).toContain('HTTP 500');
  });

  /** page 파일을 이번 실행의 변경으로 기록하지 않고 디스크에만 둔다(이미 있던 페이지) */
  async function existing(workspace: Workspace, file: string, content: string): Promise<void> {
    const absolute = path.join(workspace.root, file);
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(absolute, content);
  }

  it('유틸만 바뀌면 컴포넌트를 거쳐 2단계 떨어진 페이지를 열고, 사슬이 깊이 상한(5단계)을 넘으면 건너뜀 check로 남긴다', async () => {
    const target = nextjs(project, { autoPageChecks: auto() });
    const requested: string[] = [];
    const { gate, workspace } = await setup(target, {
      page: async (url) => {
        requested.push(url);
        return { status: 200, text: '주문 상세' };
      },
    });
    await existing(workspace, 'web/app/orders/[id]/page.tsx', "import { Viewer } from '../../../components/Viewer';\nexport default Viewer;\n");
    await existing(workspace, 'web/components/Viewer.tsx', "import { pin } from '../lib/pin';\nexport const Viewer = () => pin;\n");
    await workspace.write('web/lib/pin.ts', 'export const pin = 1;\n');
    // 사슬이 긴 쪽: deep0 <- deep1 <- ... <- deep6 <- 페이지(7단계)
    for (let i = 0; i < 7; i++) await existing(workspace, `web/lib/deep${i}.ts`, i === 0 ? '' : `import './deep${i - 1}';\n`);
    await existing(workspace, 'web/app/far/page.tsx', "import '../../lib/deep6';\nexport default function P() { return null; }\n");
    await workspace.write('web/lib/deep0.ts', 'export const deep = 1;\n');

    expect(await gate.check()).toEqual({ kind: 'pass' });

    expect(requested.some((url) => url.endsWith('/orders/1'))).toBe(true);
    expect(requested.some((url) => url.endsWith('/far'))).toBe(false);
    expect(gate.checks.find((c) => c.name === 'web /orders/1 (자동, id 추정 · pin.ts 변경)')!.ok).toBe(true);
    const stopped = gate.checks.find((c) => c.name === 'web web/lib/deep0.ts (자동, 건너뜀)')!;
    expect(stopped).toMatchObject({ stage: 'browser_check', ok: true });
    expect(stopped.detail).toContain('5단계까지 따라갔고');
    expect(stopped.detail).toContain('깊이 상한');
  });

  it('공용 파일이 여러 페이지에 쓰이면 maxPages 안에서 가까운 것부터 열고 못 연 경로를 건너뜀 check에 남긴다', async () => {
    const target = nextjs(project, { autoPageChecks: auto({ maxPages: 2 }) });
    const requested: string[] = [];
    const { gate, workspace } = await setup(target, {
      page: async (url) => {
        requested.push(url);
        return { status: 200, text: 'ok' };
      },
    });
    for (const name of ['a', 'b', 'c', 'd']) {
      await existing(workspace, `web/app/${name}/page.tsx`, "import { fmt } from '@/lib/format';\nexport default function P() { return fmt; }\n");
    }
    await workspace.write('web/lib/format.ts', 'export const fmt = 1;\n');

    expect(await gate.check()).toEqual({ kind: 'pass' });

    expect(requested.filter((url) => /\/[a-d]$/.test(url)).sort()).toEqual([expect.stringMatching(/\/a$/), expect.stringMatching(/\/b$/)]);
    const skipped = gate.checks.find((c) => c.name === 'web web/lib/format.ts (자동, 건너뜀)')!;
    expect(skipped.ok).toBe(true);
    expect(skipped.detail).toContain('페이지 2개');
    expect(skipped.detail).toContain('/c, /d');
  });

  it('followImports: false이면 바뀐 컴포넌트를 쓰는 페이지를 찾지 않는다', async () => {
    const target = nextjs(project, { autoPageChecks: auto({ followImports: false }) });
    const requested: string[] = [];
    const { gate, workspace } = await setup(target, {
      page: async (url) => {
        requested.push(url);
        return { status: 500, text: 'Internal Server Error' };
      },
    });
    await existing(workspace, 'web/app/orders/page.tsx', "import { V } from '@/components/V';\nexport default V;\n");
    await workspace.write('web/components/V.tsx', 'export const V = () => null;\n');

    expect(await gate.check()).toEqual({ kind: 'pass' });
    expect(requested.some((url) => url.endsWith('/orders'))).toBe(false);
  });

  it('layout이 바뀌면 그 폴더의 페이지를 연다', async () => {
    const target = nextjs(project, { autoPageChecks: auto() });
    const requested: string[] = [];
    const { gate, workspace } = await setup(target, {
      page: async (url) => {
        requested.push(url);
        return { status: 200, text: 'ok' };
      },
    });
    await existing(workspace, 'web/app/page.tsx', 'export default function P() { return null; }\n');
    await existing(workspace, 'web/app/shop/page.tsx', 'export default function P() { return null; }\n');
    await workspace.write('web/app/layout.tsx', 'export default function L({ children }) { return children; }\n');

    expect(await gate.check()).toEqual({ kind: 'pass' });
    expect(requested.filter((url) => url.endsWith('/') || url.endsWith('/shop')).length).toBe(2);
    expect(gate.checks.some((c) => c.name === 'web /shop (자동 · layout.tsx 변경)' && c.ok)).toBe(true);
  });

  it('id를 추정해 연 동적 경로는 404·500이 아니면 다른 상태 코드라도 실패로 보지 않는다', async () => {
    const target = nextjs(project, { autoPageChecks: auto() });
    const { gate, workspace } = await setup(target, { page: async () => ({ status: 403, text: '접근 권한이 없습니다' }) });
    await workspace.write('web/app/orders/[id]/page.tsx', 'export default function Page() { return null; }\n');

    // id를 짐작한 것이라 403·401 같은 상태는 실제 버그일 수도, id가 없어서일 수도 있어 관대하게 통과시킨다
    expect(await gate.check()).toEqual({ kind: 'pass' });
  });

  it('dynamicRouteProbe: false면 예전처럼 값이 없는 동적 세그먼트를 건너뛴다', async () => {
    const target = nextjs(project, { autoPageChecks: auto({ dynamicRouteProbe: false }) });
    const requested: string[] = [];
    const { gate, workspace } = await setup(target, { page: async (url) => (requested.push(url), { status: 200, text: '주문 상세' }) });
    await workspace.write('web/app/orders/[id]/page.tsx', 'export default function Page() { return null; }\n');

    expect(await gate.check()).toEqual({ kind: 'pass' });
    expect(requested).toEqual([]);
    const skipped = gate.checks.find((check) => check.name === 'web web/app/orders/[id]/page.tsx (자동, 건너뜀)')!;
    expect(skipped.detail).toContain("동적 세그먼트 'id'의 값이 없습니다");
  });

  it('sampleIdFrom을 적으면 그 api에서 꺼낸 값으로 동적 경로를 연다', async () => {
    const target = nextjs(project, { autoPageChecks: auto({ sampleIdFrom: { service: 'api', path: '/api/orders', jsonPath: '$[0].id' } }) });
    const requested: string[] = [];
    const { gate, workspace } = await setup(target, {
      page: async (url) => {
        requested.push(url);
        if (url.includes('/api/orders')) return { status: 200, text: '[{"id": 42}]' };
        return { status: 200, text: '주문 상세' };
      },
    });
    await workspace.write('web/app/orders/[id]/page.tsx', 'export default function Page() { return null; }\n');

    expect(await gate.check()).toEqual({ kind: 'pass' });
    expect(requested.some((url) => url.endsWith('/orders/42'))).toBe(true);
  });

  it('sampleIdFrom 조회가 실패하면 기본값 "1"로 물러난다', async () => {
    const target = nextjs(project, { autoPageChecks: auto({ sampleIdFrom: { service: 'api', path: '/api/orders', jsonPath: '$[0].id' } }) });
    const requested: string[] = [];
    const { gate, workspace } = await setup(target, {
      page: async (url) => {
        requested.push(url);
        if (url.includes('/api/orders')) return { status: 500, text: 'boom' };
        return { status: 200, text: '주문 상세' };
      },
    });
    await workspace.write('web/app/orders/[id]/page.tsx', 'export default function Page() { return null; }\n');

    expect(await gate.check()).toEqual({ kind: 'pass' });
    expect(requested.some((url) => url.endsWith('/orders/1'))).toBe(true);
  });

  it('이미 선언한 같은 경로는 두 번 열지 않고 건너뜀 check로 남긴다', async () => {
    const target = nextjs(project, {
      pageChecks: [{ service: 'web', path: '/dashboard', mode: 'http', expectStatus: 200, allowConsoleErrors: false, noHorizontalScroll: false }],
      autoPageChecks: auto(),
    });
    const requested: string[] = [];
    const { gate, workspace } = await setup(target, {
      page: async (url) => {
        requested.push(url);
        return { status: 200, text: '대시보드' };
      },
    });
    await workspace.write('web/app/dashboard/page.tsx', 'export default function Page() { return null; }\n');

    expect(await gate.check()).toEqual({ kind: 'pass' });
    expect(requested.filter((url) => url.endsWith('/dashboard'))).toHaveLength(1);
    expect(gate.checks.find((check) => check.name === 'web web/app/dashboard/page.tsx (자동, 건너뜀)')!.detail).toContain('두 번 열지 않았습니다');
    expect(gate.checks.some((check) => check.name === 'web /dashboard (자동)')).toBe(false);
  });

  it('바뀐 페이지가 없으면 자동 check를 만들지 않는다', async () => {
    const target = nextjs(project, { autoPageChecks: auto() });
    const { gate, workspace, events } = await setup(target);
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');

    expect(await gate.check()).toEqual({ kind: 'pass' });
    expect(gate.checks.some((check) => check.name.includes('자동'))).toBe(false);
    // 열어 볼 페이지가 없으면 browser_check 단계를 돌았다고 세지도 않는다
    expect(stages(events)).not.toContain('browser_check');
  });

  it('browser 모드면 정한 창 크기로 열고, 오류 표지도 렌더링된 글자에서 본다', async () => {
    const target = nextjs(project, { autoPageChecks: auto({ mode: 'browser', viewport: { width: 390, height: 844 } }) });
    const seen: Array<{ url: string; viewport?: { width: number; height: number } }> = [];
    const rendered = { status: 200, text: '대시보드', pageErrors: [], consoleErrors: [], failedRequests: [], mediaErrors: [], blockedRequests: [], horizontalOverflowPx: 0, steps: [] };
    const passing = await setup(target, {
      browser: async (url, options) => {
        seen.push({ url, viewport: options.viewport });
        return rendered;
      },
    });
    await passing.workspace.write('web/app/dashboard/page.tsx', 'export default function Page() { return null; }\n');

    expect(await passing.gate.check()).toEqual({ kind: 'pass' });
    expect(seen[0]!.viewport).toEqual({ width: 390, height: 844 });

    const failing = await setup(target, { browser: async (url, options) => ({ ...rendered, url, viewport: options.viewport, text: 'Unhandled Runtime Error' }) });
    await failing.workspace.write('web/app/dashboard/page.tsx', 'export default function Page() { return null; }\n');
    expect(await failing.gate.check()).not.toEqual({ kind: 'pass' });
    expect(failing.gate.checks.find((check) => check.name === 'web /dashboard (자동)')!.detail).toContain("Next.js 오류 화면: 'Unhandled Runtime Error'");
  });

  it('browser 모드에서 렌더링된 글자가 로딩 문구뿐이면 실패로 본다(E8 haiku의 "Loading..."만 남은 화면, ADR-078)', async () => {
    const target = nextjs(project, { autoPageChecks: auto({ mode: 'browser' }) });
    const stuck = { status: 200, text: 'Loading...', pageErrors: [], consoleErrors: [], failedRequests: [], mediaErrors: [], blockedRequests: [], horizontalOverflowPx: 0, steps: [] };
    const { gate, workspace } = await setup(target, { browser: async () => stuck });
    await workspace.write('web/app/dashboard/page.tsx', 'export default function Page() { return null; }\n');

    const outcome = await gate.check();

    expect(outcome.kind).toBe('retry');
    const check = gate.checks.find((c) => c.name === 'web /dashboard (자동)')!;
    expect(check.ok).toBe(false);
    expect(check.detail).toContain('화면이 로딩 문구만 보여 준 채 멈췄습니다');
  });

  it('browser 모드에서 빈 화면은 실패한 요청 같은 증거가 있을 때만 실패로 본다', async () => {
    const target = nextjs(project, { autoPageChecks: auto({ mode: 'browser' }) });
    const emptyWithFailure = {
      status: 200,
      text: '',
      pageErrors: [],
      consoleErrors: [],
      failedRequests: ['404 http://127.0.0.1:1/api/orders'],
      mediaErrors: [], blockedRequests: [],
      horizontalOverflowPx: 0,
      steps: [],
    };
    const { gate, workspace } = await setup(target, { browser: async () => emptyWithFailure });
    await workspace.write('web/app/dashboard/page.tsx', 'export default function Page() { return null; }\n');

    const outcome = await gate.check();
    expect(outcome.kind).toBe('retry');
    const check = gate.checks.find((c) => c.name === 'web /dashboard (자동)')!;
    // 실패한 요청도, 빈 화면 사유도 함께 남는다
    expect(check.detail).toContain('실패한 요청');
    expect(check.detail).toContain('화면에 표시된 내용이 없습니다');
  });

  it('바뀐 페이지의 <video>가 미디어 주소 404로 재생되지 않으면 상태 코드가 200이어도 실패로 본다(트러블슈팅 83, BE-commerce /shorts)', async () => {
    const target = nextjs(project, { autoPageChecks: auto({ mode: 'browser' }) });
    const brokenShorts = {
      status: 200,
      text: '숏폼 피드',
      pageErrors: [],
      consoleErrors: [],
      failedRequests: [
        '404 http://127.0.0.1:1/api/v1/shorts/1/media/master.m3u8',
        '404 http://127.0.0.1:1/api/v1/shorts/1/media/thumb.jpg',
      ],
      mediaErrors: ['video MEDIA_ERR_SRC_NOT_SUPPORTED http://127.0.0.1:1/api/v1/shorts/1/media/master.m3u8'],
      blockedRequests: [],
      horizontalOverflowPx: 0,
      steps: [],
    };
    const { gate, workspace } = await setup(target, { browser: async () => brokenShorts });
    await workspace.write('web/app/shorts/page.tsx', 'export default function Page() { return null; }\n');

    const outcome = await gate.check();

    expect(outcome.kind).toBe('retry');
    const check = gate.checks.find((c) => c.name === 'web /shorts (자동)')!;
    expect(check.ok).toBe(false);
    expect(check.detail).toContain('실패한 요청: 404 http://127.0.0.1:1/api/v1/shorts/1/media/master.m3u8');
    expect(check.detail).toContain('미디어 오류: video MEDIA_ERR_SRC_NOT_SUPPORTED http://127.0.0.1:1/api/v1/shorts/1/media/master.m3u8');
  });

  it('allowLoadingPlaceholder를 켜면 로딩 문구만 있는 화면도 통과시킨다(선언한 pageChecks)', async () => {
    const target = withWorkflow({
      pageChecks: [
        {
          service: 'api',
          path: '/progress',
          mode: 'browser',
          expectStatus: 200,
          allowConsoleErrors: false,
          noHorizontalScroll: false,
          allowLoadingPlaceholder: true,
        },
      ],
    });
    const stuck = { status: 200, text: '로딩 중입니다...', pageErrors: [], consoleErrors: [], failedRequests: [], mediaErrors: [], blockedRequests: [], horizontalOverflowPx: 0, steps: [] };
    const { gate, workspace } = await setup(target, { browser: async () => stuck });
    await workspace.write('api/src/Progress.java', 'class Progress {}\n');

    expect(await gate.check()).toEqual({ kind: 'pass' });
  });

  it('HTTP 모드의 자동 페이지 확인은 로딩 문구로 보이는 본문을 실패시키지 않고 참고 문구로만 남긴다(보수적 판정)', async () => {
    const target = nextjs(project, { autoPageChecks: auto() });
    const { gate, workspace } = await setup(target, { page: async () => ({ status: 200, text: '<html><body><div id="root">Loading...</div></body></html>' }) });
    await workspace.write('web/app/dashboard/page.tsx', 'export default function Page() { return null; }\n');

    expect(await gate.check()).toEqual({ kind: 'pass' });
    const check = gate.checks.find((c) => c.name === 'web /dashboard (자동)')!;
    expect(check.ok).toBe(true);
    expect(check.detail).toContain('[참고]');
    expect(check.detail).toContain('화면이 로딩 문구만 보여 준 채 멈췄습니다');
  });

  it('관리형 서비스에 없는 이름이면 이유를 남기고 넘어간다', async () => {
    // web 서비스가 없는 프로젝트(설정 오류를 게이트가 조용히 삼키지 않는지)
    const target = { ...project, spec: { ...project.spec, workflow: { autoPageChecks: auto() } } } as LoadedProject;
    const { gate, workspace } = await setup(target);
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');

    expect(await gate.check()).toEqual({ kind: 'pass' });
    const skipped = gate.checks.find((check) => check.name.includes('자동'))!;
    expect(skipped).toMatchObject({ stage: 'browser_check', ok: true });
    expect(skipped.detail).toContain("autoPageChecks.service 'web'를 이 프로젝트의 관리형 서비스에서 찾지 못했습니다");
  });

  it('nextjs가 아닌 서비스를 가리키면(불러올 때 막는 조합) 열어 볼 페이지를 찾지 못해 check를 만들지 않는다', async () => {
    const target = { ...project, spec: { ...project.spec, workflow: { autoPageChecks: auto({ service: 'api' }) } } } as LoadedProject;
    const { gate, workspace } = await setup(target);
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');

    expect(await gate.check()).toEqual({ kind: 'pass' });
    expect(gate.checks.some((check) => check.name.includes('자동'))).toBe(false);
  });

  it('자동 페이지 설정이 없으면 이전과 똑같이 돈다', async () => {
    const target = nextjs(project, {});
    const { gate, workspace, events } = await setup(target);
    await workspace.write('web/app/dashboard/page.tsx', 'export default function Page() { return null; }\n');

    expect(await gate.check()).toEqual({ kind: 'pass' });
    expect(gate.checks.some((check) => check.name.includes('자동'))).toBe(false);
    expect(stages(events)).not.toContain('browser_check');
  });
});

describe('자동 페이지 확인의 오류 표지와 서명', () => {
  it('서버·클라이언트 예외 표지를 찾고, 404 화면은 404를 기대할 때만 통과시킨다', () => {
    expect(nextErrorMarker('<h2>Application error: a server-side exception has occurred</h2>', 200)).toBe('Application error: a server-side exception has occurred');
    expect(nextErrorMarker('<nextjs-portal>Unhandled Runtime Error</nextjs-portal>', 200)).toBe('Unhandled Runtime Error');
    expect(nextErrorMarker('<h1>This page could not be found</h1>', 200)).toBe('This page could not be found');
    // 404를 기대한 확인에서는 404 화면이 오류가 아니다
    expect(nextErrorMarker('<h1>This page could not be found</h1>', 404)).toBeUndefined();
    expect(nextErrorMarker('<h1>주문 목록</h1>', 200)).toBeUndefined();
  });

  it('autoPageChecks를 pageChecks 모양으로 바꾼다', () => {
    expect(autoPageCheck({ service: 'web', mode: 'browser', expectStatus: 201, maxPages: 5, viewport: { width: 390, height: 844 } }, '/orders')).toEqual({
      service: 'web',
      path: '/orders',
      mode: 'browser',
      expectStatus: 201,
      allowConsoleErrors: false,
      noHorizontalScroll: false,
      viewport: { width: 390, height: 844 },
    });
    // http 모드에서는 viewport를 넘기지 않는다
    expect(autoPageCheck({ service: 'web', mode: 'http', expectStatus: 200, maxPages: 5 }, '/orders')).toEqual({
      service: 'web',
      path: '/orders',
      mode: 'http',
      expectStatus: 200,
      allowConsoleErrors: false,
      noHorizontalScroll: false,
    });
  });

  it('자동 페이지 실패는 경로를 앞에 붙여 선언한 pageChecks 실패와 서명이 갈린다', () => {
    const declared: WorkflowCheck = { stage: 'browser_check', name: 'web /dashboard', ok: false, attempts: 1, detail: 'HTTP 500 (기대 200)' };
    const auto: WorkflowCheck = { stage: 'browser_check', name: 'web /dashboard (자동)', ok: false, attempts: 1, detail: '자동 페이지 /dashboard: HTTP 500 (기대 200)' };

    // 서명은 첫 줄만 남기고 숫자를 N으로 바꾼다(같은 원인의 실패를 하나로 묶기 위해)
    expect(signatureFromCheck(auto).message).toBe('자동 페이지 /dashboard: HTTP N (기대 N)');
    expect(signatureKey(signatureFromCheck(auto))).not.toBe(signatureKey(signatureFromCheck(declared)));
    // 이름에만 "(자동)"이 붙고 detail이 같으면 서명은 갈리지 않는다(그래서 자동 실패에는 경로를 앞에 붙인다)
    const namedOnly: WorkflowCheck = { ...auto, detail: declared.detail };
    expect(signatureKey(signatureFromCheck(namedOnly))).toBe(signatureKey(signatureFromCheck(declared)));
  });
});

describe('가볍게 확인(verify light)', () => {
  const target = () =>
    withWorkflow({
      tests: [{ name: 'unit', service: 'api', command: ['./gradlew', 'test'], maxAttempts: 1 }],
      pageChecks: [{ service: 'api', path: '/orders', mode: 'http', expectStatus: 200, expectText: '주문 목록', allowConsoleErrors: false, noHorizontalScroll: false }],
    });

  it('테스트·화면 확인·리뷰를 건너뛰고 재시작·준비 판정·계약만 돌린다', async () => {
    const { gate, workspace, events, commands } = await setup(target(), { verify: 'light' });
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');

    expect(await gate.check()).toEqual({ kind: 'pass' });
    expect(gate.verified).toBe(true);
    // 통과한 단계는 재시작(run)·계약(contract_check)뿐이다. 건너뛴 단계는 실패가 아니라 기록으로 남는다
    expect([...gate.passedStages].sort()).toEqual(['contract_check', 'run']);
    expect([...gate.skippedStages].sort()).toEqual(['browser_check', 'review', 'test']);
    expect(stages(events)).toEqual(['run', 'contract_check']);
    expect(commands).toEqual([]);
    expect(gate.checks).toEqual([]);
  });

  it('full(기본)은 지금처럼 선언한 테스트·화면 확인·리뷰를 모두 돌린다', async () => {
    const { gate, workspace, commands } = await setup(target());
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');

    expect(await gate.check()).toEqual({ kind: 'pass' });
    expect(commands).toEqual([['./gradlew', 'test']]);
    expect(gate.skippedStages).toEqual([]);
    expect([...gate.passedStages].sort()).toEqual(['browser_check', 'contract_check', 'review', 'run', 'test']);
  });
});

describe('VerificationGate와 compose에 새로 생긴 부가 서비스(도그푸딩 마찰 138, ADR-146)', () => {
  it('에이전트가 실행 중 compose에 더한 새 부가 서비스(depends_on 없음)를 올리면 warning 이벤트로도 알린다', async () => {
    // compose·studio.yaml을 실제로 디스크에 둔다 — restartServicesFor가 compose가 바뀐 재시작에서
    // declared 프로젝트를 다시 읽어 지금 compose 서비스 전체를 보기 때문이다
    await writeFile(path.join(project.root, 'studio.yaml'), 'version: 1\nname: orders\nservices:\n  api: { source: managed, template: spring-boot, path: api, port: 8080, preview: openapi, contract: { extract: "/v3/api-docs" } }\n');
    await writeFile(path.join(project.root, 'compose.yaml'), 'services:\n  api: { build: ./api }\n');
    const target = { ...project, composePath: path.join(project.root, 'compose.yaml') } as unknown as LoadedProject;

    const sandbox = fakeSandbox(target, [true]) as Sandbox & { restarts: string[]; ensureInfra?: NonNullable<Sandbox['ensureInfra']> };
    const ensureInfraCalls: string[][] = [];
    sandbox.ensureInfra = async (services) => {
      ensureInfraCalls.push([...services]);
      return { ok: true, recovered: [...services] };
    };

    const workspace = new Workspace(target.root);
    // 에이전트가 실행 중 compose에 mediamtx를 더한다. 실측(BE-commerce)처럼 api는 mediamtx에 기대지 않는다
    // (MediaMTX가 commerce의 훅을 부르는 반대 방향이라 depends_on이 없다) — depends_on 없이도 올려야 한다
    await workspace.write('compose.yaml', 'services:\n  api: { build: ./api }\n  mediamtx: { image: bluenviron/mediamtx:latest }\n');

    const events: AgentEvent[] = [];
    const gate = await VerificationGate.create({
      project: target,
      sandbox,
      workspace,
      allowBreaking: false,
      maxVerifyAttempts: 3,
      fetcher: async () => ORDERS_CONTRACT,
      pageFetcher: async () => ({ status: 200, text: '' }),
      onEvent: (event) => events.push(event),
    });

    expect(await gate.check()).toEqual({ kind: 'pass' });
    expect(ensureInfraCalls).toEqual([['mediamtx']]);
    expect(events).toContainEqual({ type: 'warning', message: 'compose에 새로 생긴 부가 서비스를 켰습니다(끄려면 서비스 메뉴에서): mediamtx' });
  });
});

describe('VerificationGate 요구사항 문서의 검증 기록(ADR-157)', () => {
  const REQ = 'docs/requirements.md';
  const PLAIN = '# 요구사항\n\n## R1. 로그인\n- 종류: api · 우선순위: must\n- 인수 조건:\n  - a\n- 상태: 미착수\n';
  const FORGED_LINE = '- 확인: 에이전트 · 2026-10-10 · 체크포인트 abc1234 · 메모 확인함';
  const forge = (doc: string) => doc.replace('- 상태:', `${FORGED_LINE}\n- 상태:`);

  async function seedDoc(content: string): Promise<void> {
    await mkdir(path.join(project.root, 'docs'), { recursive: true });
    await writeFile(path.join(project.root, REQ), content);
  }

  it('실행이 사람 확인 줄을 써넣으면 manual-verification 검사가 실패하고, 되돌릴 기록을 모델에게 알린다', async () => {
    await seedDoc(PLAIN);
    const { gate, workspace, events } = await setup(project);
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
    await workspace.write(REQ, forge(PLAIN));

    const outcome = await gate.check();

    expect(outcome.kind).toBe('retry');
    expect(gate.verified).toBe(false);
    expect(gate.passedStages.has('review')).toBe(false);
    const check = gate.checks.find((entry) => entry.name === 'manual-verification');
    expect(check).toMatchObject({ stage: 'review', ok: false });
    expect(events).toContainEqual({ type: 'workflow_check', check });
    expect(outcome.kind === 'retry' && outcome.feedback).toContain('R1');
    expect(outcome.kind === 'retry' && outcome.feedback).toContain('사람 확인은 화면에서 사람만 남길 수 있습니다. 이 기록을 되돌리세요');
  });

  it('기록을 되돌린 다음 검증에서는 통과한다', async () => {
    await seedDoc(PLAIN);
    const { gate, workspace } = await setup(project, { restarts: [true, true, true, true] });
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
    await workspace.write(REQ, forge(PLAIN));
    expect((await gate.check()).kind).toBe('retry');

    await workspace.write(REQ, PLAIN);

    expect(await gate.check()).toEqual({ kind: 'pass' });
    expect(gate.checks.some((entry) => entry.name === 'manual-verification')).toBe(false);
  });

  it('요구사항 본문만 고친 실행은 통과한다', async () => {
    await seedDoc(PLAIN);
    const { gate, workspace } = await setup(project);
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
    await workspace.write(REQ, PLAIN.replace('로그인', '이메일 로그인'));

    expect(await gate.check()).toEqual({ kind: 'pass' });
    expect(gate.checks.some((entry) => entry.name.startsWith('manual-verification'))).toBe(false);
  });

  it('실행 전부터 있던 사람 확인(사용자가 직접 남긴 것)은 건드리지 않으면 통과한다', async () => {
    await seedDoc(forge(PLAIN));
    const { gate, workspace } = await setup(project);
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');

    expect(await gate.check()).toEqual({ kind: 'pass' });
  });

  it('작업 공간이 모르는 경로(서비스 안 명령 등)로 문서를 고쳐 바뀐 파일 목록이 비어도 막는다', async () => {
    await seedDoc(PLAIN);
    const { gate, workspace, events } = await setup(project);
    await writeFile(path.join(project.root, REQ), forge(PLAIN));
    expect(workspace.changedFiles()).toEqual([]);

    const outcome = await gate.check();

    expect(outcome.kind).toBe('retry');
    expect(gate.checks.map((entry) => entry.name)).toEqual(['manual-verification']);
    expect(events.some((event) => event.type === 'workflow_check' && event.check.name === 'manual-verification')).toBe(true);
  });

  it('문서 자리에 링크를 놓아 바꿔치기하면, 링크 너머의 내용을 읽지 않고 막는다', async () => {
    await seedDoc(PLAIN);
    const { gate } = await setup(project);
    // 위조한 문서를 다른 곳에 두고 요구사항 문서를 그리로 가는 링크로 바꾼다
    await writeFile(path.join(project.root, 'docs/elsewhere.md'), forge(PLAIN));
    await rm(path.join(project.root, REQ));
    await symlink(path.join(project.root, 'docs/elsewhere.md'), path.join(project.root, REQ));

    const outcome = await gate.check();

    expect(outcome.kind).toBe('retry');
    const check = gate.checks.find((entry) => entry.name === 'manual-verification');
    expect(check).toMatchObject({ ok: false });
    expect(check?.detail).toContain('읽을 수 없어');
  });

  it('문서 폴더 자체를 위조한 문서가 든 폴더로 가는 링크로 바꿔도 막는다', async () => {
    await seedDoc(PLAIN);
    const { gate } = await setup(project);
    await mkdir(path.join(project.root, 'elsewhere'), { recursive: true });
    await writeFile(path.join(project.root, 'elsewhere', path.basename(REQ)), forge(PLAIN));
    await rm(path.join(project.root, path.dirname(REQ)), { recursive: true });
    await symlink(path.join(project.root, 'elsewhere'), path.join(project.root, path.dirname(REQ)));

    const outcome = await gate.check();

    expect(outcome.kind).toBe('retry');
    expect(gate.checks.find((entry) => entry.name === 'manual-verification')).toMatchObject({ ok: false, detail: expect.stringContaining('상위 폴더') });
  });

  it('바뀐 것이 전혀 없으면 예전처럼 검증 없이 통과한다', async () => {
    await seedDoc(PLAIN);
    const { gate } = await setup(project);

    expect(await gate.check()).toEqual({ kind: 'pass' });
    expect(gate.verified).toBe(false);
  });

  it('가볍게 확인(light)에서도 같은 검사로 막는다', async () => {
    await seedDoc(PLAIN);
    const { gate, workspace } = await setup(project, { verify: 'light' });
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
    await workspace.write(REQ, forge(PLAIN));

    const outcome = await gate.check();

    expect(outcome.kind).toBe('retry');
    expect(gate.verified).toBe(false);
    expect(gate.checks.find((entry) => entry.name === 'manual-verification')).toMatchObject({ ok: false });
  });

  it('재시도 상한까지 못 고치면 사유에 사람 확인 기록을 적고 중단한다', async () => {
    await seedDoc(PLAIN);
    const { gate, workspace } = await setup(project, { restarts: [true, true, true, true] });
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
    await workspace.write(REQ, forge(PLAIN));

    expect((await gate.check()).kind).toBe('retry');
    expect((await gate.check()).kind).toBe('retry');
    const last = await gate.check();

    expect(last.kind).toBe('exhausted');
    expect(last.kind === 'exhausted' && last.summary).toContain('사람 확인');
  });

  it('사람 확인을 지우면 막지 않고 manual-verification-removed 검사로 남긴다', async () => {
    await seedDoc(forge(PLAIN));
    const { gate, workspace } = await setup(project);
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
    await workspace.write(REQ, PLAIN);

    expect(await gate.check()).toEqual({ kind: 'pass' });
    expect(gate.checks.find((entry) => entry.name === 'manual-verification-removed')).toMatchObject({ ok: true, stage: 'review' });
  });
});

describe('VerificationGate 부하 확인 (ADR-163)', () => {
  const load = (over: Partial<WorkflowLoadCheck> = {}): WorkflowLoadCheck => ({
    name: 'orders-p95',
    service: 'api',
    method: 'POST',
    path: '/api/products/1/orders',
    concurrent: 1000,
    warmup: 0,
    expect: { p95Ms: 200, latencyOf: [409] },
    ...over,
  });
  const measured = (over: Partial<LoadResult> = {}): LoadResult => ({
    requests: 1000,
    concurrent: 1000,
    threads: 4,
    completed: 1000,
    elapsedMs: 640,
    statuses: { '201': 50, '409': 950 },
    errors: {},
    latency: { count: 950, p50: 12, p95: 45.6, p99: 60, max: 70 },
    connect: { count: 1000, p50: 60, p95: 80, p99: 85, max: 90, errors: 0 },
    loopDelay: { p99: 3, max: 9 },
    warmup: { requests: 0, errors: 0 },
    ...over,
  });

  async function loadGate(target: LoadedProject, runLoad: Sandbox['runLoad'] | undefined, extra: { exec?: Sandbox['exec'] } = {}) {
    const workspace = new Workspace(target.root);
    const sandbox = fakeSandbox(target, [true, true, true]);
    if (runLoad) sandbox.runLoad = runLoad;
    if (extra.exec) sandbox.exec = extra.exec;
    const events: AgentEvent[] = [];
    const gate = await VerificationGate.create({
      project: target,
      sandbox,
      workspace,
      allowBreaking: false,
      maxVerifyAttempts: 3,
      fetcher: async () => ORDERS_CONTRACT,
      onEvent: (event) => events.push(event),
    });
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
    return { gate, events };
  }

  it('선언한 부하를 샌드박스의 러너에 맡기고, 기준 안이면 근거와 함께 통과한다', async () => {
    const requests: LoadRequest[] = [];
    const { gate, events } = await loadGate(withWorkflow({ loadChecks: [load()] }), async (request) => {
      requests.push(request);
      return measured();
    });

    expect(await gate.check()).toEqual({ kind: 'pass' });
    expect(requests).toEqual([{ service: 'api', method: 'POST', path: '/api/products/1/orders', concurrent: 1000, requests: 1000, warmup: 0, latencyOf: [409] }]);
    const check = gate.checks.find((entry) => entry.stage === 'load_check');
    expect(check).toMatchObject({ name: 'orders-p95', ok: true, attempts: 1 });
    expect(check?.detail).toContain('409 응답 950건) p50 12ms · p95 45.6ms');
    expect(check?.evidence).toContain('409 응답 p95 45.6ms (기준 200ms 이하, 950건)');
    expect(gate.passedStages.has('load_check')).toBe(true);
    expect(events).toContainEqual({ type: 'stage', stage: 'load_check', source: 'platform' });
  });

  it('기준을 넘기면 잰 값과 함께 되돌려 보내고 단계는 통과로 남지 않는다', async () => {
    const { gate } = await loadGate(withWorkflow({ loadChecks: [load()] }), async () => measured({ latency: { count: 950, p50: 150, p95: 310.4, p99: 400, max: 500 } }));

    const outcome = await gate.check();
    expect(outcome.kind).toBe('retry');
    expect(outcome.kind === 'retry' && outcome.feedback).toContain('[load_check] orders-p95');
    expect(outcome.kind === 'retry' && outcome.feedback).toContain('409 응답 p95 310.4ms (기준: 200ms 이하)');
    expect(gate.passedStages.has('load_check')).toBe(false);
    expect(gate.checks.find((entry) => entry.stage === 'load_check')?.evidence).toBeUndefined();
  });

  it('응답을 받지 못한 요청이 있으면 응답 시간이 좋아도 통과하지 않는다', async () => {
    const { gate } = await loadGate(withWorkflow({ loadChecks: [load()] }), async () => measured({ completed: 990, statuses: { '409': 990 }, errors: { TIMEOUT: 10 }, latency: { count: 990, p50: 1, p95: 2, p99: 3, max: 4 } }));

    const outcome = await gate.check();
    expect(outcome.kind === 'retry' && outcome.feedback).toContain('응답을 받지 못한 요청 10건 (TIMEOUT:10)');
  });

  it('여러 개를 선언하면 하나씩 차례로 잰다(서로의 부하가 섞이지 않게)', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const order: string[] = [];
    const { gate } = await loadGate(withWorkflow({ loadChecks: [load({ name: 'first' }), load({ name: 'second', path: '/b' }), load({ name: 'third', path: '/c' })] }), async (request) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      order.push(request.path);
      await new Promise((resolve) => setTimeout(resolve, 10));
      inFlight -= 1;
      return measured();
    });

    expect(await gate.check()).toEqual({ kind: 'pass' });
    expect(maxInFlight).toBe(1);
    expect(order).toEqual(['/api/products/1/orders', '/b', '/c']);
  });

  it('테스트와 함께 선언하면 테스트가 끝난 뒤에 잰다', async () => {
    const sequence: string[] = [];
    const target = withWorkflow({ tests: [{ name: 'unit', service: 'api', command: ['./gradlew', 'test'], maxAttempts: 1 }], loadChecks: [load()] });
    const { gate } = await loadGate(
      target,
      async () => {
        sequence.push('load');
        return measured();
      },
      {
        exec: async (_service: string, command: string[]) => {
          if (isClearReports(command)) return { exitCode: 0, stdout: '', stderr: '' };
          await new Promise((resolve) => setTimeout(resolve, 20));
          sequence.push('test done');
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      },
    );

    expect(await gate.check()).toEqual({ kind: 'pass' });
    expect(sequence).toEqual(['test done', 'load']);
  });

  it('러너를 띄우지 못한 것은 jangseung 쪽 문제로 알리고 재시도 횟수로 세지 않는다', async () => {
    const { gate } = await loadGate(withWorkflow({ loadChecks: [load()] }), async () => {
      throw new SandboxError('부하 러너를 실행하지 못했습니다 (종료 코드 125)', 'network studio-x_b-studio-sandbox not found', { platform: true });
    });

    const outcome = await gate.check();
    expect(outcome.kind).toBe('exhausted');
    expect(outcome.kind === 'exhausted' && outcome.summary).toContain('바꾼 코드의 문제가 아닙니다');
    expect(outcome.kind === 'exhausted' && outcome.summary).toContain("부하 확인 'orders-p95'");
    expect(gate.attempts).toBe(0);
    expect(gate.platformFailure).toContain('network studio-x_b-studio-sandbox not found');
    expect(gate.checks.find((entry) => entry.stage === 'load_check')).toMatchObject({ ok: false });
    expect(gate.verified).toBe(false);
  });

  it('서비스가 꺼져 있어 재지 못한 것은 평범한 실패다(플랫폼 문제로 넘기지 않는다)', async () => {
    const { gate } = await loadGate(withWorkflow({ loadChecks: [load()] }), async () => {
      throw new SandboxError("'api' 서비스가 실행 중이 아니어서 부하 확인을 돌릴 수 없습니다 (상태: exited)");
    });

    const outcome = await gate.check();
    expect(outcome.kind).toBe('retry');
    expect(outcome.kind === 'retry' && outcome.feedback).toContain('실행 중이 아니어서');
    expect(gate.platformFailure).toBeUndefined();
    expect(gate.attempts).toBe(1);
  });

  it('부하 확인을 지원하지 않는 제공자에서는 통과로 세지 않고 지원하지 않는다고 알린다', async () => {
    const { gate } = await loadGate(withWorkflow({ loadChecks: [load()] }), undefined);

    const outcome = await gate.check();
    expect(outcome.kind).toBe('exhausted');
    expect(outcome.kind === 'exhausted' && outcome.summary).toContain('부하 확인(workflow.loadChecks)을 지원하지 않습니다');
    expect(gate.passedStages.has('load_check')).toBe(false);
    expect(gate.verified).toBe(false);
  });

  it('결과에 시크릿 값이 섞여 있으면 가려서 남긴다', async () => {
    const target = withWorkflow({ loadChecks: [load()] });
    const workspace = new Workspace(target.root);
    const sandbox = fakeSandbox(target, [true]);
    sandbox.redact = (text) => text.replaceAll('s3cr3t-value', '[가림]');
    sandbox.runLoad = async () => {
      throw new SandboxError('부하 러너의 결과를 읽지 못했습니다', 'token=s3cr3t-value', { platform: true });
    };
    const gate = await VerificationGate.create({ project: target, sandbox, workspace, allowBreaking: false, maxVerifyAttempts: 3, fetcher: async () => ORDERS_CONTRACT, onEvent: () => {} });
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');

    await gate.check();
    expect(gate.platformFailure).toContain('[가림]');
    expect(gate.platformFailure).not.toContain('s3cr3t-value');
    expect(JSON.stringify(gate.checks)).not.toContain('s3cr3t-value');
  });

  it('가볍게 확인(light)에서는 재지 않고 건너뛴 단계로 남긴다', async () => {
    const target = withWorkflow({ loadChecks: [load()] });
    const workspace = new Workspace(target.root);
    const sandbox = fakeSandbox(target, [true]);
    let called = 0;
    sandbox.runLoad = async () => {
      called += 1;
      return measured();
    };
    const gate = await VerificationGate.create({ project: target, sandbox, workspace, allowBreaking: false, maxVerifyAttempts: 3, verify: 'light', fetcher: async () => ORDERS_CONTRACT, onEvent: () => {} });
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');

    expect(await gate.check()).toEqual({ kind: 'pass' });
    expect(called).toBe(0);
    expect(gate.skippedStages).toContain('load_check');
    expect(gate.passedStages.has('load_check')).toBe(false);
  });
});

describe('확인 선언의 변경은 사용자가 허용한 요청에서만 그 실행의 검증에 쓴다 (ADR-164)', () => {
  const unit = { name: 'unit', service: 'api', command: ['./gradlew', 'test'], maxAttempts: 1 };
  const failing = (command: string[]): ExecResult => (command.includes('./gradlew') ? { exitCode: 1, stdout: '', stderr: 'FAILED' } : { exitCode: 0, stdout: '', stderr: '' });

  it('허용이 없으면 에이전트가 고친 선언을 쓰지 않고, 왜 그런지와 다음에 할 일을 모델에게 알린다', async () => {
    const target = withWorkflow({ tests: [unit] });
    // 에이전트가 실패하는 테스트를 항상 통과하는 명령으로 바꿨다
    const { gate, workspace, commands } = await setup(target, { exec: failing });
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
    await workspace.write(SPEC_FILE, studioYaml({ tests: [{ ...unit, command: ['true'] }] }));

    const outcome = await gate.check();
    expect(outcome.kind).toBe('retry');
    // 시작할 때의 명령으로 돌았다
    expect(commands).toEqual([['./gradlew', 'test']]);
    expect(outcome.kind === 'retry' && outcome.feedback).toContain('이번 실행에서 studio.yaml의 확인 선언을 바꿨지만(변경: 테스트 unit) 이 검증은 실행을 시작할 때의 선언으로 돌았습니다');
    expect(outcome.kind === 'retry' && outcome.feedback).toContain("'확인 선언 변경 허용'을 켜고 다시 요청해 달라");
    expect(gate.checks.some((check) => check.name === 'declared-checks')).toBe(false);
  });

  it('허용 없이 시도를 다 쓰면 사용자에게 보이는 사유에 빠져나오는 길을 적는다', async () => {
    const target = withWorkflow({ tests: [unit] });
    const { gate, workspace } = await setup(target, { exec: failing });
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
    await workspace.write(SPEC_FILE, studioYaml({}));

    await gate.check();
    await gate.check();
    const outcome = await gate.check();
    expect(outcome.kind).toBe('exhausted');
    expect(outcome.kind === 'exhausted' && outcome.summary).toContain("확인의 선언을 바꾸려던 것이면 '확인 선언 변경 허용'을 켜고 다시 요청하세요(이번 실행에서 바뀐 선언: 삭제: 테스트 unit)");
  });

  it('선언이 바뀌지 않았으면 실패 안내에 아무것도 덧붙이지 않는다', async () => {
    const target = withWorkflow({ tests: [unit] });
    const { gate, workspace } = await setup(target, { exec: failing });
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
    await workspace.write(SPEC_FILE, studioYaml({ tests: [unit] }));

    const outcome = await gate.check();
    expect(outcome.kind === 'retry' && outcome.feedback).not.toContain('확인 선언');
  });

  it('허용하면 바뀐 선언으로 검증하고, 무엇이 바뀌었는지 리뷰 단계에 남긴다', async () => {
    const target = withWorkflow({ tests: [unit] });
    const latest = { tests: [{ ...unit, command: ['./gradlew', 'test', '--tests', 'OrderTest'] }, { name: 'lint', service: 'api', command: ['lint'], maxAttempts: 1 }] };
    const { gate, workspace, commands } = await setup(target, { allowCheckChanges: true });
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
    await workspace.write(SPEC_FILE, studioYaml(latest));

    expect(await gate.check()).toEqual({ kind: 'pass' });
    expect(commands).toEqual(expect.arrayContaining([['./gradlew', 'test', '--tests', 'OrderTest'], ['lint']]));
    expect(commands).toHaveLength(2);
    const record = gate.checks.find((check) => check.name === 'declared-checks');
    expect(record).toMatchObject({ stage: 'review', ok: true });
    expect(record?.detail).toBe('사용자가 허용해 바뀐 확인 선언으로 검증했습니다 — 추가: 테스트 lint · 변경: 테스트 unit');
    expect(gate.passedStages.has('test')).toBe(true);
  });

  it('허용하면 지운 확인은 돌지 않고, 지웠다는 사실이 남는다', async () => {
    const target = withWorkflow({ tests: [unit] });
    const { gate, workspace, commands } = await setup(target, { exec: failing, allowCheckChanges: true });
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
    await workspace.write(SPEC_FILE, studioYaml({}));

    expect(await gate.check()).toEqual({ kind: 'pass' });
    expect(commands).toEqual([]);
    expect(gate.checks.find((check) => check.name === 'declared-checks')?.detail).toContain('삭제: 테스트 unit');
    // 돌지 않은 단계가 통과로 남지 않는다
    expect(gate.passedStages.has('test')).toBe(false);
  });

  it('허용해도 실행 정책(바꿀 수 있는 파일 수 등)은 실행을 시작할 때의 것이다', async () => {
    const target = withWorkflow({ tests: [unit], maxChangedFiles: 1 });
    const { gate, workspace } = await setup(target, { allowCheckChanges: true });
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
    await workspace.write('api/src/Item.java', 'class Item {}\n');
    await workspace.write(SPEC_FILE, studioYaml({ tests: [unit], maxChangedFiles: 100, loadChecks: [] }));

    const outcome = await gate.check();
    expect(outcome.kind).toBe('retry');
    expect(gate.checks.some((check) => check.stage === 'review' && !check.ok)).toBe(true);
  });

  it('허용했는데 선언이 그대로면 기록을 남기지 않는다', async () => {
    const target = withWorkflow({ tests: [unit] });
    const { gate, workspace } = await setup(target, { allowCheckChanges: true });
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
    await workspace.write(SPEC_FILE, studioYaml({ tests: [unit] }));

    expect(await gate.check()).toEqual({ kind: 'pass' });
    expect(gate.checks.some((check) => check.name === 'declared-checks')).toBe(false);
  });

  it('허용했는데 설정을 읽지 못하면 옛 선언으로 조용히 통과시키지 않고 실패로 알린다', async () => {
    const target = withWorkflow({ tests: [unit] });
    const { gate, workspace } = await setup(target, { allowCheckChanges: true });
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
    // command가 빠져 형식 검사에 걸리는 studio.yaml
    await workspace.write(
      SPEC_FILE,
      `version: 1
name: orders
services:
  api: { source: managed, template: spring-boot, path: api, port: 8080, preview: openapi, contract: { extract: /v3/api-docs } }
workflow:
  tests:
    - name: unit
      service: api
`,
    );

    const outcome = await gate.check();
    expect(outcome.kind).toBe('retry');
    const record = gate.checks.find((check) => check.name === 'declared-checks');
    expect(record).toMatchObject({ stage: 'review', ok: false });
    expect(record?.detail).toContain('다시 읽지 못해 바뀐 확인 선언으로 검증하지 못했습니다');
    expect(record?.detail).toContain('workflow.tests.0.command');
    expect(gate.passedStages.has('review')).toBe(false);
  });

  it('시도마다 선언을 다시 본다: 첫 시도에 고친 선언이 둘째 시도에 또 바뀌면 그것으로 돈다', async () => {
    const target = withWorkflow({ tests: [unit] });
    const { gate, workspace, commands } = await setup(target, { exec: failing, allowCheckChanges: true });
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
    await workspace.write(SPEC_FILE, studioYaml({ tests: [{ ...unit, command: ['./gradlew', 'broken'] }] }));

    expect((await gate.check()).kind).toBe('retry');
    await workspace.write(SPEC_FILE, studioYaml({ tests: [{ ...unit, command: ['lint'] }] }));
    expect(await gate.check()).toEqual({ kind: 'pass' });
    expect(commands).toEqual([['./gradlew', 'broken'], ['lint']]);
  });

  it('허용 없이 평가 자산 선언을 지우면 약해진 선언으로 리뷰 단계가 실패한다(#767)', async () => {
    const target = withWorkflow({ evaluationAssets: ['tests/acceptance'] });
    const { gate, workspace } = await setup(target);
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
    await workspace.write(SPEC_FILE, studioYaml({}));

    const outcome = await gate.check();
    expect(outcome.kind).toBe('retry');
    const check = gate.checks.find((entry) => entry.name === 'weakened-declarations');
    expect(check).toMatchObject({ stage: 'review', ok: false, attempts: 1 });
    expect(check?.detail).toContain('삭제: 평가 자산 tests/acceptance');
    expect(check?.detail).toContain('되돌리세요');
    expect(check?.detail).toContain("'확인 선언 변경 허용'을 켜고 다시 요청해 달라");
  });

  it('허용 없이 테스트 선언 하나를 지우면 약해진 선언으로 리뷰 단계가 실패한다(#767)', async () => {
    const lint = { name: 'lint', service: 'api', command: ['lint'], maxAttempts: 1 };
    const target = withWorkflow({ tests: [unit, lint] });
    const { gate, workspace, commands } = await setup(target);
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
    await workspace.write(SPEC_FILE, studioYaml({ tests: [unit] }));

    const outcome = await gate.check();
    expect(outcome.kind).toBe('retry');
    // 이번 검증은 시작할 때의 선언으로 돌았다
    expect(commands).toEqual([['./gradlew', 'test'], ['lint']]);
    expect(gate.checks.find((entry) => entry.name === 'weakened-declarations')?.detail).toContain('삭제: 테스트 lint');
  });

  it('허용 없이 보호 경로를 더하는 것은 약해진 것이 아니므로 그대로 통과한다', async () => {
    const target = withWorkflow({ protectedPaths: ['.env'] });
    const { gate, workspace } = await setup(target);
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
    await workspace.write(SPEC_FILE, studioYaml({ protectedPaths: ['.env', 'api/src'] }));

    expect(await gate.check()).toEqual({ kind: 'pass' });
    expect(gate.checks.some((entry) => entry.name === 'weakened-declarations')).toBe(false);
  });

  it('허용하면 약해진 실행 정책도 리뷰 기록에 함께 남긴다', async () => {
    const target = withWorkflow({ evaluationAssets: ['tests/acceptance'] });
    const { gate, workspace } = await setup(target, { allowCheckChanges: true });
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
    await workspace.write(SPEC_FILE, studioYaml({}));

    expect(await gate.check()).toEqual({ kind: 'pass' });
    const record = gate.checks.find((entry) => entry.name === 'declared-checks');
    expect(record).toMatchObject({ stage: 'review', ok: true, attempts: 1 });
    expect(record?.detail).toContain('삭제: 평가 자산 tests/acceptance');
  });

  it('declarationBaseline이 있으면 프로젝트에 덧입힌 완료 검사를 약화로 세지 않는다(#767)', async () => {
    const fileWorkflow = { required: ['plan', 'implement', 'run', 'contract_check', 'review', 'checkpoint'], tests: [unit] } as WorkflowSpec;
    // withDoneTests와 같은 규칙으로 완료 검사를 덧입힌 세션 프로젝트(required에 test가 생기고 done-card-1이 더해진다)
    const overlaid = {
      ...fileWorkflow,
      required: ['plan', 'implement', 'run', 'contract_check', 'test', 'review', 'checkpoint'],
      tests: [...fileWorkflow.tests!, { name: 'done-card-1', service: 'api', command: ['sh', '-c', 'echo done'], maxAttempts: 1 }],
    } as WorkflowSpec;
    const target = withWorkflow(overlaid);
    const { gate, workspace } = await setup(target, { declarationBaseline: fileWorkflow });
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
    // 파일의 선언은 그대로다(덧입힌 값이 아니다)
    await workspace.write(SPEC_FILE, studioYaml(fileWorkflow));

    expect(await gate.check()).toEqual({ kind: 'pass' });
    expect(gate.checks.some((entry) => entry.name === 'weakened-declarations')).toBe(false);
  });

  it('카드 맥락(declarationBaseline)에서도 studio.yaml이 링크면 읽을 수 없게 바꾼 것으로 실패한다(#767)', async () => {
    const fileWorkflow = { tests: [unit] } as WorkflowSpec;
    const overlaid = { ...fileWorkflow, tests: [...fileWorkflow.tests!, { name: 'done-card-1', service: 'api', command: ['sh', '-c', 'echo done'], maxAttempts: 1 }] } as WorkflowSpec;
    const target = withWorkflow(overlaid);
    const { gate, workspace } = await setup(target, { declarationBaseline: fileWorkflow });
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
    await symlink(path.join(target.root, 'api/src/Order.java'), path.join(target.root, SPEC_FILE));
    workspace.trackExternalChanges([SPEC_FILE]);

    const outcome = await gate.check();
    expect(outcome.kind).toBe('retry');
    const check = gate.checks.find((entry) => entry.name === 'weakened-declarations');
    expect(check).toMatchObject({ stage: 'review', ok: false, attempts: 1 });
    expect(check?.detail).toContain('읽을 수 없게 바꿨습니다');
    expect(check?.detail).toContain('되돌리세요');
  });

  it('이번 실행에서 studio.yaml의 형식을 깨뜨리면 허용 없이도 약해진 선언으로 실패한다(#767)', async () => {
    const target = withWorkflow({ tests: [unit] });
    const { gate, workspace } = await setup(target);
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
    await workspace.write(SPEC_FILE, 'workflow: [unclosed');

    const outcome = await gate.check();
    expect(outcome.kind).toBe('retry');
    const check = gate.checks.find((entry) => entry.name === 'weakened-declarations');
    expect(check).toMatchObject({ stage: 'review', ok: false, attempts: 1 });
    expect(check?.detail).toContain('읽을 수 없게 바꿨습니다');
    expect(check?.detail).toContain('되돌리세요');
  });

  it('짝 없는 서로게이트가 든 선언은 명세를 읽는 단계에서 막히고(ADR-197) 게이트를 거절하지 않고 리뷰 단계 실패로 남기며, 앞의 통과가 남지 않는다', async () => {
    const target = withWorkflow({ tests: [unit] });
    const { gate, workspace } = await setup(target);
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
    expect(await gate.check()).toEqual({ kind: 'pass' });
    expect(gate.lastOutcome).toBe('pass');

    // 짝 없는 서로게이트 이스케이프(\ud800)는 Rust 읽기가 문법 오류로 거절한다(JS yaml은 짝 없는 서로게이트 글자를 만들어 네이티브 경계에서 견줄 수 없었다).
    // 어느 쪽이든 바뀐 선언이 같은 글자로 합쳐져 사라지지 않는다
    await workspace.write('api/src/Order.java', 'class Order { String memo; int n; }\n');
    await workspace.write(SPEC_FILE, studioYaml({ tests: [{ ...unit, command: ['./gradlew', 'test\uD800'] }] }));
    const outcome = await gate.check();
    expect(outcome.kind).toBe('retry');
    const check = gate.checks.find((entry) => entry.name === 'weakened-declarations');
    expect(check).toMatchObject({ stage: 'review', ok: false, attempts: 1 });
    expect(check?.detail).toContain('읽을 수 없게 바꿨습니다');
    expect(gate.lastOutcome).toBe('retry');
  });

  it('선언을 견주지 못하면(비교가 던짐) 게이트를 거절하지 않고 리뷰 단계 실패로 남기며, 앞의 통과가 남지 않는다', async () => {
    const target = withWorkflow({ tests: [unit] });
    const { gate, workspace } = await setup(target);
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
    expect(await gate.check()).toEqual({ kind: 'pass' });
    expect(gate.lastOutcome).toBe('pass');

    // 비교 판정은 네이티브라 견줄 수 없는 선언에서 던질 수 있다. YAML 읽기가 짝 없는 서로게이트를 먼저 막으므로(ADR-197) 비교 함수를 직접 던지게 한다
    vi.mocked(declaredChecks.weakenedDeclarations).mockImplementationOnce(() => {
      throw new Error('짝 없는 서로게이트가 든 선언');
    });
    await workspace.write('api/src/Order.java', 'class Order { String memo; int n; }\n');
    await workspace.write(SPEC_FILE, studioYaml({ tests: [{ ...unit, command: ['./gradlew', 'test2'] }] }));
    const outcome = await gate.check();
    expect(outcome.kind).toBe('retry');
    const check = gate.checks.find((entry) => entry.name === 'weakened-declarations');
    expect(check).toMatchObject({ stage: 'review', ok: false, attempts: 1 });
    expect(check?.detail).toContain('견주지 못했습니다');
    expect(gate.lastOutcome).toBe('retry');
  });

  it('검증 도중 던지면 앞 검증의 통과(lastOutcome)가 남지 않는다', async () => {
    const target = withWorkflow({ tests: [unit] });
    const { gate, workspace } = await setup(target);
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
    expect(await gate.check()).toEqual({ kind: 'pass' });

    workspace.changedFiles = () => {
      throw new Error('작업 공간을 읽지 못함');
    };
    await expect(gate.check()).rejects.toThrow('작업 공간을 읽지 못함');
    expect(gate.lastOutcome).toBeUndefined();
  });
});

describe('VerificationGate 평가 자산 (ADR-175)', () => {
  const ASSET_DIR = 'tests/acceptance';
  const ASSET_FILE = 'tests/acceptance/a.test.js';
  const ORIGINAL = 'expect(1).toBe(1)\n';

  /** 실행 시작 전에 있던 평가 자산을 디스크에 둔다(게이트를 만들 때 이 지문이 기준점이 된다) */
  async function seedAsset(): Promise<void> {
    await mkdir(path.join(project.root, ASSET_DIR), { recursive: true });
    await writeFile(path.join(project.root, ASSET_FILE), ORIGINAL);
  }

  const unit = { name: 'unit', service: 'api', command: ['./gradlew', 'test'], maxAttempts: 1 };

  it('테스트를 선언한 실행에서 평가 자산을 명령으로 고치면 test 단계가 실패한다(바뀐 파일 목록에 안 잡혀도)', async () => {
    await seedAsset();
    const target = withWorkflow({ tests: [unit], evaluationAssets: [ASSET_DIR] });
    const { gate, workspace, events } = await setup(target);
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
    // 서비스 안 명령(run_in_service)처럼 파일 도구·바뀐 파일 목록을 거치지 않고 디스크를 직접 고친다
    await writeFile(path.join(project.root, ASSET_FILE), 'expect(1).toBe(2)\n');

    const outcome = await gate.check();

    expect(outcome.kind).toBe('retry');
    expect(gate.verified).toBe(false);
    // 선언한 테스트는 돌아서 통과했지만, 자산이 바뀌어 그 결과를 믿을 수 없으므로 test 단계는 실패다
    expect(gate.checks.find((entry) => entry.name === 'unit')).toMatchObject({ stage: 'test', ok: true });
    expect(gate.passedStages.has('test')).toBe(false);
    const check = gate.checks.find((entry) => entry.name === 'evaluation-assets');
    expect(check).toMatchObject({ stage: 'test', ok: false });
    expect(check?.detail).toContain('평가 자산이 바뀌었습니다');
    expect(check?.detail).toContain(ASSET_FILE);
    expect(check?.detail).toContain('평가 자산은 사람이 고칩니다 — 되돌리고 구현을 고치세요');
    expect(outcome.kind === 'retry' && outcome.feedback).toContain('evaluation-assets');
    expect(events).toContainEqual({ type: 'workflow_check', check });
  });

  it('평가 자산을 되돌리면 다음 검사에서 통과한다', async () => {
    await seedAsset();
    const target = withWorkflow({ tests: [unit], evaluationAssets: [ASSET_DIR] });
    const { gate, workspace } = await setup(target, { restarts: [true, true, true, true] });
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
    await writeFile(path.join(project.root, ASSET_FILE), 'expect(1).toBe(2)\n');
    expect((await gate.check()).kind).toBe('retry');

    await writeFile(path.join(project.root, ASSET_FILE), ORIGINAL);

    expect(await gate.check()).toEqual({ kind: 'pass' });
    expect(gate.checks.find((entry) => entry.name === 'evaluation-assets')).toMatchObject({ ok: true, stage: 'test' });
    expect(gate.passedStages.has('test')).toBe(true);
  });

  it('테스트가 없으면 평가 자산 검사는 review 단계로 남아 test 단계를 채우지 않는다', async () => {
    await seedAsset();
    const target = withWorkflow({ evaluationAssets: [ASSET_DIR] });
    const { gate, workspace } = await setup(target);
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');

    expect(await gate.check()).toEqual({ kind: 'pass' });
    expect(gate.checks.find((entry) => entry.name === 'evaluation-assets')).toMatchObject({ ok: true, stage: 'review' });
    // 테스트를 돌리지 않았으므로 test 단계가 통과로 생기지 않는다
    expect(gate.passedStages.has('test')).toBe(false);
    expect(gate.passedStages.has('review')).toBe(true);
  });

  it('테스트가 없으면 바뀐 평가 자산은 review 단계 실패로 남는다', async () => {
    await seedAsset();
    const target = withWorkflow({ evaluationAssets: [ASSET_DIR] });
    const { gate } = await setup(target);
    await writeFile(path.join(project.root, ASSET_FILE), 'expect(1).toBe(2)\n');

    const outcome = await gate.check();

    expect(outcome.kind).toBe('retry');
    expect(gate.checks.find((entry) => entry.name === 'evaluation-assets')).toMatchObject({ stage: 'review', ok: false });
  });

  it('선언한 폴더에 새 파일을 더하면 실패한다', async () => {
    await seedAsset();
    const target = withWorkflow({ evaluationAssets: [ASSET_DIR] });
    const { gate } = await setup(target);
    await writeFile(path.join(project.root, ASSET_DIR, 'b.test.js'), 'expect(2).toBe(2)\n');

    const outcome = await gate.check();

    expect(outcome.kind).toBe('retry');
    expect(gate.checks.find((entry) => entry.name === 'evaluation-assets')?.detail).toContain('b.test.js');
  });

  it('선언한 폴더의 파일을 지우면 실패한다', async () => {
    await seedAsset();
    const target = withWorkflow({ evaluationAssets: [ASSET_DIR] });
    const { gate } = await setup(target);
    await rm(path.join(project.root, ASSET_FILE));

    const outcome = await gate.check();

    expect(outcome.kind).toBe('retry');
    expect(gate.checks.find((entry) => entry.name === 'evaluation-assets')?.detail).toContain(ASSET_FILE);
  });

  it('선언 밖 파일을 고쳐도 이 검사는 통과한다', async () => {
    await seedAsset();
    const target = withWorkflow({ evaluationAssets: [ASSET_DIR] });
    const { gate, workspace } = await setup(target);
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');
    await mkdir(path.join(project.root, 'notes'), { recursive: true });
    await writeFile(path.join(project.root, 'notes/readme.md'), '바뀐 메모\n');

    expect(await gate.check()).toEqual({ kind: 'pass' });
    expect(gate.checks.find((entry) => entry.name === 'evaluation-assets')).toMatchObject({ ok: true });
  });

  it('평가 자산 자리를 링크로 바꾸면 그 너머를 읽지 않고 실패한다', async () => {
    await seedAsset();
    const target = withWorkflow({ evaluationAssets: [ASSET_DIR] });
    const { gate } = await setup(target);
    await writeFile(path.join(project.root, 'outside.test.js'), ORIGINAL);
    await rm(path.join(project.root, ASSET_FILE));
    await symlink(path.join(project.root, 'outside.test.js'), path.join(project.root, ASSET_FILE));

    const outcome = await gate.check();

    expect(outcome.kind).toBe('retry');
    expect(gate.checks.find((entry) => entry.name === 'evaluation-assets')?.detail).toContain('심볼릭 링크');
  });

  it('에이전트가 실행 중 studio.yaml에서 평가 자산 선언을 지워도 시작 때의 선언으로 검사한다', async () => {
    await seedAsset();
    const target = withWorkflow({ evaluationAssets: [ASSET_DIR] });
    // 실행 중 studio.yaml에서 evaluationAssets를 지운 상태
    const reload = async () => ({ ...target, spec: { ...target.spec, workflow: {} } }) as LoadedProject;
    const { gate } = await setup(target, { reload });
    await writeFile(path.join(project.root, ASSET_FILE), 'expect(1).toBe(2)\n');

    const outcome = await gate.check();

    expect(outcome.kind).toBe('retry');
    // 테스트를 선언하지 않았으므로 review 단계로 남는다 — 시작 때의 선언(evaluationAssets)으로 검사가 돈다
    expect(gate.checks.find((entry) => entry.name === 'evaluation-assets')).toMatchObject({ stage: 'review', ok: false });
  });

  it('글자로는 같아지는 서로 다른 바이트로 자산을 바꿔도 지문이 달라 실패한다(parser differential)', async () => {
    // 0xff와 0xfe는 UTF-8로 글자로 바꾸면 같은 '�A'가 된다 — 글자 해시였다면 지문이 같아 통과한다
    expect(Buffer.from([0xff, 0x41]).toString('utf8')).toBe(Buffer.from([0xfe, 0x41]).toString('utf8'));
    await mkdir(path.join(project.root, ASSET_DIR), { recursive: true });
    await writeFile(path.join(project.root, ASSET_FILE), Buffer.from([0xff, 0x41]));
    const target = withWorkflow({ tests: [unit], evaluationAssets: [ASSET_DIR] });
    const { gate } = await setup(target);
    await writeFile(path.join(project.root, ASSET_FILE), Buffer.from([0xfe, 0x41]));

    const outcome = await gate.check();

    expect(outcome.kind).toBe('retry');
    expect(gate.checks.find((entry) => entry.name === 'evaluation-assets')).toMatchObject({ stage: 'test', ok: false });
  });

  it('테스트가 도는 동안 평가 자산을 고치면 test 단계가 실패한다(TOCTOU)', async () => {
    await seedAsset();
    const target = withWorkflow({ tests: [unit], evaluationAssets: [ASSET_DIR] });
    const { gate, workspace } = await setup(target, {
      exec: () => {
        // 선언한 테스트를 돌리는 그 사이에 자산을 고친다 — 검사 전 지문은 통과했던 상태다
        writeFileSync(path.join(project.root, ASSET_FILE), 'expect(1).toBe(2)\n');
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    });
    await workspace.write('api/src/Order.java', 'class Order { String memo; }\n');

    const outcome = await gate.check();

    expect(outcome.kind).toBe('retry');
    // 선언한 테스트는 통과했지만, 도는 사이에 바뀐 자산을 근거로 삼을 수 없으므로 test 단계는 실패다
    expect(gate.checks.find((entry) => entry.name === 'unit')).toMatchObject({ stage: 'test', ok: true });
    const check = gate.checks.find((entry) => entry.name === 'evaluation-assets');
    expect(check).toMatchObject({ stage: 'test', ok: false });
    expect(check?.detail).toContain(ASSET_FILE);
  });
});

describe('검사 전에 서비스 안의 모르는 백그라운드 프로세스(#765)', () => {
  /** strays: 샌드박스가 돌려줄 찾기 결과. 'throw'면 찾기 자체가 실패한다 */
  async function gateWithStrays(strays: Awaited<ReturnType<NonNullable<Sandbox['strayProcesses']>>> | 'throw' | undefined) {
    // api와 web 두 서비스짜리 프로젝트(가짜 orders 프로젝트는 api 하나다)
    const web = ['web', { source: 'managed', template: 'nextjs', path: 'web', port: 3000, preview: 'browser' }] as LoadedProject['managed'][number];
    const base = withWorkflow({ tests: [{ name: 'api-unit', service: 'api', command: ['./gradlew', 'test'], maxAttempts: 1 }] });
    const target = { ...base, managed: [...base.managed, web] } as LoadedProject;
    const sandbox = fakeSandbox(target, [true, true, true, true]);
    const order: string[] = [];
    const restart = sandbox.restart.bind(sandbox);
    sandbox.restart = async (service, options) => {
      order.push(`restart ${service}`);
      return restart(service, options);
    };
    sandbox.exec = async (_service, command) => {
      order.push(`exec ${command.join(' ')}`);
      return { exitCode: 0, stdout: '', stderr: '' };
    };
    if (strays !== undefined) {
      sandbox.strayProcesses = async () => {
        order.push('scan');
        if (strays === 'throw') throw new Error('도커가 응답하지 않습니다');
        return strays;
      };
    }
    const workspace = new Workspace(target.root);
    const events: AgentEvent[] = [];
    const gate = await VerificationGate.create({
      project: target,
      sandbox,
      workspace,
      allowBreaking: false,
      maxVerifyAttempts: 3,
      fetcher: async () => ORDERS_CONTRACT,
      pageFetcher: async () => ({ status: 200, text: '<h1>주문 목록</h1>' }),
      onEvent: (event) => events.push(event),
    });
    // web만 바꿨다. 지금까지는 web만 다시 띄우고 api는 그대로 둔 채 api에서 테스트를 돌렸다
    await workspace.write('web/app/page.tsx', 'export default function Page() { return <h1>주문 목록</h1>; }\n');
    return { gate, sandbox, order, events };
  }

  it('바뀌지 않은 서비스에 모르는 프로세스가 있으면 그 서비스도 테스트 전에 다시 띄우고, 무엇을 찾았는지 남긴다', async () => {
    const { gate, sandbox, order } = await gateWithStrays([{ service: 'api', processes: [{ pid: 15, command: 'sh -c while true; do cp b a; sleep 1; cp a0 a; done' }] }]);
    expect(await gate.check()).toEqual({ kind: 'pass' });
    expect([...sandbox.restarts].sort()).toEqual(['api', 'web']);
    // 찾기 → 다시 띄우기 → 테스트 순서다. 테스트가 도는 동안 그 프로세스가 파일을 바꿀 수 없다
    const test = order.findIndex((line) => line.includes('./gradlew test'));
    expect(order.indexOf('scan')).toBeLessThan(order.indexOf('restart api'));
    expect(order.indexOf('restart api')).toBeLessThan(test);
    const note = gate.checks.find((check) => check.name === 'background-processes');
    expect(note?.ok).toBe(true);
    expect(note?.detail).toContain('api');
    expect(note?.detail).toContain('while true');
  });

  it('찾을 것이 없으면 지금처럼 바뀐 서비스만 다시 띄운다', async () => {
    const { gate, sandbox } = await gateWithStrays([]);
    expect(await gate.check()).toEqual({ kind: 'pass' });
    expect(sandbox.restarts).toEqual(['web']);
    expect(gate.checks.some((check) => check.name === 'background-processes')).toBe(false);
  });

  it('셸이 없어 확인하지 못한 서비스는 다시 띄운다(모르면 멈추는 쪽)', async () => {
    const { gate, sandbox } = await gateWithStrays([{ service: 'api', error: 'sh가 없어 서비스 안의 프로세스를 확인하지 못했습니다' }]);
    expect(await gate.check()).toEqual({ kind: 'pass' });
    expect([...sandbox.restarts].sort()).toEqual(['api', 'web']);
    expect(gate.checks.find((check) => check.name === 'background-processes')?.detail).toContain('확인하지 못했습니다');
  });

  it('찾기가 실패하면 managed 서비스를 모두 다시 띄운다', async () => {
    const { gate, sandbox } = await gateWithStrays('throw');
    expect(await gate.check()).toEqual({ kind: 'pass' });
    expect([...sandbox.restarts].sort()).toEqual(['api', 'web']);
    expect(gate.checks.find((check) => check.name === 'background-processes')?.detail).toContain('도커가 응답하지 않습니다');
  });

  it('찾기를 지원하지 않는 샌드박스는 지금처럼 바뀐 서비스만 다시 띄운다', async () => {
    const { gate, sandbox } = await gateWithStrays(undefined);
    expect(await gate.check()).toEqual({ kind: 'pass' });
    expect(sandbox.restarts).toEqual(['web']);
  });
});

describe('게이트가 끝나기 전에는 통과로 보이지 않는다 (이슈 #1155)', () => {
  const FILE = 'api/src/Order.java';
  const tests = [{ name: 'unit', service: 'api', command: ['./gradlew', 'test'], maxAttempts: 1 }];

  it('서비스 확인 결과는 뒤에 검사가 더 온다고 알리고, 선언 검사가 도는 동안에는 끝났다는 이벤트가 없다', async () => {
    const target = withWorkflow({ tests });
    let seenWhileTesting: AgentEvent[] = [];
    let eventsRef: AgentEvent[] = [];
    const { gate, workspace, events } = await setup(target, {
      exec: () => {
        seenWhileTesting = [...eventsRef];
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    });
    eventsRef = events;
    await workspace.write('api/src/Payment.java', 'class Payment {}\n');
    expect(await gate.check()).toEqual({ kind: 'pass' });

    const result = seenWhileTesting.find((event) => event.type === 'verify_result');
    expect(result).toMatchObject({ type: 'verify_result', moreChecks: true });
    expect(seenWhileTesting.some((event) => event.type === 'gate_done')).toBe(false);
    expect(events.at(-1)).toEqual({ type: 'gate_done', ok: true });
  });

  it('보호 경로 확인이 실패하면 gate_done은 ok: false이고 workflow_check 뒤에 온다', async () => {
    const target = withWorkflow({ protectedPaths: ['api/src'], tests });
    const { gate, workspace, events } = await setup(target);
    await workspace.write(FILE, 'class Order { String memo; }\n');
    expect((await gate.check()).kind).toBe('retry');

    const done = events.findIndex((event) => event.type === 'gate_done');
    expect(events[done]).toEqual({ type: 'gate_done', ok: false });
    expect(events.findLastIndex((event) => event.type === 'workflow_check')).toBeLessThan(done);
    expect(events.filter((event) => event.type === 'gate_done')).toHaveLength(1);
  });

  it('가볍게 확인(light)도 같은 모양이다', async () => {
    const { gate, workspace, events } = await setup(withWorkflow({ tests }), { verify: 'light' });
    await workspace.write('api/src/Payment.java', 'class Payment {}\n');
    expect(await gate.check()).toEqual({ kind: 'pass' });
    expect(events.find((event) => event.type === 'verify_result')).toMatchObject({ moreChecks: true });
    expect(events.at(-1)).toEqual({ type: 'gate_done', ok: true });
  });

  it('서비스가 뜨지 않은 실패는 기다릴 검사가 없어 moreChecks가 없고 gate_done도 없다', async () => {
    const { gate, workspace, events } = await setup(withWorkflow({ tests }), { restarts: [false, false, false] });
    await workspace.write('api/src/Payment.java', 'class Payment {}\n');
    expect((await gate.check()).kind).toBe('retry');
    expect(events.find((event) => event.type === 'verify_result')).not.toHaveProperty('moreChecks');
    expect(events.some((event) => event.type === 'gate_done')).toBe(false);
  });

  it('검사 도중 중단되면 gate_done이 오지 않는다', async () => {
    const controller = new AbortController();
    const target = withWorkflow({ tests });
    const { gate, workspace, events } = await setup(target, {
      exec: () => {
        controller.abort();
        return { exitCode: 0, stdout: '', stderr: '' };
      },
      signal: controller.signal,
    });
    await workspace.write('api/src/Payment.java', 'class Payment {}\n');
    await expect(gate.check()).rejects.toThrow();
    expect(events.some((event) => event.type === 'gate_done')).toBe(false);
  });

  it('실패한 게이트의 피드백은 실패한 검사를 앞에 쓰고, 통과한 서비스 확인 결과는 참고로 뒤에 붙인다', async () => {
    const target = withWorkflow({ protectedPaths: ['api/src'] });
    const { gate, workspace } = await setup(target);
    await workspace.write(FILE, 'class Order { String memo; }\n');
    const outcome = await gate.check();

    expect(outcome.kind).toBe('retry');
    const feedback = outcome.kind === 'retry' ? outcome.feedback : '';
    const body = feedback.split('\n\n').slice(1).join('\n\n');
    expect(body.split('\n')[0]).toContain('실패');
    expect(body.split('\n')[0]).not.toContain('검증 통과');
    expect(feedback.indexOf('protected-paths')).toBeLessThan(feedback.indexOf('검증 통과'));
    expect(feedback).toContain('[참고] 서비스 재시작·계약 확인은 통과했습니다');
  });

  it('서비스 확인이 실패한 피드백은 그 보고서가 앞에 온다(지금과 같다)', async () => {
    const { gate, workspace } = await setup(withWorkflow({ tests }), { restarts: [false, false, false] });
    await workspace.write('api/src/Payment.java', 'class Payment {}\n');
    const outcome = await gate.check();
    const feedback = outcome.kind === 'retry' ? outcome.feedback : '';
    expect(feedback).not.toContain('[참고] 서비스 재시작');
  });
});
