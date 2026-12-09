import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ContainerState, InfraCheckResult, LogLine, Sandbox, ServiceEndpoint } from '@jangseung/sandbox';
import { loadProject, type LoadedProject } from '@jangseung/spec';
import { describe, expect, it } from 'vitest';
import type { OpenApiDocument } from './contract-diff';
import { servicesForFiles } from './services';
import { captureBaselines, fetchContract, findSecretLeaks, formatVerificationReport, mentionsDeletedFile, restartServicesFor, verifyChanges } from './verify';

const project = {
  root: '/tmp/orders',
  composePath: '/tmp/orders/compose.yaml',
  managed: [
    ['web', { source: 'managed', template: 'nextjs', path: 'web', port: 3000, preview: 'browser' }],
    ['api', { source: 'managed', template: 'spring-boot', path: './api/', port: 8080, preview: 'openapi', contract: { extract: '/v3/api-docs' } }],
  ],
} as unknown as LoadedProject;

const baseline: OpenApiDocument = {
  paths: { '/api/orders': { get: {} } },
  components: { schemas: { Order: { properties: { id: { type: 'integer' }, total: { type: 'integer' } } } } },
};

function fakeSandbox(failing: string[] = [], { syncFails = false } = {}): Sandbox & { restarts: string[]; calls: string[] } {
  const restarts: string[] = [];
  const calls: string[] = [];
  return {
    id: 'fake',
    project,
    restarts,
    calls,
    async start() {
      return [];
    },
    async sync(files: string[]) {
      calls.push(`sync:${files.join(',')}`);
      if (syncFails) throw new Error('60초 안에 샌드박스에 파일 변경이 반영되지 않았습니다: api/src/main/java/Order.java');
      return { elapsedMs: 1200, checks: 3 };
    },
    async restart(service: string): Promise<ServiceEndpoint> {
      restarts.push(service);
      calls.push(`restart:${service}`);
      if (failing.includes(service)) throw new Error('컨테이너가 종료됐습니다 (마지막 확인: ECONNREFUSED, 컨테이너 exited)');
      return this.endpoint(service);
    },
    async endpoint(service: string) {
      return { service, containerPort: 0, url: `http://127.0.0.1/${service}/` };
    },
    async state(): Promise<ContainerState> {
      return 'running';
    },
    async stats() {
      return [];
    },
    async *logs(): AsyncIterable<LogLine> {
      yield { service: 'api', text: 'error: cannot find symbol memo', at: new Date() };
    },
    async exec() {
      return { exitCode: 0, stdout: '', stderr: '' };
    },
    async execToFile() {
      return { exitCode: 0, stdout: '', stderr: '' };
    },
    async execFromFile() {
      return { exitCode: 0, stdout: '', stderr: '' };
    },
    redact(text: string) {
      return text;
    },
    findSecrets() {
      return [];
    },
    async callExternal() {
      return { decision: 'deny' as const, status: 404, body: '', masked: 0 };
    },
    async destroy() {},
  };
}

describe('servicesForFiles', () => {
  it('서비스 경로 접두사로 매핑하고 서비스 밖 파일은 따로 모은다', () => {
    expect(servicesForFiles(project, ['api/src/A.java', 'web/app/page.tsx', 'apiary.txt'])).toEqual({
      services: ['web', 'api'],
      unmatched: ['apiary.txt'],
    });
  });

  it('compose 파일은 어느 서비스 폴더에도 속하지 않지만 managed 서비스를 전부 다시 띄우게 한다(트러블슈팅 72)', () => {
    expect(servicesForFiles(project, ['compose.yaml'])).toEqual({ services: ['web', 'api'], unmatched: [] });
  });

  it('studio.yaml도 managed 서비스를 전부 다시 띄우게 한다', () => {
    expect(servicesForFiles(project, ['studio.yaml'])).toEqual({ services: ['web', 'api'], unmatched: [] });
  });

  it('managed 서비스가 없으면 compose·studio.yaml도 확인할 서비스가 없어 따로 모은다', () => {
    const empty = { ...project, managed: [] } as unknown as typeof project;
    expect(servicesForFiles(empty, ['compose.yaml', 'studio.yaml'])).toEqual({ services: [], unmatched: ['compose.yaml', 'studio.yaml'] });
  });

  describe('includes(ADR-139, 도그푸딩 마찰 119): 서비스 폴더 밖이지만 같은 빌드에 포함되는 경로', () => {
    const commerce: LoadedProject = {
      ...project,
      managed: [
        ['commerce', { source: 'managed', template: 'spring-boot', path: 'commerce', port: 8080, preview: 'openapi', includes: ['media'] }],
        ['web', { source: 'managed', template: 'nextjs', path: 'web', port: 3000, preview: 'browser' }],
      ],
    } as unknown as LoadedProject;

    it('includes로 선언한 폴더 밖 경로도 그 서비스 소유로 본다', () => {
      expect(servicesForFiles(commerce, ['media/src/main/java/Shorts.java'])).toEqual({ services: ['commerce'], unmatched: [] });
    });

    it('includes 폴더 밖의 다른 파일은 여전히 매인 곳이 없는 파일로 모은다', () => {
      expect(servicesForFiles(commerce, ['scripts/run.sh'])).toEqual({ services: [], unmatched: ['scripts/run.sh'] });
    });

    it('두 서비스가 같은 경로를 선언하면(공유 라이브러리 등) 겹치는 파일은 둘 다 재시작 대상으로 본다', () => {
      const overlapping: LoadedProject = {
        ...project,
        managed: [
          ['commerce', { source: 'managed', template: 'spring-boot', path: 'commerce', port: 8080, preview: 'openapi', includes: ['shared'] }],
          ['web', { source: 'managed', template: 'nextjs', path: 'web', port: 3000, preview: 'browser', includes: ['shared'] }],
        ],
      } as unknown as LoadedProject;
      expect(servicesForFiles(overlapping, ['shared/types.ts'])).toEqual({ services: ['commerce', 'web'], unmatched: [] });
    });
  });
});

describe('verifyChanges', () => {
  it('바뀐 서비스만 재시작하고, 선택 필드 추가는 통과시킨다', async () => {
    const sandbox = fakeSandbox();
    const after = structuredClone(baseline);
    after.components!.schemas!.Order!.properties!.memo = { type: 'string' };

    const report = await verifyChanges({
      sandbox,
      project,
      changedFiles: ['api/src/main/java/Order.java'],
      baselines: new Map([['api', baseline]]),
      allowBreaking: false,
      fetcher: async () => after,
    });

    expect(sandbox.calls).toEqual(['sync:api/src/main/java/Order.java', 'restart:api']);
    expect(report.ok).toBe(true);
    expect(formatVerificationReport(report, { allowBreaking: false })).toContain('샌드박스 파일 반영 확인: 1.2초');
    expect(report.contracts[0]?.changes.map((c) => c.target)).toEqual(['Order.memo']);
  });

  it('계약 추출 경로가 서비스 밖 호스트로 풀리면 요청하지 않고 실패로 본다(#1187)', async () => {
    // new URL은 `\\`를 `/`로 읽고 탭·줄바꿈을 지운다. "/"로 시작하고 "//"로 시작하지 않는 스펙 검사를 통과한 뒤 다른 호스트가 된다
    for (const extract of ['/\\example.com/v3/api-docs', '/\t/example.com/v3/api-docs', '/\n/example.com/']) {
      const fetched: string[] = [];
      const offHost = { ...project, managed: project.managed.map(([name, service]) => [name, { ...service, contract: { extract } }]) } as unknown as LoadedProject;
      const fetcher = async (url: string) => {
        fetched.push(url);
        return baseline;
      };
      const baselines = await captureBaselines(fakeSandbox(), offHost, fetcher);
      const report = await verifyChanges({ sandbox: fakeSandbox(), project: offHost, changedFiles: ['api/src/main/java/Order.java'], baselines, allowBreaking: false, fetcher });
      expect(fetched).toEqual([]);
      expect(baselines.size).toBe(0);
      expect(report.ok).toBe(false);
      expect(report.contracts[0]?.error).toContain('서비스 밖');
    }
  });

  it('계약을 가져올 때 서비스가 다른 호스트로 넘기는 리다이렉트를 따라가지 않는다(#1187)', async () => {
    // 경로가 서비스 안이어도 서비스가 302로 다른 곳을 가리키면 호스트가 그곳에 요청하게 된다. 게이트의 다른 요청처럼 따라가지 않는다
    const listen = (server: Server) => new Promise<string>((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)));
    let outsideHits = 0;
    const outside = createServer((_req, res) => {
      outsideHits += 1;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(baseline));
    });
    const outsideUrl = await listen(outside);
    const service = createServer((_req, res) => {
      res.statusCode = 302;
      res.setHeader('location', `${outsideUrl}/v3/api-docs`);
      res.end();
    });
    const serviceUrl = await listen(service);
    try {
      await expect(fetchContract(`${serviceUrl}/v3/api-docs`)).rejects.toThrow('HTTP 302');
      expect(outsideHits).toBe(0);
    } finally {
      await new Promise((resolve) => service.close(resolve));
      await new Promise((resolve) => outside.close(resolve));
    }
  });

  it('허용하지 않았는데 호환을 깨면 실패로 본다', async () => {
    const after = structuredClone(baseline);
    delete after.components!.schemas!.Order!.properties!.total;

    const options = {
      sandbox: fakeSandbox(),
      project,
      changedFiles: ['api/src/main/java/Order.java'],
      baselines: new Map([['api', baseline]]),
      fetcher: async () => after,
    };
    expect((await verifyChanges({ ...options, allowBreaking: false })).ok).toBe(false);
    expect((await verifyChanges({ ...options, allowBreaking: true })).ok).toBe(true);
  });

  it('호환 깨짐을 막은 안내는 요청 글이 아니라 허용 표시가 없었다고 말한다(#1197)', async () => {
    // 터미널 경로는 사람이 삭제를 분명히 요청해도 허용 표시가 없다. "요청에 명시되지 않았다"는 사람의 요청과 맞지 않는다
    const after = structuredClone(baseline);
    delete after.components!.schemas!.Order!.properties!.total;
    const report = await verifyChanges({ sandbox: fakeSandbox(), project, changedFiles: ['api/src/main/java/Order.java'], baselines: new Map([['api', baseline]]), fetcher: async () => after, allowBreaking: false });
    const text = formatVerificationReport(report, { allowBreaking: false });
    expect(text).not.toContain('요청에 삭제·변경이 명시되지 않았으므로');
    expect(text).toContain('이 요청은 호환을 깨는 변경을 허용하지 않았습니다');
    expect(text).toContain('사람이 요청한 변경이면 되돌리지 말고 그 사실을 알리세요');
    expect(formatVerificationReport(report, { allowBreaking: true })).not.toContain('허용하지 않았습니다');
  });

  it('샌드박스가 파일 변경을 보지 못하면 재시작하지 않고 실패한다', async () => {
    const sandbox = fakeSandbox([], { syncFails: true });
    const report = await verifyChanges({
      sandbox,
      project,
      changedFiles: ['api/src/main/java/Order.java'],
      baselines: new Map([['api', baseline]]),
      allowBreaking: false,
      fetcher: async () => baseline,
    });

    expect(report.ok).toBe(false);
    expect(sandbox.restarts).toEqual([]);
    expect(formatVerificationReport(report, { allowBreaking: false })).toContain('파일 반영 확인 실패');
  });

  it('꺼 둔 서비스는 계약도 확인하지 않는다(재시작을 안 했으니 확인할 수 없다)', async () => {
    const sandbox = fakeSandbox();
    const off = { ...project, offServices: new Set(['api']) } as unknown as LoadedProject;

    const report = await verifyChanges({ sandbox, project: off, changedFiles: ['api/src/main/java/Order.java'], baselines: new Map([['api', baseline]]), allowBreaking: false });

    expect(report.contracts).toEqual([]);
    expect(report.skippedOff).toEqual(['api']);
    expect(report.ok).toBe(true);
  });

  it('재시작에 실패하면 마지막 로그를 담고 그 서비스의 계약은 건너뛴다', async () => {
    const report = await verifyChanges({
      sandbox: fakeSandbox(['api']),
      project,
      changedFiles: ['api/src/main/java/Order.java'],
      baselines: new Map([['api', baseline]]),
      allowBreaking: false,
      fetcher: async () => {
        throw new Error('호출되면 안 됩니다');
      },
    });

    expect(report.ok).toBe(false);
    expect(report.contracts).toEqual([]);
    const text = formatVerificationReport(report, { allowBreaking: false });
    expect(text).toContain('api: 준비 실패');
    expect(text).toContain('cannot find symbol memo');
  });
});

describe('restartServicesFor', () => {
  const deletedV2 = 'api/src/main/resources/db/migration/V2__memo.sql';

  /** V1만 남고 V2는 지워진 작업 복사본 */
  async function projectWithDeletedMigration(): Promise<LoadedProject> {
    const root = await mkdtemp(path.join(tmpdir(), 'restart-test-'));
    await mkdir(path.join(root, 'api/src/main/resources/db/migration'), { recursive: true });
    await writeFile(path.join(root, 'api/src/main/resources/db/migration/V1__orders.sql'), 'create table orders (id bigint);\n');
    return { ...project, root } as LoadedProject;
  }

  /** 재시작 결과를 순서대로 돌려주고, 실패하면 주어진 로그를 남기는 가짜 샌드박스 */
  function flakySandbox(outcomes: boolean[], logLine: string) {
    const base = fakeSandbox();
    const sandbox: Sandbox = {
      ...base,
      async restart(service: string) {
        base.restarts.push(service);
        if (outcomes.shift() === false) throw new Error('컨테이너가 종료됐습니다 (마지막 확인: ECONNRESET, 컨테이너 exited)');
        return base.endpoint(service);
      },
      async *logs(): AsyncIterable<LogLine> {
        yield { service: 'api', text: logLine, at: new Date() };
      },
    };
    return { sandbox, restarts: base.restarts };
  }

  it('서비스 선택(ADR-083)에서 꺼 둔 서비스는 재시작하지 않고 건너뛴 것으로 남긴다', async () => {
    const sandbox = fakeSandbox();
    const off = { ...project, offServices: new Set(['api']) } as unknown as LoadedProject;

    const report = await restartServicesFor(sandbox, off, ['web/app/page.tsx', 'api/src/main/java/Order.java']);

    expect(sandbox.restarts).toEqual(['web']);
    expect(report.restarted).toEqual([{ service: 'web', ready: true }]);
    expect(report.skippedOff).toEqual(['api']);
    expect(formatVerificationReport({ ok: true, contracts: [], secretLeaks: [], ...report }, { allowBreaking: false })).toContain('꺼 둔 서비스라 확인을 건너뜀(검증에 포함되지 않음): api');
  });

  it('지운 파일을 읽다 실패한 서비스는 잠시 뒤 한 번만 다시 재시작한다', async () => {
    const { sandbox, restarts } = flakySandbox(
      [false, true],
      '   > java.nio.file.NoSuchFileException: /app/src/main/resources/db/migration/V2__memo.sql',
    );

    const report = await restartServicesFor(sandbox, await projectWithDeletedMigration(), [deletedV2], undefined, { deletedFileRetryDelayMs: 1 });

    expect(restarts).toEqual(['api', 'api']);
    expect(report.restarted).toEqual([{ service: 'api', ready: true, retried: true }]);
    expect(formatVerificationReport({ ok: true, contracts: [], secretLeaks: [], ...report }, { allowBreaking: false })).toContain('한 번 더 재시작');
  });

  it('취소로 끊긴 재시작은 실패로 보고하지 않고 로그도 모으지 않은 채 그대로 던진다', async () => {
    const controller = new AbortController();
    const base = fakeSandbox();
    let logsRead = false;
    const sandbox: Sandbox = {
      ...base,
      async restart(service, options) {
        base.restarts.push(service);
        controller.abort(new DOMException('요청을 취소했습니다', 'AbortError'));
        options?.signal?.throwIfAborted();
        return base.endpoint(service);
      },
      async *logs(): AsyncIterable<LogLine> {
        logsRead = true;
        yield { service: 'api', text: 'unused', at: new Date() };
      },
    };

    await expect(restartServicesFor(sandbox, project, ['api/src/Order.java'], { signal: controller.signal })).rejects.toThrow('요청을 취소했습니다');
    expect(base.restarts).toEqual(['api']);
    expect(logsRead).toBe(false);
  });

  it('지운 파일과 무관한 실패는 다시 시도하지 않는다', async () => {
    const { sandbox, restarts } = flakySandbox([false, true], 'error: cannot find symbol memo');

    const report = await restartServicesFor(sandbox, await projectWithDeletedMigration(), [deletedV2], undefined, { deletedFileRetryDelayMs: 1 });

    expect(restarts).toEqual(['api']);
    expect(report.restarted[0]).toMatchObject({ service: 'api', ready: false });
    expect(report.restarted[0]?.retried).toBeUndefined();
  });

  it('메모리 한도를 넘어 종료된 서비스는 원인을 먼저 알린다', async () => {
    const { sandbox } = flakySandbox([false], 'Killed');
    sandbox.stats = async () => [{ service: 'api', state: 'exited', exitCode: 137, oomKilled: true, memoryLimitBytes: 1536 * 1024 ** 2 }];

    const report = await restartServicesFor(sandbox, await projectWithDeletedMigration(), ['api/src/main/java/Order.java']);

    expect(report.restarted[0]).toMatchObject({ service: 'api', ready: false, oomKilled: true });
    expect(report.restarted[0]?.error).toMatch(/^메모리 한도 \(1\.50GiB\)를 넘어 종료됐습니다/);
  });

  it('재시작하는 동안 막힌 외부 접속을 중복 없이 보고한다', async () => {
    const { sandbox } = flakySandbox([false], 'Error when performing the request to https://registry.example.com/pnpm.tgz');
    const recent = new Date();
    let asked: Date | undefined;
    sandbox.egressDenials = async ({ since } = {}) => {
      asked = since;
      return [
        { host: 'registry.example.com', port: 443, reason: '허용 목록에 없는 호스트나 포트', at: recent },
        { host: 'registry.example.com', port: 443, reason: '허용 목록에 없는 호스트나 포트', at: recent },
      ];
    };

    const report = await restartServicesFor(sandbox, await projectWithDeletedMigration(), ['api/src/main/java/Order.java']);

    expect(report.restarted[0]?.blockedEgress).toEqual(['registry.example.com:443 (허용 목록에 없는 호스트나 포트)']);
    // 시계 차이를 감안해 재시작 직전보다 조금 이른 시점부터 묻는다
    expect(asked!.getTime()).toBeLessThan(recent.getTime());
    expect(
      formatVerificationReport({ ok: false, sync: { elapsedMs: 0 }, restarted: report.restarted, contracts: [], unverifiedFiles: [], secretLeaks: [], skippedOff: [] }, { allowBreaking: false }),
    ).toContain(
      '막힌 외부 접속 (studio.yaml network.egress에 없는 호스트): registry.example.com:443',
    );
  });

  it('바뀐 파일에 들어간 시크릿 값을 이름으로 찾고, 게이트 보고에 값은 넣지 않는다', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'secret-leak-'));
    await mkdir(path.join(root, 'api/src'), { recursive: true });
    await writeFile(path.join(root, 'api/src/PaymentClient.java'), 'class PaymentClient { String key = "sk_live_1234567890"; }\n');
    await writeFile(path.join(root, 'api/src/Order.java'), 'class Order { String key = System.getenv("PAYMENT_API_KEY"); }\n');
    const sandbox = { findSecrets: (text: string) => (text.includes('sk_live_1234567890') ? ['PAYMENT_API_KEY'] : []) } as unknown as Sandbox;

    const leaks = await findSecretLeaks(sandbox, root, ['api/src/PaymentClient.java', 'api/src/Order.java', 'api/src/Deleted.java']);

    expect(leaks).toEqual([{ file: 'api/src/PaymentClient.java', secrets: ['PAYMENT_API_KEY'] }]);
    const text = formatVerificationReport({ ok: false, sync: { elapsedMs: 0 }, restarted: [], contracts: [], unverifiedFiles: [], secretLeaks: leaks, skippedOff: [] }, { allowBreaking: false });
    expect(text).toContain('시크릿 값이 파일에 들어갔습니다: api/src/PaymentClient.java (PAYMENT_API_KEY)');
    expect(text).not.toContain('sk_live_1234567890');
  });

  it('로그에 지운 파일 이름과 "없음" 오류가 함께 나올 때만 해당한다', () => {
    const deleted = ['api/src/main/resources/db/migration/V2__memo.sql'];
    expect(mentionsDeletedFile(['java.nio.file.NoSuchFileException: /app/src/main/resources/db/migration/V2__memo.sql'], deleted)).toBe(true);
    expect(mentionsDeletedFile(["stat: can't stat 'V2__memo.sql': No such file or directory"], deleted)).toBe(true);
    expect(mentionsDeletedFile(['Flyway migrated V2__memo.sql'], deleted)).toBe(false);
    expect(mentionsDeletedFile(['java.nio.file.NoSuchFileException: /app/other.sql'], deleted)).toBe(false);
  });
});

describe('restartServicesFor와 systemPackages(ADR-137)', () => {
  it('실행 중에 studio.yaml에 systemPackages를 더하면, 세션 시작 때 읽은 project가 아니라 다시 읽은 선언으로 Dockerfile을 맞춘다', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'b-studio-syspkg-reload-'));
    await mkdir(path.join(root, 'api'), { recursive: true });
    const spec = (extra: string) => `version: 1\nname: x\nservices:\n  api: { source: managed, template: spring-boot, path: api, port: 8080, preview: openapi${extra} }\n`;
    await writeFile(path.join(root, 'studio.yaml'), spec(''));
    await writeFile(path.join(root, 'compose.yaml'), 'services:\n  api: { build: { context: ./api, dockerfile: Dockerfile.b-studio } }\n');
    await writeFile(path.join(root, 'api/Dockerfile.b-studio'), 'FROM eclipse-temurin:21-jdk\n\nWORKDIR /workspace\n');
    const stale = await loadProject(root);
    // 에이전트가 실행 중에 선언을 더한다. stale에는 이 선언이 없다
    await writeFile(path.join(root, 'studio.yaml'), spec(', systemPackages: [ffmpeg]'));

    await restartServicesFor(fakeSandbox(), stale, ['studio.yaml']);

    expect(await readFile(path.join(root, 'api/Dockerfile.b-studio'), 'utf8')).toContain('apt-get install -y --no-install-recommends ffmpeg');
  });
});

describe('restartServicesFor와 실행 중 바뀐 includes(도그푸딩 마찰 121)', () => {
  it('실행 중 studio.yaml에 includes를 더하면, 세션 시작 때 읽은 project가 아니라 다시 읽은 선언으로 소유를 판정한다', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'b-studio-includes-reload-'));
    await mkdir(path.join(root, 'api'), { recursive: true });
    await mkdir(path.join(root, 'media'), { recursive: true });
    const spec = (extra: string) => `version: 1\nname: x\nservices:\n  api: { source: managed, template: spring-boot, path: api, port: 8080, preview: openapi${extra} }\n`;
    await writeFile(path.join(root, 'studio.yaml'), spec(''));
    await writeFile(path.join(root, 'compose.yaml'), 'services:\n  api: { build: ./api }\n');
    const stale = await loadProject(root);
    await writeFile(path.join(root, 'studio.yaml'), spec(', includes: [media]'));
    await writeFile(path.join(root, 'media/Shorts.java'), 'class Shorts {}\n');

    const sandbox = fakeSandbox();
    const report = await restartServicesFor(sandbox, stale, ['studio.yaml', 'media/Shorts.java']);

    expect(report.unverifiedFiles).not.toContain('media/Shorts.java');
    expect(sandbox.restarts).toContain('api');
  });
});

describe('restartServicesFor·verifyChanges와 형식이 틀린 studio.yaml(도그푸딩 마찰 131)', () => {
  const spec = (autoPageChecks: string) =>
    `version: 1\nname: x\nservices:\n  web: { source: managed, template: nextjs, path: web, port: 3000, preview: browser }\nworkflow:\n  autoPageChecks: ${autoPageChecks}\n`;
  const validAutoPageChecks = '{ service: web, mode: http }';
  const brokenAutoPageChecks = '[web]'; // 실측: 객체 대신 배열을 써 스키마에 맞지 않음(BE-commerce 세션 pay-2-5b640fd3)

  async function brokenProject(): Promise<{ root: string; stale: LoadedProject }> {
    const root = await mkdtemp(path.join(tmpdir(), 'b-studio-spec-error-'));
    await mkdir(path.join(root, 'web'), { recursive: true });
    await writeFile(path.join(root, 'studio.yaml'), spec(validAutoPageChecks));
    await writeFile(path.join(root, 'compose.yaml'), 'services:\n  web: { build: ./web }\n');
    const stale = await loadProject(root);
    await writeFile(path.join(root, 'studio.yaml'), spec(brokenAutoPageChecks));
    return { root, stale };
  }

  it('에이전트가 실행 중 studio.yaml을 스키마에 맞지 않게 바꾸면, 조용히 옛 설정으로 넘어가지 않고 specError로 알린다', async () => {
    const { stale } = await brokenProject();
    const sandbox = fakeSandbox();

    const report = await restartServicesFor(sandbox, stale, ['studio.yaml']);

    expect(report.specError).toContain('studio.yaml 형식이 올바르지 않습니다');
    expect(report.specError).toContain('workflow.autoPageChecks');
    // 읽지 못해도 재시작 자체는 옛 project로 최대한 계속한다(서비스를 멈추지 않는다)
    expect(sandbox.restarts).toContain('web');
  });

  it('verifyChanges는 studio.yaml이 스키마에 맞지 않으면 ok:false로 게이트를 실패시키고, 고치면 통과한다', async () => {
    const { root, stale } = await brokenProject();
    const sandbox = fakeSandbox();

    const failed = await verifyChanges({ sandbox, project: stale, changedFiles: ['studio.yaml'], baselines: new Map(), allowBreaking: false });
    expect(failed.ok).toBe(false);
    expect(failed.specError).toContain('workflow.autoPageChecks');
    expect(formatVerificationReport(failed, { allowBreaking: false })).toContain('studio.yaml 형식이 올바르지 않아 이전 설정으로 재시작했습니다');

    // 안내를 보고 고치면(객체로 되돌리면) 같은 project에서 다시 검증했을 때 통과한다
    await writeFile(path.join(root, 'studio.yaml'), spec(validAutoPageChecks));
    const fixed = await verifyChanges({ sandbox, project: stale, changedFiles: ['studio.yaml'], baselines: new Map(), allowBreaking: false });
    expect(fixed.ok).toBe(true);
    expect(fixed.specError).toBeUndefined();
  });
});

describe('restartServicesFor와 compose에 새로 생긴 부가 서비스(도그푸딩 마찰 138, ADR-146)', () => {
  /**
   * api(managed)가 있는 compose에, 에이전트가 실행 중 mediamtx(아무도 depends_on으로 기대지 않는다 — 실측:
   * BE-commerce의 MediaMTX는 commerce의 훅을 부르는 반대 방향이라 depends_on이 없다)를 더한다. stale에는
   * 이 서비스가 없다
   */
  async function projectWithNewAddon(): Promise<{ root: string; stale: LoadedProject }> {
    const root = await mkdtemp(path.join(tmpdir(), 'b-studio-addon-'));
    await mkdir(path.join(root, 'api'), { recursive: true });
    await writeFile(path.join(root, 'studio.yaml'), 'version: 1\nname: x\nservices:\n  api: { source: managed, template: spring-boot, path: api, port: 8080, preview: openapi }\n');
    await writeFile(path.join(root, 'compose.yaml'), 'services:\n  api: { build: ./api }\n');
    const stale = await loadProject(root);
    await writeFile(path.join(root, 'compose.yaml'), 'services:\n  api: { build: ./api }\n  mediamtx: { image: bluenviron/mediamtx:latest }\n');
    return { root, stale };
  }

  /** fakeSandbox에 ensureInfra를 더한다. outcome이 없으면 기본으로 missing을 모두 성공적으로 올린다 */
  function sandboxWithEnsureInfra(outcome?: (services: readonly string[]) => InfraCheckResult): Sandbox & { ensureInfraCalls: string[][] } {
    const base = fakeSandbox();
    const ensureInfraCalls: string[][] = [];
    return {
      ...base,
      ensureInfraCalls,
      async ensureInfra(services: readonly string[]): Promise<InfraCheckResult> {
        ensureInfraCalls.push([...services]);
        return outcome ? outcome(services) : { ok: true, recovered: [...services] };
      },
    };
  }

  it('compose가 바뀌어 새로 생긴 부가 서비스는 아무도 depends_on으로 기대지 않아도 이 세션의 compose 프로젝트에 올린다', async () => {
    const { stale } = await projectWithNewAddon();
    const sandbox = sandboxWithEnsureInfra();

    const report = await restartServicesFor(sandbox, stale, ['compose.yaml']);

    expect(sandbox.ensureInfraCalls).toEqual([['mediamtx']]);
    expect(report.addedAddons).toEqual(['mediamtx']);
    expect(formatVerificationReport({ ok: true, contracts: [], secretLeaks: [], ...report }, { allowBreaking: false })).toContain(
      '새로 생긴 부가 서비스를 켰습니다(끄려면 서비스 메뉴에서): mediamtx',
    );
  });

  it('사람이 꺼 둔 서비스(ADR-083)는 새로 생겨도 올리지 않는다', async () => {
    const { stale } = await projectWithNewAddon();
    // project.offServices는 세션이 시작할 때(또는 선택을 마지막으로 계산했을 때)의 compose 서비스 전체에서
    // 고른 것이라, 보통 그때 없던 mediamtx가 여기 들어 있을 수는 없다. 그래도 사람이 이 서비스를 명시적으로
    // 꺼 둔 경우(서비스 메뉴에서 끈 뒤 바로 compose가 또 바뀐 경우 등)를 가정해 확인한다
    const off = { ...stale, offServices: new Set(['mediamtx']) } as unknown as LoadedProject;
    const sandbox = sandboxWithEnsureInfra();

    const report = await restartServicesFor(sandbox, off, ['compose.yaml']);

    expect(sandbox.ensureInfraCalls).toEqual([]);
    expect(report.addedAddons).toBeUndefined();
  });

  it('compose가 바뀌지 않은 재시작(studio.yaml만)은 부가 서비스를 다시 확인하지 않는다', async () => {
    const { stale } = await projectWithNewAddon();
    const sandbox = sandboxWithEnsureInfra();

    await restartServicesFor(sandbox, stale, ['studio.yaml']);

    expect(sandbox.ensureInfraCalls).toEqual([]);
  });

  it('ensureInfra가 없는 제공자는 건너뛴다(쿠버네티스 등)', async () => {
    const { stale } = await projectWithNewAddon();
    const sandbox = fakeSandbox(); // ensureInfra 없음

    const report = await restartServicesFor(sandbox, stale, ['compose.yaml']);

    expect(report.addedAddons).toBeUndefined();
    expect(report.addonError).toBeUndefined();
  });

  it('부가 서비스를 올리지 못하면 addonError로 남기지만, managed 서비스 재시작은 그대로 진행한다', async () => {
    const { stale } = await projectWithNewAddon();
    const sandbox = sandboxWithEnsureInfra(() => ({ ok: false, recovered: [], missing: ['mediamtx'], reason: '이미지를 받지 못했습니다' }));

    const report = await restartServicesFor(sandbox, stale, ['compose.yaml']);

    expect(report.addedAddons).toBeUndefined();
    expect(report.addonError).toBe('이미지를 받지 못했습니다');
    expect(report.restarted.some((check) => check.service === 'api' && check.ready)).toBe(true);
  });
});
