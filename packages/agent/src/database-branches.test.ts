import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ExecResult, Sandbox } from '@jangseung/sandbox';
import type { LoadedProject } from '@jangseung/spec';
import { beforeEach, describe, expect, it } from 'vitest';
import { DatabaseBranches, normalizedDumpHash } from './database-branches';

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const project = {
  databases: [['db', { engine: 'postgres', database: 'app', user: 'app', dependents: ['api'] }]],
} as unknown as LoadedProject;

/** pg_dump가 돌려줄 덤프를 차례로 꺼내고, 모든 명령을 기록하는 가짜 샌드박스 */
function fakeSandbox(dumps: string[], failing: Partial<Record<string, ExecResult>> = {}) {
  const calls: Array<{ service: string; command: string[]; input?: string; inputFile?: string; outputFile?: string }> = [];
  const sandbox = {
    async exec(service: string, command: string[]): Promise<ExecResult> {
      calls.push({ service, command });
      const failure = failing[command[0]!];
      if (failure) return failure;
      return { exitCode: 0, stdout: '', stderr: '' };
    },
    async execToFile(service: string, command: string[], outputFile: string): Promise<ExecResult> {
      calls.push({ service, command, outputFile });
      const failure = failing[command[0]!];
      if (failure) return failure;
      if (command[0] === 'pg_dump') await writeFile(outputFile, dumps.shift() ?? '', 'utf8');
      return { exitCode: 0, stdout: '', stderr: '' };
    },
    async execFromFile(service: string, command: string[], inputFile: string): Promise<ExecResult> {
      const input = await readFile(inputFile, 'utf8');
      calls.push({ service, command, inputFile, input });
      const failure = failing.load ?? failing[command[0]!];
      if (failure) return failure;
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  } as unknown as Sandbox;
  return { sandbox, calls };
}

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'db-branches-test-'));
});

const dump = (body: string, key: string) => `\\restrict ${key}\n-- PostgreSQL database dump\n${body}\n\\unrestrict ${key}\n`;

describe('DatabaseBranches', () => {
  it('체크포인트마다 덤프를 파일로 남긴다', async () => {
    const { sandbox, calls } = fakeSandbox([dump('CREATE TABLE orders ();', 'k1')]);
    const branches = new DatabaseBranches(sandbox, project, dir);

    expect(await branches.save(SHA_A)).toMatchObject([{ service: 'db', action: 'saved' }]);
    expect(await readFile(path.join(dir, 'db', `${SHA_A}.sql`), 'utf8')).toContain('CREATE TABLE orders');
    expect(calls[0]).toMatchObject({ service: 'db', command: ['pg_dump', '-U', 'app', '-d', 'app', '--no-owner', '--no-privileges'] });
    expect(calls[0]?.outputFile).toContain(`${SHA_A}.save.`);
  });

  it('서비스 선택(ADR-083)에서 꺼 둔 데이터베이스는 컨테이너가 없어 건드리지 않고 건너뛴다', async () => {
    const { sandbox, calls } = fakeSandbox([]);
    const off = { ...project, offServices: new Set(['db']) } as unknown as LoadedProject;
    const branches = new DatabaseBranches(sandbox, off, dir);

    expect(await branches.save(SHA_A)).toMatchObject([{ service: 'db', action: 'missing' }]);
    expect(await branches.restore(SHA_A)).toMatchObject({ states: [{ service: 'db', action: 'missing' }], dependents: [] });
    expect(await branches.changedSince(SHA_A)).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('지금 상태가 체크포인트와 같으면 되돌리지 않고, 서비스도 재시작하지 않는다', async () => {
    // 무작위 키만 다른 덤프는 같은 상태로 본다
    const { sandbox, calls } = fakeSandbox([dump('CREATE TABLE orders ();', 'k1'), dump('CREATE TABLE orders ();', 'k2')]);
    const branches = new DatabaseBranches(sandbox, project, dir);
    await branches.save(SHA_A);

    expect(await branches.restore(SHA_A)).toMatchObject({ states: [{ service: 'db', action: 'unchanged' }], dependents: [] });
    expect(calls.map((call) => call.command[0])).toEqual(['pg_dump', 'pg_dump']);
  });

  it('바뀌었으면 임시 DB에 덤프를 한 트랜잭션으로 넣고, 성공한 뒤에 원래 DB와 바꾼 다음 기대는 서비스를 알려 준다 (#753)', async () => {
    const saved = dump('CREATE TABLE orders ();', 'k1');
    const { sandbox, calls } = fakeSandbox([saved, dump('CREATE TABLE orders (memo text);', 'k2')]);
    const branches = new DatabaseBranches(sandbox, project, dir);
    await branches.save(SHA_A);

    expect(await branches.restore(SHA_A)).toMatchObject({ states: [{ service: 'db', action: 'restored' }], dependents: ['api'] });
    const [prepare, load, swap] = calls.slice(2);
    expect(prepare?.command).toEqual([
      'psql', '-U', 'app', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-q',
      '-c', 'DROP DATABASE IF EXISTS "app__b_studio_restore" WITH (FORCE)',
      '-c', 'CREATE DATABASE "app__b_studio_restore" OWNER "app"',
    ]);
    expect(load).toMatchObject({
      service: 'db',
      command: ['psql', '-U', 'app', '-d', 'app__b_studio_restore', '-v', 'ON_ERROR_STOP=1', '-q', '--single-transaction'],
      input: saved,
    });
    expect(load?.inputFile).toBe(path.join(dir, 'db', `${SHA_A}.sql`));
    expect(swap?.command).toEqual([
      'psql', '-U', 'app', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-q',
      '-c', 'DROP DATABASE IF EXISTS "app" WITH (FORCE)',
      '-c', 'ALTER DATABASE "app__b_studio_restore" RENAME TO "app"',
    ]);
    expect(calls).toHaveLength(5);
  });

  it('덤프를 넣다 실패하면 원래 DB는 지우지 않고 임시 DB만 치운다 (#753)', async () => {
    const { sandbox, calls } = fakeSandbox([dump('a', 'k1'), dump('b', 'k2')], {
      load: { exitCode: 3, stdout: '', stderr: 'ERROR: extension "postgis" is not available' },
    });
    const branches = new DatabaseBranches(sandbox, project, dir);
    await branches.save(SHA_A);

    expect(await branches.restore(SHA_A)).toMatchObject({ states: [{ service: 'db', action: 'failed', detail: 'ERROR: extension "postgis" is not available' }] });
    const sql = calls.flatMap((call) => call.command).filter((part) => /^(DROP|CREATE|ALTER) /.test(part));
    expect(sql).not.toContain('DROP DATABASE IF EXISTS "app" WITH (FORCE)');
    expect(sql.at(-1)).toBe('DROP DATABASE IF EXISTS "app__b_studio_restore" WITH (FORCE)');
  });

  it('임시 DB 이름은 식별자 상한(63자)을 넘지 않는다 (#753)', async () => {
    const long = 'x'.repeat(63);
    const longProject = { databases: [['db', { engine: 'postgres', database: long, user: 'app', dependents: [] }]] } as unknown as LoadedProject;
    const { sandbox, calls } = fakeSandbox([dump('a', 'k1'), dump('b', 'k2')]);
    const branches = new DatabaseBranches(sandbox, longProject, dir);
    await branches.save(SHA_A);
    await branches.restore(SHA_A);

    const temp = calls[3]?.command[4];
    expect(temp).toMatch(/__b_studio_restore$/);
    expect(temp!.length).toBeLessThanOrEqual(63);
  });

  it('저장하지 못한 체크포인트는 되돌리지 못했다고 알린다', async () => {
    const { sandbox, calls } = fakeSandbox([]);
    const branches = new DatabaseBranches(sandbox, project, dir);

    expect(await branches.restore(SHA_B)).toMatchObject({ states: [{ service: 'db', action: 'missing' }], dependents: [] });
    expect(calls).toHaveLength(0);
  });

  it('덤프에 실패하면 이유를 남기고, 복원에 실패한 데이터베이스에 기대는 서비스도 재시작 대상에 넣는다', async () => {
    const failing = { exitCode: 1, stdout: '', stderr: 'pg_dump: error: connection to server failed\n' };
    const branches = new DatabaseBranches(fakeSandbox([], { pg_dump: failing }).sandbox, project, dir);
    expect(await branches.save(SHA_A)).toEqual([{ service: 'db', action: 'failed', detail: 'pg_dump: error: connection to server failed' }]);

    const saved = fakeSandbox([dump('a', 'k1'), dump('b', 'k2')], { psql: { exitCode: 3, stdout: '', stderr: 'ERROR: syntax error' } });
    const restoring = new DatabaseBranches(saved.sandbox, project, dir);
    await restoring.save(SHA_B);
    expect(await restoring.restore(SHA_B)).toMatchObject({ states: [{ action: 'failed', detail: 'ERROR: syntax error' }], dependents: ['api'] });
  });

  it('파일은 그대로여도 데이터가 바뀌었는지 알아본다', async () => {
    const { sandbox } = fakeSandbox([dump('INSERT 1', 'k1'), dump('INSERT 1', 'k2'), dump('INSERT 2', 'k3')]);
    const branches = new DatabaseBranches(sandbox, project, dir);
    await branches.save(SHA_A);

    expect(await branches.changedSince(SHA_A)).toBe(false);
    expect(await branches.changedSince(SHA_A)).toBe(true);
  });

  it('죽은 프로세스가 남긴 임시 덤프는 저장할 때 치우고, 지금 돌고 있는 것은 남긴다', async () => {
    const { sandbox } = fakeSandbox([dump('SELECT 1;', 'k1')]);
    const folder = path.join(dir, 'db');
    await mkdir(folder, { recursive: true });
    // pid_max를 넘는 번호라 이 프로세스는 존재하지 않는다
    const orphan = path.join(folder, `${SHA_B}.save.2147483646.1.tmp`);
    const mine = path.join(folder, `${SHA_B}.changed.${process.pid}.1.tmp`);
    await writeFile(orphan, 'x', 'utf8');
    await writeFile(mine, 'x', 'utf8');

    await new DatabaseBranches(sandbox, project, dir).save(SHA_A);

    expect(existsSync(orphan)).toBe(false);
    expect(existsSync(mine)).toBe(true);
  });

  it('이름에서 pid를 읽지 못한 .tmp 파일(남의 파일일 수 있다)은 지우지 않는다', async () => {
    const { sandbox } = fakeSandbox([dump('SELECT 1;', 'k1')]);
    const folder = path.join(dir, 'db');
    await mkdir(folder, { recursive: true });
    const strangers = ['notes.tmp', `${SHA_B}.save.0x10.1.tmp`, `${SHA_B}.save.1e3.1.tmp`, `${SHA_B}.save.123.1.TMP`, `${SHA_B}.other.2147483646.1.tmp`];
    for (const name of strangers) await writeFile(path.join(folder, name), 'x', 'utf8');
    const orphan = path.join(folder, `${SHA_B}.restore.2147483646.1.tmp`);
    await writeFile(orphan, 'x', 'utf8');

    await new DatabaseBranches(sandbox, project, dir).save(SHA_A);

    for (const name of strangers) expect(existsSync(path.join(folder, name)), name).toBe(true);
    expect(existsSync(orphan)).toBe(false);
  });

  it('데이터베이스가 없는 프로젝트는 아무것도 하지 않는다', async () => {
    const { sandbox, calls } = fakeSandbox([]);
    const branches = new DatabaseBranches(sandbox, { databases: [] } as unknown as LoadedProject, dir);
    expect(branches.enabled).toBe(false);
    expect(await branches.save(SHA_A)).toEqual([]);
    expect(calls).toHaveLength(0);
  });
});

describe('normalizedDumpHash', () => {
  it('무작위 키가 들어간 restrict 줄만 빼고, 내용이 같으면 같은 해시가 된다', async () => {
    const first = path.join(dir, 'first.sql');
    const second = path.join(dir, 'second.sql');
    await writeFile(first, dump('SELECT 1;', 'one'), 'utf8');
    await writeFile(second, dump('SELECT 1;', 'two'), 'utf8');

    expect(await normalizedDumpHash(first)).toBe(await normalizedDumpHash(second));
  });

  it('줄 끝 글자나 끝 개행만 다른 덤프는 다른 해시이고, restrict 줄을 끼워도 줄 끝이 합쳐지지 않는다', async () => {
    const hashOf = async (name: string, content: string) => {
      const file = path.join(dir, name);
      await writeFile(file, content, 'utf8');
      return normalizedDumpHash(file);
    };
    const lf = await hashOf('lf.sql', 'a\nb\n');
    expect(await hashOf('crlf.sql', 'a\r\nb\n')).not.toBe(lf);
    expect(await hashOf('cr.sql', 'a\rb\n')).not.toBe(lf);
    expect(await hashOf('noeol.sql', 'a\nb')).not.toBe(lf);
    expect(await hashOf('plain.sql', 'x\r\n')).not.toBe(await hashOf('merge.sql', 'x\r\\restrict k\r\n\n'));
    expect(await hashOf('restrict.sql', 'a\n\\restrict k\nb\n')).toBe(lf);
  });
});
