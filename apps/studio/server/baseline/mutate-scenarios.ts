import { chmod, mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createWorld, summarizeDocker, type BaselineSnapshot, type Target, type World, type WorldOptions } from './harness';
import { normalizer } from './normalize';
import { ReadDriver, readTree, writeFixture, deadPid } from './read-scenarios';

/**
 * 보관 세션을 바꾸는 시나리오(ADR-257, #1520): 이전 서버가 남긴 멈춘 세션이 든 세션 폴더로 시작한 서버에 이름 바꾸기(PATCH)·멈추기(DELETE)·지우기(POST …/delete)를 보내
 * 상태 코드·글·판정 순서와 디스크에 남은 것을 기준 사진으로 고정한다. 읽기 시나리오(`read-scenarios.ts`)와 달리 **지운다**: 세션 폴더가 사라진다.
 *
 * 사진에는 응답(보낸 본문 글자 포함)과 세션 폴더 파일 목록(바뀐 것 포함), 보조 관찰(폴더가 남았는지), docker 호출(없어야 한다)이 든다.
 * 신뢰 기록(`.claude.json`)에 키가 있어 Rust 엔진이 501로 답하는 경우는 Node와 달라 사진이 아니라 Rust 시험(`tests/engine_mutate.rs`)이 맡는다.
 * 413도 Rust 시험만 본다(연결 처리가 Node와 같은지 확인하지 못했다).
 */
export interface MutateScenario {
  name: string;
  covers: string;
  options?: WorldOptions;
  fixtures: (world: World) => Promise<void>;
  run: (driver: MutateDriver) => Promise<void>;
}

const SECRET = 'mutate-baseline-proxy-secret-0123456789abcdef';
const SAVED_AT = '2026-11-01T10:00:00.000Z';

export class MutateDriver extends ReadDriver {
  /** 경로(세션 폴더 기준 또는 절대)가 있는지를 사진에 남긴다 */
  async observeExists(step: string, label: string, file: string): Promise<void> {
    const exists = await readdir(path.dirname(file)).then((names) => names.includes(path.basename(file)), () => false);
    this.exchanges.push({ step, method: 'OBSERVE', path: `exists:${label}`, status: 0, contentType: null, body: { exists } });
  }

  /** 세션 폴더(`world.sessionsDir`) 아래 이름 목록을 사진에 남긴다 */
  async observeSessionDirs(step: string): Promise<void> {
    const names = (await readdir(this.world.sessionsDir).catch(() => [])).sort();
    this.exchanges.push({ step, method: 'OBSERVE', path: 'sessions-dir', status: 0, contentType: null, body: { names } });
  }
}

const proxyHeaders = (user: string) => ({ 'x-b-studio-proxy-secret': SECRET, 'x-forwarded-user': user });

const label = (text: string) => JSON.stringify({ label: text });

export const mutateScenarios: MutateScenario[] = [
  {
    name: 'mutate-archived-errors',
    covers: '멈춘(보관) 세션: 이름 바꾸기는 본문이 틀리면 400(없는 id도), 올바르면 409(없는 id는 404, 61자는 길이 검사보다 409가 앞), 멈추기는 409/404, 디스크는 그대로',
    fixtures: async (world) => {
      await writeFixture(world, { dir: 'demo-alpha', id: 'alpha', savedAt: SAVED_AT }, deadPid());
    },
    run: async (driver) => {
      const patch = (step: string, id: string, body?: string) => driver.request(step, 'PATCH', `/api/sessions/${id}`, body === undefined ? {} : { body });
      await patch('올바른 label은 보관 세션이라 409', 'alpha', label('새 이름'));
      await patch('빈 label도 올바른 본문이라 409', 'alpha', label(''));
      await patch('61자 label은 길이 검사보다 보관 세션 확인이 앞이라 409', 'alpha', label('가'.repeat(61)));
      await patch('1000자 label은 본문 검사를 지나 409', 'alpha', label('가'.repeat(1000)));
      await patch('1001자 label은 본문 검사에서 400', 'alpha', label('가'.repeat(1001)));
      await patch('이모지는 한 글자로 센다: 1000개는 409', 'alpha', label('😀'.repeat(1000)));
      await patch('이모지 1001개는 400', 'alpha', label('😀'.repeat(1001)));
      await patch('결합 문자는 따로 센다: 1200글자는 400', 'alpha', label('a\u0301'.repeat(600)));
      await patch('label이 글자가 아니면 400', 'alpha', '{"label":5}');
      await patch('label이 null이면 400', 'alpha', '{"label":null}');
      await patch('label이 없으면 400', 'alpha', '{}');
      await patch('깨진 JSON은 400', 'alpha', '{"label":');
      await patch('빈 본문은 400', 'alpha', '');
      await driver.request('본문 없는 PATCH도 400', 'PATCH', '/api/sessions/alpha');
      await patch('배열은 400', 'alpha', '[]');
      await patch('null은 400', 'alpha', 'null');
      await patch('글자만 있는 JSON은 400', 'alpha', '"label"');
      await patch('없는 id + 올바른 본문은 404', 'nope', label('x'));
      await patch('없는 id + 틀린 본문은 본문 검사가 앞이라 400', 'nope', '{');
      await driver.request('있는 세션 멈추기는 409', 'DELETE', '/api/sessions/alpha');
      await driver.request('없는 세션 멈추기는 404', 'DELETE', '/api/sessions/nope');
      await driver.request('본문이 있어도 멈추기는 같다', 'DELETE', '/api/sessions/alpha', { body: '{"x":1}' });
      await driver.get('끝에 세션은 그대로', '/api/sessions/alpha');
    },
  },
  {
    name: 'delete-archived-copy',
    covers: '멈춘 복사 방식 세션 지우기: 200 {ok:true}, 세션 폴더가 사라진다, 스냅샷 404, 목록에서 빠진다, 다른 세션은 그대로, 다시 지우면 404',
    fixtures: async (world) => {
      const pid = deadPid();
      await writeFixture(world, { dir: 'demo-alpha', id: 'alpha', savedAt: SAVED_AT }, pid);
      await writeFixture(world, { dir: 'demo-bravo', id: 'bravo', savedAt: '2026-11-02T10:00:00.000Z' }, pid);
    },
    run: async (driver) => {
      await driver.observeSessionDirs('지우기 전의 세션 폴더');
      await driver.request('지우기', 'POST', '/api/sessions/alpha/delete');
      await driver.observeSessionDirs('지운 뒤의 세션 폴더');
      await driver.get('지운 세션의 스냅샷', '/api/sessions/alpha');
      await driver.get('목록에서 빠진다', '/api/sessions');
      await driver.get('다른 세션은 그대로', '/api/sessions/bravo');
      await driver.request('다시 지우면 404', 'POST', '/api/sessions/alpha/delete');
      await driver.request('없는 id는 404', 'POST', '/api/sessions/nope/delete');
    },
  },
  {
    name: 'delete-archived-local',
    covers: '멈춘 내 폴더(local) 세션 지우기: 상태 폴더(stateDir=세션 폴더)만 지워지고 사용자의 프로젝트 폴더와 그 파일은 그대로다',
    fixtures: async (world) => {
      const userProject = path.join(world.root, 'user-project');
      await mkdir(path.join(userProject, 'src'), { recursive: true });
      await writeFile(path.join(userProject, 'src/main.txt'), '사용자의 파일\n');
      const home = path.join(world.sessionsDir, 'demo-alpha');
      await writeFixture(
        world,
        {
          dir: 'demo-alpha',
          id: 'alpha',
          savedAt: SAVED_AT,
          mutate: (data) => {
            data.snapshot.workspace = 'local';
            data.snapshot.workDir = userProject;
            data.snapshot.stateDir = home;
          },
        },
        deadPid(),
      );
    },
    run: async (driver) => {
      await driver.get('지우기 전 스냅샷', '/api/sessions/alpha');
      await driver.request('지우기', 'POST', '/api/sessions/alpha/delete');
      await driver.observeExists('상태 폴더', 'session-home', path.join(driver.world.sessionsDir, 'demo-alpha'));
      await driver.observeExists('사용자 프로젝트 폴더', 'user-project', path.join(driver.world.root, 'user-project'));
      await driver.observeExists('사용자 파일', 'user-project/src', path.join(driver.world.root, 'user-project/src/main.txt'));
      await driver.get('지운 뒤 스냅샷', '/api/sessions/alpha');
    },
  },
  {
    name: 'delete-refused',
    covers: '지울 수 없는 세션(저장된 폴더가 이 세션의 폴더가 아님, 내 폴더 세션의 상태 폴더가 없음, 저장된 경로가 세션 저장소 밖): 500과 글, 아무것도 지우지 않고 표에도 남는다',
    fixtures: async (world) => {
      const pid = deadPid();
      const outside = path.join(world.root, 'elsewhere');
      await mkdir(outside, { recursive: true });
      await writeFile(path.join(outside, 'keep.txt'), '남의 파일\n');
      // 저장된 workDir이 이 세션의 폴더가 아니다
      await writeFixture(world, { dir: 'demo-alpha', id: 'alpha', savedAt: SAVED_AT, mutate: (data) => void (data.snapshot.workDir = outside) }, pid);
      // 내 폴더 세션인데 상태 폴더가 없다
      await writeFixture(world, { dir: 'demo-bravo', id: 'bravo', savedAt: '2026-11-02T10:00:00.000Z', mutate: (data) => void ((data.snapshot.workspace = 'local'), (data.snapshot.workDir = outside)) }, pid);
      // 내 폴더 세션이고 stateDir이 다른 세션 폴더를 가리킨다
      await writeFixture(
        world,
        {
          dir: 'demo-charlie',
          id: 'charlie',
          savedAt: '2026-11-03T10:00:00.000Z',
          mutate: (data) => {
            data.snapshot.workspace = 'local';
            data.snapshot.workDir = outside;
            data.snapshot.stateDir = path.join(world.sessionsDir, 'demo-alpha');
          },
        },
        pid,
      );
    },
    run: async (driver) => {
      for (const id of ['alpha', 'bravo', 'charlie']) {
        await driver.request(`${id} 지우기는 거절`, 'POST', `/api/sessions/${id}/delete`);
        await driver.get(`${id}는 표에 남는다`, `/api/sessions/${id}`);
      }
      await driver.observeSessionDirs('세션 폴더는 그대로');
      await driver.observeExists('남의 폴더', 'elsewhere', path.join(driver.world.root, 'elsewhere/keep.txt'));
    },
  },
  {
    name: 'delete-remove-fails',
    covers: '폴더 지우기가 운영체제 오류로 실패(세션 저장소가 쓰기 금지): 500, 하지만 표에서는 이미 빠져 다음 읽기는 404다(Node가 표에서 먼저 뺀다)',
    fixtures: async (world) => {
      await writeFixture(world, { dir: 'demo-alpha', id: 'alpha', savedAt: SAVED_AT }, deadPid());
    },
    run: async (driver) => {
      // 세션 폴더 안의 것은 지울 수 있지만 폴더 자신은 부모에 쓸 수 없어 지우지 못한다
      await chmod(driver.world.sessionsDir, 0o555);
      try {
        await driver.request('지우기가 실패', 'POST', '/api/sessions/alpha/delete');
      } finally {
        await chmod(driver.world.sessionsDir, 0o755);
      }
      await driver.get('표에서는 빠졌다', '/api/sessions/alpha');
      await driver.get('목록도 비었다', '/api/sessions');
      await driver.observeSessionDirs('세션 폴더 이름');
    },
  },
  {
    name: 'mutate-forbidden',
    covers: '인증(프록시)을 켜면 만든 사람과 관리자만 바꾼다: 남은 403(글에 만든 사람), 만든 사람이 없거나 빈 글자인 세션은 관리자만, 이름은 정확히 같아야 하고, 403 뒤 폴더는 그대로, 없는 세션은 권한을 지나 404',
    options: { env: { JANGSEUNG_AUTH: 'proxy', JANGSEUNG_AUTH_PROXY_SECRET: SECRET, JANGSEUNG_AUTH_ADMINS: 'root, boss' } },
    fixtures: async (world) => {
      const pid = deadPid();
      await writeFixture(world, { dir: 'demo-alpha', id: 'alpha', owner: 'dev', savedAt: SAVED_AT }, pid);
      await writeFixture(world, { dir: 'demo-bravo', id: 'bravo', savedAt: '2026-11-02T10:00:00.000Z', mutate: (data) => void delete data.snapshot.owner }, pid);
      await writeFixture(world, { dir: 'demo-charlie', id: 'charlie', savedAt: '2026-11-03T10:00:00.000Z', mutate: (data) => void (data.snapshot.owner = '') }, pid);
    },
    run: async (driver) => {
      const as = (user: string) => ({ headers: proxyHeaders(user), localToken: false });
      await driver.request('만든 사람이 멈추기: 권한을 지나 409', 'DELETE', '/api/sessions/alpha', as('dev'));
      await driver.request('남이 멈추기: 403', 'DELETE', '/api/sessions/alpha', as('eve'));
      await driver.request('대소문자가 다른 이름은 남이다: 403', 'DELETE', '/api/sessions/alpha', as('DEV'));
      await driver.request('관리자가 멈추기: 409', 'DELETE', '/api/sessions/alpha', as('boss'));
      await driver.request('남이 이름 바꾸기: 403(본문이 틀려도 권한이 앞이다)', 'PATCH', '/api/sessions/alpha', { ...as('eve'), body: '{' });
      await driver.request('만든 사람이 틀린 본문: 400', 'PATCH', '/api/sessions/alpha', { ...as('dev'), body: '{' });
      await driver.request('남이 지우기: 403', 'POST', '/api/sessions/alpha/delete', as('eve'));
      await driver.request('만든 사람이 없는 세션을 일반 사용자가 멈추기: 403', 'DELETE', '/api/sessions/bravo', as('dev'));
      await driver.request('만든 사람이 없는 세션을 관리자가 이름 바꾸기: 409', 'PATCH', '/api/sessions/bravo', { ...as('root'), body: label('x') });
      await driver.request('만든 사람이 빈 글자인 세션: 403', 'DELETE', '/api/sessions/charlie', as('dev'));
      await driver.request('없는 세션은 권한을 지나 404', 'DELETE', '/api/sessions/nope', as('eve'));
      await driver.observeSessionDirs('403 뒤에도 세션 폴더는 그대로');
      await driver.request('관리자가 남의 세션을 지운다', 'POST', '/api/sessions/alpha/delete', as('root'));
      await driver.observeSessionDirs('관리자가 지운 뒤');
      await driver.request('만든 사람이 없는 세션은 일반 사용자가 지울 수 없다', 'POST', '/api/sessions/bravo/delete', as('dev'));
    },
  },
];

/** 보관 세션을 바꾸는 시나리오 하나를 돌려 기준 사진을 만든다. `startTarget`만 바꾸면 같은 시나리오를 Node 서버와 Rust 엔진에 돌릴 수 있다 */
export async function runMutateScenario(scenario: MutateScenario, startTarget: (world: World) => Promise<Target>): Promise<BaselineSnapshot> {
  const world = await createWorld(scenario.options ?? {});
  let target: Target | undefined;
  try {
    await scenario.fixtures(world);
    const before = await readTree(world.sessionsDir);
    target = await startTarget(world);
    const driver = new MutateDriver(target.origin, world);
    await scenario.run(driver);
    await target.stop();
    target = undefined;
    const after = await readTree(world.sessionsDir);
    const changed = Object.keys({ ...before, ...after })
      .filter((file) => before[file] !== after[file])
      .sort();
    const n = normalizer(world, '\u0000none', {});
    return {
      http: n.value(driver.exchanges),
      events: { streams: driver.streams },
      disk: { files: Object.keys(after).sort(), changed },
      docker: summarizeDocker(await world.dockerCalls(), n),
    };
  } finally {
    await target?.stop();
    // 쓰기 금지로 끝난 시나리오가 임시 폴더를 지우지 못하게 되지 않도록
    await chmod(world.sessionsDir, 0o755).catch(() => {});
    await world.cleanup();
  }
}
