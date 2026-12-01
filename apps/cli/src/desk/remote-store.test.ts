import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadStoredSession, removeStoredSession, saveStoredSession } from './remote-store';

const posix = process.platform !== 'win32';
const A = 'http://a.example:3000';
const B = 'https://b.example';
const COOKIE = 'b_studio_session=abc.sig';
let root: string;
let dir: string;
let remote: string;
let file: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'desk-remote-store-'));
  dir = join(root, 'cfg');
  remote = join(dir, 'remote');
  file = join(remote, 'sessions.json');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** 올바른 폴더(0700)와 파일(0600)을 직접 만들어 내용만 바꿔 시험한다 */
function plant(content: string, mode = 0o600): void {
  mkdirSync(remote, { recursive: true, mode: 0o700 });
  chmodSync(remote, 0o700);
  writeFileSync(file, content, { mode });
  chmodSync(file, mode);
}

describe('저장', () => {
  it('폴더는 0700, 파일은 0600으로 만들고 접근 토큰 같은 다른 값은 담지 않는다', () => {
    const before = process.umask(0);
    try {
      expect(saveStoredSession(dir, A, { cookie: COOKIE, expiresAt: 5_000 })).toEqual({ saved: true, warnings: [] });
    } finally {
      process.umask(before);
    }
    if (posix) {
      expect(statSync(remote).mode & 0o777).toBe(0o700);
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ version: 1, origins: { [A]: { cookie: COOKIE, expiresAt: 5_000 } } });
    // 임시 파일이 남지 않는다
    expect(readdirSync(remote)).toEqual(['sessions.json']);
  });

  it('서버별로 따로 저장하고 다른 서버의 항목을 지우지 않는다', () => {
    saveStoredSession(dir, A, { cookie: 'b_studio_session=one' });
    saveStoredSession(dir, B, { cookie: 'b_studio_session=two' });
    expect(loadStoredSession(dir, A).session?.cookie).toBe('b_studio_session=one');
    expect(loadStoredSession(dir, B).session?.cookie).toBe('b_studio_session=two');
    expect(removeStoredSession(dir, A)).toMatchObject({ removed: true });
    expect(loadStoredSession(dir, A).session).toBeUndefined();
    expect(loadStoredSession(dir, B).session?.cookie).toBe('b_studio_session=two');
  });

  it('이상한 쿠키 값(줄바꿈·세미콜론·다른 이름)은 저장하지 않는다', () => {
    for (const cookie of ['b_studio_session=a\r\nX: 1', 'b_studio_session=a;b', 'other=abc', 'b_studio_session=']) {
      expect(saveStoredSession(dir, A, { cookie }).saved).toBe(false);
    }
    expect(existsSync(dir)).toBe(false);
  });

  it('출처가 정리된 꼴이 아니면 저장하지 않는다', () => {
    expect(saveStoredSession(dir, 'http://a.example:3000/path', { cookie: COOKIE }).saved).toBe(false);
    expect(saveStoredSession(dir, 'http://A.EXAMPLE:3000', { cookie: COOKIE }).saved).toBe(false);
  });

  it('남이 만든 넓은 권한의 폴더에는 쓰지 않고 까닭을 알린다', () => {
    if (!posix) return;
    mkdirSync(remote, { recursive: true });
    chmodSync(remote, 0o755);
    const result = saveStoredSession(dir, A, { cookie: COOKIE });
    expect(result.saved).toBe(false);
    expect(result.warnings.join(' ')).toContain('0700');
    expect(() => readFileSync(file)).toThrow();
  });

  it('폴더가 링크면 링크 너머에 쓰지 않는다', () => {
    const target = join(root, 'elsewhere');
    mkdirSync(target, { mode: 0o700 });
    mkdirSync(dir, { recursive: true });
    symlinkSync(target, remote);
    const result = saveStoredSession(dir, A, { cookie: COOKIE });
    expect(result.saved).toBe(false);
    expect(readdirSync(target)).toEqual([]);
  });

  it('옛 파일이 링크면 링크 너머를 건드리지 않고 파일을 새로 바꿔 쓴다', () => {
    const target = join(root, 'victim.txt');
    writeFileSync(target, 'keep me');
    mkdirSync(remote, { recursive: true, mode: 0o700 });
    chmodSync(remote, 0o700);
    symlinkSync(target, file);
    const result = saveStoredSession(dir, A, { cookie: COOKIE });
    expect(result.saved).toBe(true);
    expect(readFileSync(target, 'utf8')).toBe('keep me');
    expect(loadStoredSession(dir, A).session?.cookie).toBe(COOKIE);
  });
});

describe('읽기: 쓰지 않고 까닭을 알리는 경우', () => {
  const good = JSON.stringify({ version: 1, origins: { [A]: { cookie: COOKIE } } });

  it('올바른 파일은 읽는다(기준선)', () => {
    plant(good);
    expect(loadStoredSession(dir, A)).toEqual({ session: { cookie: COOKIE }, warnings: [] });
  });

  it('파일이 심볼릭 링크면 쓰지 않는다', () => {
    const target = join(root, 'real.json');
    writeFileSync(target, good, { mode: 0o600 });
    mkdirSync(remote, { recursive: true, mode: 0o700 });
    chmodSync(remote, 0o700);
    symlinkSync(target, file);
    const loaded = loadStoredSession(dir, A);
    expect(loaded.session).toBeUndefined();
    expect(loaded.warnings.join(' ')).toContain('링크');
  });

  it('폴더가 심볼릭 링크면 쓰지 않는다', () => {
    const target = join(root, 'elsewhere');
    mkdirSync(target, { mode: 0o700 });
    writeFileSync(join(target, 'sessions.json'), good, { mode: 0o600 });
    mkdirSync(dir, { recursive: true });
    symlinkSync(target, remote);
    const loaded = loadStoredSession(dir, A);
    expect(loaded.session).toBeUndefined();
    expect(loaded.warnings.join(' ')).toContain('링크');
  });

  it('일반 파일이 아니면(폴더) 쓰지 않는다', () => {
    mkdirSync(file, { recursive: true, mode: 0o700 });
    chmodSync(remote, 0o700);
    const loaded = loadStoredSession(dir, A);
    expect(loaded.session).toBeUndefined();
    expect(loaded.warnings.join(' ')).toContain('일반 파일이 아니라서');
  });

  it('파일 권한이 0600보다 넓으면 쓰지 않는다', () => {
    if (!posix) return;
    for (const mode of [0o644, 0o640, 0o604, 0o660]) {
      plant(good, mode);
      const loaded = loadStoredSession(dir, A);
      expect(loaded.session).toBeUndefined();
      expect(loaded.warnings.join(' ')).toContain('0600');
    }
  });

  it('폴더 권한이 0700보다 넓으면 쓰지 않는다', () => {
    if (!posix) return;
    plant(good);
    chmodSync(remote, 0o755);
    const loaded = loadStoredSession(dir, A);
    expect(loaded.session).toBeUndefined();
    expect(loaded.warnings.join(' ')).toContain('0700');
  });

  it('내용이 깨졌으면 쓰지 않는다', () => {
    for (const content of ['{not json', '[]', '{"version":2,"origins":{}}', 'null', '{"version":1}']) {
      plant(content);
      const loaded = loadStoredSession(dir, A);
      expect(loaded.session).toBeUndefined();
      expect(loaded.warnings.length).toBeGreaterThan(0);
    }
  });

  it('너무 큰 파일은 읽지 않는다', () => {
    plant(JSON.stringify({ version: 1, origins: {}, pad: 'x'.repeat(70 * 1024) }));
    const loaded = loadStoredSession(dir, A);
    expect(loaded.session).toBeUndefined();
    expect(loaded.warnings.join(' ')).toContain('너무 커서');
  });

  it('깨진 항목(이상한 쿠키·정리되지 않은 출처·잘못된 만료)만 버리고 나머지는 쓴다', () => {
    plant(
      JSON.stringify({
        version: 1,
        origins: {
          [A]: { cookie: COOKIE },
          [B]: { cookie: 'b_studio_session=x\r\nInjected: 1' },
          'http://c.example/path': { cookie: COOKIE },
          'http://d.example': { cookie: COOKIE, expiresAt: 'soon' },
          'http://e.example': { cookie: 'other=abc' },
        },
      }),
    );
    expect(loadStoredSession(dir, A).session?.cookie).toBe(COOKIE);
    expect(loadStoredSession(dir, B).session).toBeUndefined();
    expect(loadStoredSession(dir, 'http://d.example').session).toBeUndefined();
    // 정리되지 않은 출처 키는 같은 글자로 물어도 나오지 않는다
    expect(loadStoredSession(dir, 'http://c.example/path').session).toBeUndefined();
    expect(loadStoredSession(dir, A).warnings.join(' ')).toContain('깨진 항목');
  });

  it('경고 글에 쿠키 값을 싣지 않는다', () => {
    plant(JSON.stringify({ version: 1, origins: { [A]: { cookie: 'b_studio_session=SECRETVALUE\r\nX: 1' } } }));
    expect(JSON.stringify(loadStoredSession(dir, A))).not.toContain('SECRETVALUE');
  });
});

describe('만료와 출처', () => {
  it('만료 시각이 지났으면 쓰지 않는다', () => {
    saveStoredSession(dir, A, { cookie: COOKIE, expiresAt: 10_000 });
    expect(loadStoredSession(dir, A, { now: 9_999 }).session?.cookie).toBe(COOKIE);
    expect(loadStoredSession(dir, A, { now: 10_000 }).session).toBeUndefined();
    expect(loadStoredSession(dir, A, { now: 20_000 }).session).toBeUndefined();
  });

  it('만료를 모르면(없으면) 영원히 유효한 것으로 치지 않고 쓰되, 서버의 401로 지워진다', () => {
    saveStoredSession(dir, A, { cookie: COOKIE });
    expect(loadStoredSession(dir, A, { now: 9e15 }).session).toEqual({ cookie: COOKIE });
    // 401을 받은 쪽이 지운다
    expect(removeStoredSession(dir, A, { onlyIfCookie: COOKIE }).removed).toBe(true);
    expect(loadStoredSession(dir, A).session).toBeUndefined();
  });

  it('저장한 출처와 정확히 같을 때만 쓴다(스킴·포트·호스트가 다르면 다른 서버)', () => {
    saveStoredSession(dir, A, { cookie: COOKIE });
    for (const other of ['https://a.example:3000', 'http://a.example:3001', 'http://a.example', 'http://b.example:3000', 'http://a.example.evil:3000', 'http://sub.a.example:3000']) {
      expect(loadStoredSession(dir, other).session).toBeUndefined();
    }
    expect(loadStoredSession(dir, 'http://a.example:3000').session?.cookie).toBe(COOKIE);
  });

  it('Object 프로토타입 이름으로 조회해도 항목이 나오지 않는다', () => {
    saveStoredSession(dir, A, { cookie: COOKIE });
    expect(loadStoredSession(dir, '__proto__').session).toBeUndefined();
    expect(loadStoredSession(dir, 'constructor').session).toBeUndefined();
  });

  it('다른 곳에서 새로 로그인했으면(쿠키가 다르면) 지우지 않는다', () => {
    saveStoredSession(dir, A, { cookie: 'b_studio_session=new' });
    expect(removeStoredSession(dir, A, { onlyIfCookie: 'b_studio_session=old' }).removed).toBe(false);
    expect(loadStoredSession(dir, A).session?.cookie).toBe('b_studio_session=new');
  });
});

describe('지우기', () => {
  it('쓸 수 없어 버린 파일(권한이 넓은 파일)은 로그아웃 때 파일째 지운다', () => {
    if (!posix) return;
    plant(JSON.stringify({ version: 1, origins: { [A]: { cookie: COOKIE } } }), 0o644);
    removeStoredSession(dir, A);
    expect(() => readFileSync(file)).toThrow();
  });

  it('링크인 파일은 링크만 지우고 너머는 둔다', () => {
    const target = join(root, 'real.json');
    writeFileSync(target, 'keep', { mode: 0o600 });
    mkdirSync(remote, { recursive: true, mode: 0o700 });
    chmodSync(remote, 0o700);
    symlinkSync(target, file);
    removeStoredSession(dir, A);
    expect(readFileSync(target, 'utf8')).toBe('keep');
    expect(() => readFileSync(file)).toThrow();
  });
});

describe('Windows', () => {
  it('권한 비트가 없는 플랫폼은 권한 검사를 건너뛰고 링크·내용 검사는 그대로 한다', () => {
    plant(JSON.stringify({ version: 1, origins: { [A]: { cookie: COOKIE } } }), 0o644);
    expect(loadStoredSession(dir, A, { platform: 'win32' }).session?.cookie).toBe(COOKIE);
    plant('{broken');
    expect(loadStoredSession(dir, A, { platform: 'win32' }).session).toBeUndefined();
  });
});
