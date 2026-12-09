import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { LoadedProject } from '@jangseung/spec';
import { afterEach, describe, expect, it } from 'vitest';
import { computeOffServices, readServiceSelection, serviceSelectionFor, writeServiceSelection } from './service-selection';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function stateDir(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'b-studio-services-'));
  roots.push(root);
  return path.join(root, 'projects');
}

/** commerce(managed)가 mysql에 기대고, redis·kafka는 가져왔지만 아무도 기대지 않는 프로젝트 */
const project = {
  managed: [['commerce', {}]],
  composeServices: ['commerce', 'mysql', 'redis', 'kafka'],
  dependsOn: { commerce: ['mysql'], mysql: [], redis: [], kafka: [] },
} as unknown as LoadedProject;

describe('readServiceSelection', () => {
  it('저장한 파일이 없으면 undefined다', async () => {
    expect(await readServiceSelection('orders', await stateDir())).toBeUndefined();
  });

  it('깨진 JSON이나 selected가 배열이 아니면 undefined다(기본값으로 돌아간다)', async () => {
    const dir = await stateDir();
    const { mkdir, writeFile } = await import('node:fs/promises');
    await mkdir(path.join(dir, 'orders'), { recursive: true });
    await writeFile(path.join(dir, 'orders', 'services.json'), '{not json');
    expect(await readServiceSelection('orders', dir)).toBeUndefined();

    await writeFile(path.join(dir, 'orders', 'services.json'), JSON.stringify({ selected: 'web' }));
    expect(await readServiceSelection('orders', dir)).toBeUndefined();
  });
});

describe('writeServiceSelection', () => {
  it('선택을 이름 순으로 정렬해 저장하고, 사용자 저장소가 아니라 상태 폴더에 둔다', async () => {
    const dir = await stateDir();
    await writeServiceSelection('orders', ['redis', 'commerce'], dir);

    const saved = await readServiceSelection('orders', dir);
    expect(saved?.selected).toEqual(['commerce', 'redis']);

    const raw = JSON.parse(await readFile(path.join(dir, 'orders', 'services.json'), 'utf8')) as unknown;
    expect(raw).toMatchObject({ version: 1, selected: ['commerce', 'redis'] });
  });

  it('다시 쓰면 지난 선택을 덮어쓴다', async () => {
    const dir = await stateDir();
    await writeServiceSelection('orders', ['commerce', 'mysql'], dir);
    await writeServiceSelection('orders', ['commerce'], dir);
    expect((await readServiceSelection('orders', dir))?.selected).toEqual(['commerce']);
  });

  it('같은 프로젝트로 동시에 여러 번 써도 모두 성공하고, 남은 임시 파일이 없다 (B6b 수정 2-1)', async () => {
    const dir = await stateDir();
    // 같은 프로젝트로 레인 두 개가 동시에 세션을 만들 때처럼 같은 pid에서 동시에 쓴다
    const results = await Promise.allSettled(Array.from({ length: 16 }, (_, index) => writeServiceSelection('orders', [`service-${index}`], dir)));

    // 이름이 겹치면(옛 `${file}.${pid}.tmp`) rename이 ENOENT로 깨져 여기서 실패한다
    expect(results.map((result) => (result.status === 'fulfilled' ? 'ok' : result.reason))).toEqual(Array.from({ length: 16 }, () => 'ok'));

    // 파일은 그중 하나의 온전한 JSON이다(경쟁에서도 항상 온전하다)
    const saved = await readServiceSelection('orders', dir);
    expect(saved?.selected).toHaveLength(1);
    expect(saved?.selected[0]).toMatch(/^service-\d+$/);

    // 임시 파일이 남지 않았다
    expect(await readdir(path.join(dir, 'orders'))).toEqual(['services.json']);
  });
});

describe('serviceSelectionFor', () => {
  it('저장한 선택이 없으면 기본값(관리형 + 기댐 닫힘)을 쓰고, 아무도 기대지 않는 kafka·redis는 빠진다', async () => {
    const resolved = await serviceSelectionFor(project, 'orders', await stateDir());
    expect(resolved).toEqual({ selected: ['commerce', 'mysql'], isDefault: true });
  });

  it('저장한 선택이 있으면 그것을 쓴다(개발만 프리셋처럼 mysql도 뺄 수 있다)', async () => {
    const dir = await stateDir();
    await writeServiceSelection('orders', ['commerce'], dir);
    expect(await serviceSelectionFor(project, 'orders', dir)).toEqual({ selected: ['commerce'], isDefault: false });
  });

  it('저장한 선택에 compose에서 없어진 서비스가 있으면 걸러내고, 그래도 남으면 그대로 쓴다', async () => {
    const dir = await stateDir();
    await writeServiceSelection('orders', ['commerce', 'removed-service'], dir);
    expect(await serviceSelectionFor(project, 'orders', dir)).toEqual({ selected: ['commerce'], isDefault: false });
  });

  it('저장한 선택이 전부 걸러져 하나도 안 남으면 기본값으로 돌아간다', async () => {
    const dir = await stateDir();
    await writeServiceSelection('orders', ['removed-service'], dir);
    expect(await serviceSelectionFor(project, 'orders', dir)).toEqual({ selected: ['commerce', 'mysql'], isDefault: true });
  });

  it('프로젝트마다 다른 폴더에 둬 서로 섞이지 않는다', async () => {
    const dir = await stateDir();
    await writeServiceSelection('orders', ['commerce'], dir);
    expect(await serviceSelectionFor(project, 'billing', dir)).toEqual({ selected: ['commerce', 'mysql'], isDefault: true });
  });
});

describe('serviceSelectionFor와 새로 생긴 부가 서비스(도그푸딩 마찰 138, ADR-146)', () => {
  /**
   * mediamtx가 저장된 선택 뒤에 compose에 추가된 프로젝트. 아무도(commerce도) depends_on으로 기대지 않는다
   * — 실측(BE-commerce): MediaMTX는 commerce의 훅을 부르는 반대 방향이라 depends_on이 없다. depends_on
   * 기준으로만 "새 서비스를 켤지" 판단한 첫 구현은 이 실제 사례를 놓쳤다
   */
  const withNewAddon = {
    ...project,
    composeServices: ['commerce', 'mysql', 'redis', 'kafka', 'mediamtx'],
    dependsOn: { ...project.dependsOn, mediamtx: [] },
  } as unknown as LoadedProject;

  it('known 이후에 새로 생긴 부가 서비스는 아무도 depends_on으로 기대지 않아도 기본으로 켠다(실측: mediamtx)', async () => {
    const dir = await stateDir();
    await writeServiceSelection('orders', ['commerce', 'mysql'], dir, project.composeServices);
    expect(await serviceSelectionFor(withNewAddon, 'orders', dir)).toEqual({
      selected: ['commerce', 'mediamtx', 'mysql'],
      isDefault: false,
      addedServices: ['mediamtx'],
    });
  });

  it('처음 폴더를 열 때(저장한 선택 없음)는 depends_on 없는 부가 서비스를 켜지 않는다 — ADR-083 기본값 그대로다', async () => {
    const resolved = await serviceSelectionFor(withNewAddon, 'orders', await stateDir());
    expect(resolved.selected).not.toContain('mediamtx');
    expect(resolved).toEqual({ selected: ['commerce', 'mysql'], isDefault: true });
  });

  it('known이 없는 저장 파일(이 기능이 생기기 전)은 새로 생긴 서비스를 가리지 않는다 — 사람이 끈 결정을 건드리지 않는다', async () => {
    const dir = await stateDir();
    await writeServiceSelection('orders', ['commerce', 'mysql'], dir); // known 없이 저장(예전 호출)
    expect(await serviceSelectionFor(withNewAddon, 'orders', dir)).toEqual({ selected: ['commerce', 'mysql'], isDefault: false });
  });

  it('사람이 이미 알던 서비스를 꺼 둔 선택은 known에 있어도 그대로 off로 둔다(새로 생긴 서비스와는 별개 판단)', async () => {
    const dir = await stateDir();
    // mysql을 알고 있었는데도 끈 선택(known에 mysql이 있다)
    await writeServiceSelection('orders', ['commerce'], dir, project.composeServices);
    expect(await serviceSelectionFor(withNewAddon, 'orders', dir)).toEqual({
      selected: ['commerce', 'mediamtx'],
      isDefault: false,
      addedServices: ['mediamtx'],
    });
  });
});

describe('computeOffServices', () => {
  it('선택에 없는 compose 서비스 이름을 돌려준다(managed·부가 서비스 모두, 도그푸딩 마찰 138)', () => {
    const multi = { composeServices: ['web', 'api', 'worker'] } as unknown as LoadedProject;
    expect(computeOffServices(multi, new Set(['web']))).toEqual(new Set(['api', 'worker']));
  });

  it('managed만 전부 선택했어도 아무도 선택하지 않은 부가 서비스(redis·kafka)는 off다', () => {
    expect(computeOffServices(project, new Set(['commerce', 'mysql']))).toEqual(new Set(['redis', 'kafka']));
  });

  it('전부 선택했으면 빈 집합이다', () => {
    expect(computeOffServices(project, new Set(['commerce', 'mysql', 'redis', 'kafka']))).toEqual(new Set());
  });
});
