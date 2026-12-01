import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { preflightCodex } from './codex-auth';
import { parseCommandCodeModels, preflightCommandCode } from './commandcode-auth';
import { preflightGemini } from './gemini-auth';
import { OPENCODE_FREE_UNUSABLE_REASON, parseOpenCodeModels, preflightOpenCode } from './opencode-auth';

/**
 * 로그인 확인 명령이 실패하면 CLI의 오류 출력이 화면(계정 연결)으로 간다. CLI는 색 코드를 붙여 찍으므로
 * 그대로 옮기면 `[31m✖ [39m Not authenticated`처럼 보인다(이슈 #720). 실제 CLI 대신 같은 꼴로 실패하는 스크립트를 쓴다.
 */
let dir: string;
let failing: string;

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'b-studio-preflight-'));
  failing = path.join(dir, 'fake-cli');
  await writeFile(failing, "#!/bin/sh\nprintf -- '- Checking authentication status...\\n\\033[31m✖\\033[39m Not authenticated\\n' >&2\nexit 1\n");
  await chmod(failing, 0o755);
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe.each([
  ['Command Code', preflightCommandCode],
  ['Codex', preflightCodex],
  ['OpenCode', preflightOpenCode],
  ['Gemini', preflightGemini],
] as const)('%s 로그인 확인 실패', (_name, preflight) => {
  it('이유에 색 코드를 남기지 않고, 한국어 요약과 CLI 원문을 나눠 돌려준다', async () => {
    const result = await preflight({ command: failing, timeoutMs: 10_000 });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).not.toMatch(/\u001b|\[3\dm/);
    expect(result.summary).toMatch(/[가-힣]/);
    expect(result.summary).not.toContain('Command failed');
    expect(result.detail).toContain('✖ Not authenticated');
    expect(result.detail).not.toMatch(/\u001b/);
    // 세션 시작·CLI 명령은 지금처럼 reason 하나만 보여 준다. 요약과 원문이 모두 들어 있어야 한다
    expect(result.reason).toContain(result.summary);
    expect(result.reason).toContain('✖ Not authenticated');
  });
});

describe('계정마다 로그인 확인(#885)', () => {
  it('Codex 로그인 확인은 넘긴 환경(계정의 CODEX_HOME)으로 CLI를 부른다', async () => {
    const fake = path.join(dir, 'fake-codex-home');
    // 계정 폴더가 맞을 때만 로그인돼 있다고 답한다
    await writeFile(fake, '#!/bin/sh\n[ "$CODEX_HOME" = "/home/kim/.codex-2" ] && exit 0\nprintf "Not logged in\\n" >&2\nexit 1\n');
    await chmod(fake, 0o755);
    expect(await preflightCodex({ command: fake, timeoutMs: 10_000, env: { ...process.env, CODEX_HOME: '/home/kim/.codex-2' } })).toEqual({ ok: true });
    expect((await preflightCodex({ command: fake, timeoutMs: 10_000, env: { ...process.env, CODEX_HOME: '/elsewhere' } })).ok).toBe(false);
  });
});

// 모델 목록 파서: 화면의 모델 고르기가 쓴다(러너 시험에 있던 것을 옮겼다)
describe('parseCommandCodeModels', () => {
  it('실제 `cmd --list-models` 출력에서 그룹·무료·기본 표시를 파싱한다', async () => {
    const text = await readFile(new URL('./fixtures/commandcode-models.txt', import.meta.url), 'utf8');
    const models = parseCommandCodeModels(text);

    const byId = new Map(models.map((model) => [model.id, model]));
    // 기본 모델은 DeepSeek V4 Flash이고 Open Source 그룹이다
    expect(byId.get('deepseek/deepseek-v4-flash')).toMatchObject({ group: 'Open Source', free: false, isDefault: true });
    // 무료 표시: 설명이 FREE / id에 :free / Stealth 그룹
    expect(byId.get('poolside/laguna-s-2.1-free')?.free).toBe(true);
    expect(byId.get('inclusionai/ling-3.0-flash-sante:free')?.free).toBe(true);
    expect(byId.get('stealth/space-bunny-alpha')).toMatchObject({ group: 'Stealth', free: true });
    // 일반 모델은 무료가 아니다
    expect(byId.get('deepseek/deepseek-v4-pro')?.free).toBe(false);
    // 꼬리말·사용 예시·첫 줄은 모델로 파싱하지 않는다
    expect(models.some((model) => model.id === 'Docs:' || model.id === 'Available' || model.id === 'cmd')).toBe(false);
    expect(models.every((model) => model.id.length > 0 && model.description.length > 0)).toBe(true);
    // 같은 id가 여러 그룹에 나와도 한 번만 남긴다
    expect(models.filter((model) => model.id === 'deepseek/deepseek-v4-flash')).toHaveLength(1);
    expect(new Set(models.map((model) => model.id)).size).toBe(models.length);
    // Decision models 그룹(예: typesafe/jev)은 채팅 모델이 아니라 목록에서 뺀다
    expect(models.some((model) => model.group.startsWith('Decision models'))).toBe(false);
    expect(byId.has('typesafe/jev')).toBe(false);
    expect(text).toContain('typesafe/jev'); // fixture에는 있지만 파서가 거른다
  });
});

describe('parseOpenCodeModels', () => {
  it('`opencode models` 출력에서 id·제공자·무료 여부·쓸 수 있는지를 파싱한다', () => {
    const text = [
      'opencode/big-pickle',
      'opencode/ling-3.0-flash-fin-free',
      'opencode/mimo-v2.6-flash-free',
      'opencode/space-bunny-free',
      'anthropic/claude-sonnet-4-6',
      '',
      'Pass the full id, or just the short name after the last "/":',
      'opencode models',
    ].join('\n');
    const models = parseOpenCodeModels(text);
    const byId = new Map(models.map((model) => [model.id, model]));

    expect(models.map((model) => model.id)).toEqual([
      'opencode/big-pickle',
      'opencode/ling-3.0-flash-fin-free',
      'opencode/mimo-v2.6-flash-free',
      'opencode/space-bunny-free',
      'anthropic/claude-sonnet-4-6',
    ]);
    // 무료 Zen 모델은 내장 도구를 끈 b-studio 구성에서 거절되므로 쓸 수 없다
    expect(byId.get('opencode/mimo-v2.6-flash-free')).toMatchObject({ provider: 'opencode', name: 'mimo-v2.6-flash-free', free: true, usable: false, reason: OPENCODE_FREE_UNUSABLE_REASON });
    expect(byId.get('opencode/space-bunny-free')).toMatchObject({ free: true, usable: false, reason: OPENCODE_FREE_UNUSABLE_REASON });
    // 무료가 아닌 opencode 모델은 지금까지 확인한 사실만으로는 쓸 수 있다고 본다
    expect(byId.get('opencode/big-pickle')).toMatchObject({ free: false, usable: true });
    expect(byId.get('opencode/big-pickle')?.reason).toBeUndefined();
    // 다른 제공자는 이 규칙의 대상이 아니다
    expect(byId.get('anthropic/claude-sonnet-4-6')).toMatchObject({ provider: 'anthropic', free: false, usable: true });
    // 안내 줄은 모델이 아니다
    expect(models).toHaveLength(5);
  });
});
