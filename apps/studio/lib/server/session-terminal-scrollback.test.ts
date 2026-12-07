import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { prepareScrollback, readScrollbackFile, removeScrollbackFile, SCROLLBACK_MAX_BYTES, terminalScrollbackFile, writeScrollbackFile } from './session-terminal-scrollback';

const identity = (text: string) => text;
let dir: string;
let file: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'b-studio-scrollback-'));
  await mkdir(path.join(dir, '.git'), { recursive: true });
  file = terminalScrollbackFile(dir);
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('prepareScrollback: 정리 → 가림 → 자르기', () => {
  it('자르는 경계에 걸린 비밀 값이 조각으로 남지 않는다(가린 뒤에 자른다)', () => {
    const secret = 'correct-horse-battery-staple';
    const line = `pw: ${secret}`;
    const text = `${'head\n'.repeat(5)}${line}\n${'tail\n'.repeat(35)}`;
    // 이 상한이면 비밀 줄의 중간(battery 앞)이 자르는 자리다. 글자 단위로 먼저 자르면 가림 대상(전체 값)과 일치하지 않는 조각이 남는다
    const max = Buffer.byteLength(`${line}\n${'tail\n'.repeat(35)}`) - 12;
    const result = prepareScrollback(text, (value) => value.split(secret).join('[가림]'), max);
    expect(result).toBeDefined();
    expect(result).not.toContain('battery');
    expect(result).not.toContain('staple');
    expect(Buffer.byteLength(result!)).toBeLessThanOrEqual(max);
  });

  it('여러 줄 개인 키는 앞이 잘려도 본문이 남지 않는다(통째로 가린 뒤에 자른다)', () => {
    const body = ['MIIEvQIBADANBgkqhkiG9w0BAQEFAASC', 'KgwggSkAgEAAoIBAQC7VJTUt9Us8cKj', 'MzEfYyjiWA4R4/M2bS1GB4t7NXp98C3S'];
    const key = ['-----BEGIN PRIVATE KEY-----', ...body, '-----END PRIVATE KEY-----'].join('\n');
    const text = `${'앞줄\n'.repeat(40)}${key}\n끝\n`;
    // 개인 키 앞부분만 잘리는 상한(가리기 전 길이 기준)
    const max = Buffer.byteLength(`${body[2]}\n-----END PRIVATE KEY-----\n끝\n`) + 8;
    const result = prepareScrollback(text, identity, max);
    expect(result).toBeDefined();
    for (const line of body) expect(result).not.toContain(line);
    expect(result).not.toContain('PRIVATE KEY-----');
  });

  it('글자 사이에 낀 보이지 않는 문자로 가림을 비켜 갈 수 없다', () => {
    const token = `ghp_${'A'.repeat(10)}​${'A'.repeat(26)}`;
    const result = prepareScrollback(`값 ${token}\n`, identity);
    expect(result).not.toContain('AAAAAAAAAA');
  });

  it('세션이 아는 비밀 값을 가린다', () => {
    const result = prepareScrollback('토큰 abc-secret-value 끝\n', (text) => text.split('abc-secret-value').join('[가림]'));
    expect(result).toContain('[가림]');
    expect(result).not.toContain('abc-secret-value');
  });

  it('가림 함수가 던지면 undefined다(쓰지 않는다)', () => {
    expect(
      prepareScrollback('아무 글', () => {
        throw new Error('실패');
      }),
    ).toBeUndefined();
  });

  it('상한을 넘으면 앞 줄부터 버리고 줄 경계에서 자른다', () => {
    const lines = Array.from({ length: 100 }, (_, index) => `줄 ${String(index).padStart(3, '0')}`);
    const result = prepareScrollback(lines.join('\n'), identity, 60)!;
    expect(Buffer.byteLength(result)).toBeLessThanOrEqual(60);
    expect(result.split('\n').at(-1)).toBe('줄 099');
    for (const line of result.split('\n')) expect(line).toMatch(/^줄 \d{3}$/);
  });
});

describe('파일 읽기·쓰기·지우기', () => {
  it('쓴 파일은 0600이고 폴더는 0700이며 임시 파일이 남지 않는다. 다시 읽힌다', async () => {
    await writeScrollbackFile(file, '내용\n');
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await stat(path.dirname(file))).mode & 0o777).toBe(0o700);
    expect(await readScrollbackFile(file)).toBe('내용\n');
  });

  it('.git이 없으면(지운 세션 폴더) 만들지 않고 던진다', async () => {
    const gone = path.join(dir, 'gone-session');
    await expect(writeScrollbackFile(terminalScrollbackFile(gone), 'x')).rejects.toThrow();
    await expect(lstat(gone)).rejects.toThrow();
  });

  it('저장 파일이 링크면 쓰지 않고 읽지 않는다. 링크 너머는 그대로다', async () => {
    const outside = path.join(dir, 'outside.txt');
    await writeFile(outside, '밖');
    await mkdir(path.dirname(file), { recursive: true });
    await symlink(outside, file);
    await expect(writeScrollbackFile(file, '덮어쓰기')).rejects.toThrow();
    expect(await readScrollbackFile(file)).toBeUndefined();
    expect(await readFile(outside, 'utf8')).toBe('밖');
  });

  it('폴더가 링크면 쓰지 않고 읽지 않는다', async () => {
    const elsewhere = path.join(dir, 'elsewhere');
    await mkdir(elsewhere);
    await writeFile(path.join(elsewhere, 'screen.txt'), '밖의 글');
    await mkdir(path.dirname(path.dirname(file)), { recursive: true });
    await symlink(elsewhere, path.dirname(file));
    await expect(writeScrollbackFile(file, '쓰기')).rejects.toThrow();
    expect(await readScrollbackFile(file)).toBeUndefined();
    expect(await readFile(path.join(elsewhere, 'screen.txt'), 'utf8')).toBe('밖의 글');
  });

  it('상한을 넘는 파일은 읽지 않는다. 상한 그대로는 읽는다', async () => {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, 'a'.repeat(SCROLLBACK_MAX_BYTES + 1));
    expect(await readScrollbackFile(file)).toBeUndefined();
    await writeFile(file, 'a'.repeat(SCROLLBACK_MAX_BYTES));
    expect((await readScrollbackFile(file))?.length).toBe(SCROLLBACK_MAX_BYTES);
  });

  it('일반 파일이 아니면(폴더) 읽지 않는다', async () => {
    await mkdir(file, { recursive: true });
    expect(await readScrollbackFile(file)).toBeUndefined();
  });

  it('지우기: 일반 파일만 지운다. 링크는 건드리지 않고 너머의 파일도 그대로다. 폴더도 지우지 않는다', async () => {
    await writeScrollbackFile(file, '글');
    await removeScrollbackFile(file);
    await expect(lstat(file)).rejects.toThrow();

    const outside = path.join(dir, 'outside.txt');
    await writeFile(outside, '밖');
    await symlink(outside, file);
    await removeScrollbackFile(file);
    expect((await lstat(file)).isSymbolicLink()).toBe(true);
    expect(await readFile(outside, 'utf8')).toBe('밖');
    await rm(file);

    await mkdir(path.join(file, 'inner'), { recursive: true });
    await removeScrollbackFile(file);
    expect((await lstat(path.join(file, 'inner'))).isDirectory()).toBe(true);
  });

  it('지우기: 폴더가 링크면 그 너머의 파일을 지우지 않는다', async () => {
    const elsewhere = path.join(dir, 'elsewhere');
    await mkdir(elsewhere);
    await writeFile(path.join(elsewhere, 'screen.txt'), '밖의 글');
    await mkdir(path.dirname(path.dirname(file)), { recursive: true });
    await symlink(elsewhere, path.dirname(file));
    await removeScrollbackFile(file);
    expect(await readFile(path.join(elsewhere, 'screen.txt'), 'utf8')).toBe('밖의 글');
  });
});
