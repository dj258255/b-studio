import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { describeAccount, fetchClaudeCodeModels, preflightClaudeCode } from './claude-code-shared';
import { fakeClaudeCli } from './fake-claude-cli';

// 러너 시험에 있던 로그인 확인·모델 목록 시험을 옮겼다. 이 함수들은 세션 터미널을 열기 전의 확인(studio)과 탐색형 QA가 쓴다
let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'b-studio-claude-shared-'));
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('preflightClaudeCode (claude auth status)', () => {
  it('로그인한 계정이면 이메일 없이 인증 정보만 돌려준다', async () => {
    const fake = fakeClaudeCli({ auth: { loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', subscriptionType: 'Claude Max', email: 'someone@example.com', orgName: 'Acme' } });

    const preflight = await preflightClaudeCode({ ...fake.cli });

    expect(preflight).toEqual({ ok: true, account: { subscriptionType: 'Claude Max', apiProvider: 'firstParty', apiKeySource: undefined } });
    expect(JSON.stringify(preflight)).not.toContain('someone@example.com');
    // 프롬프트를 보내지 않는다: 인증 상태 명령만 부른다
    expect(fake.authLog().args).toEqual(['auth', 'status']);
    expect(fake.logs()).toEqual([]);
    expect(describeAccount({ apiKeySource: 'ANTHROPIC_API_KEY' })).toBe('API 키 (ANTHROPIC_API_KEY)');
  });

  it('API 키로 로그인했으면 그 방식을 계정 표시에 남긴다', async () => {
    const fake = fakeClaudeCli({ auth: { loggedIn: true, authMethod: 'api_key', apiProvider: 'firstParty' } });
    const preflight = await preflightClaudeCode({ ...fake.cli });
    expect(preflight).toEqual({ ok: true, account: { subscriptionType: undefined, apiProvider: 'firstParty', apiKeySource: 'api_key' } });
  });

  it('넘긴 환경(계정의 CLAUDE_CONFIG_DIR)으로 CLI를 띄운다(#885)', async () => {
    const fake = fakeClaudeCli();
    await preflightClaudeCode({ ...fake.cli, env: { PATH: '/usr/bin', CLAUDE_CONFIG_DIR: '/home/kim/.claude-2' } });
    expect(fake.authLog().env.CLAUDE_CONFIG_DIR).toBe('/home/kim/.claude-2');
  });

  it('로그인하지 않았으면(종료 코드 1, loggedIn false) 로그인을 안내한다', async () => {
    const fake = fakeClaudeCli({ auth: { loggedIn: false, authMethod: 'none', apiProvider: 'firstParty' } });
    const preflight = await preflightClaudeCode({ ...fake.cli });
    expect(preflight).toMatchObject({ ok: false, reason: expect.stringContaining('/login') });
  });

  it('출력을 읽을 수 없으면 로그인된 것으로 보지 않는다', async () => {
    const preflight = await preflightClaudeCode({ command: process.execPath, commandArgs: ['-e', "console.log('not json')"] });
    expect(preflight).toMatchObject({ ok: false, reason: expect.stringContaining('로컬 Claude Code를 실행하지 못했습니다') });
  });

  it('실행 파일이 없으면 실패로 알린다', async () => {
    const preflight = await preflightClaudeCode({ command: path.join(dir, 'no-such-claude') });
    expect(preflight).toMatchObject({ ok: false, reason: expect.stringContaining('ENOENT') });
  });

  it('제한 시간 안에 응답하지 않으면 실패로 알리고 프로세스를 끝낸다', async () => {
    const fake = fakeClaudeCli({ authHang: true });
    const preflight = await preflightClaudeCode({ ...fake.cli, timeoutMs: 200 });
    expect(preflight).toMatchObject({ ok: false, reason: expect.stringContaining('초 안에 응답하지 않았습니다') });
  });
});

describe('fetchClaudeCodeModels', () => {
  it('공개 CLI 입출력에는 모델 목록을 묻는 방법이 없어 실패로 알린다(화면은 알려진 표로 되돌아간다)', async () => {
    const fake = fakeClaudeCli();
    await expect(fetchClaudeCodeModels({ ...fake.cli })).rejects.toThrow('모델 목록');
    // 프로세스를 띄우지도, 프롬프트를 보내지도 않는다
    expect(fake.logs()).toEqual([]);
  });
});
