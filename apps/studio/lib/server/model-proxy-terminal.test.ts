import { beforeEach, describe, expect, it } from 'vitest';
import { containerApiRefusal, containerRunnableBackend } from './terminal-allowed';
import { modelProxyReady, modelProxyResolution } from './model-proxy-config';
import { modelProxyContainerUrl } from './model-proxy-listener';
import { authenticateModelProxyToken, issueModelProxyToken, resetModelProxyForTests } from './model-proxy';
import { closeSessionTerminal, disposeSessionTerminal, isTerminalRunnableBackend } from './session-terminal';

const READY = {
  JANGSEUNG_MODEL_PROXY: '1',
  JANGSEUNG_MODEL_PROXY_UPSTREAM: 'https://api.anthropic.com',
  JANGSEUNG_MODEL_PROXY_API_KEY: 'sk-ant-test-key-0123456789',
  JANGSEUNG_MODEL_PROXY_MODELS: 'claude-test-model',
};
const SERVER = { JANGSEUNG_AUTH: 'token', JANGSEUNG_AUTH_SECRET: 'x'.repeat(40), JANGSEUNG_AUTH_TOKENS: `alice:${'t'.repeat(30)}`, JANGSEUNG_SERVER_TERMINAL: '1', JANGSEUNG_TERMINAL: 'container', JANGSEUNG_EXPERIMENTAL: '1' };

describe('컨테이너 터미널의 api(자체 CLI): 모델 프록시가 설정됐을 때만 연다', () => {
  it('설정이 없으면 지금처럼 거절하고, 까닭을 적는다', () => {
    expect(containerRunnableBackend('api', {})).toBe(false);
    expect(containerRunnableBackend('api')).toBe(false);
    expect(containerApiRefusal({})).toContain('JANGSEUNG_MODEL_PROXY=1');
  });

  it('설정이 모두 맞으면 api를 열고, 다른 백엔드의 판정은 그대로다', () => {
    expect(containerRunnableBackend('api', READY)).toBe(true);
    expect(containerApiRefusal(READY)).toBeUndefined();
    expect(containerRunnableBackend('codex', {})).toBe(true);
    expect(containerRunnableBackend('claude-code', {})).toBe(true);
    for (const unknown of ['gemini', 'commandcode', 'opencode', 'demo', '', 'API', 'Api']) expect(containerRunnableBackend(unknown, READY), unknown).toBe(false);
  });

  it('설정이 하나라도 빠졌거나 틀리면 닫는다(허용 목록)', () => {
    const broken: Array<Record<string, string>> = [
      { JANGSEUNG_MODEL_PROXY: '' },
      { JANGSEUNG_MODEL_PROXY: 'true' },
      { JANGSEUNG_MODEL_PROXY: '0' },
      { JANGSEUNG_MODEL_PROXY_UPSTREAM: '' },
      { JANGSEUNG_MODEL_PROXY_UPSTREAM: 'not a url' },
      { JANGSEUNG_MODEL_PROXY_UPSTREAM: 'ftp://api.example.com' },
      { JANGSEUNG_MODEL_PROXY_UPSTREAM: 'http://api.example.com' },
      { JANGSEUNG_MODEL_PROXY_UPSTREAM: 'https://user:pw@api.example.com' },
      { JANGSEUNG_MODEL_PROXY_UPSTREAM: 'https://api.example.com/?x=1' },
      { JANGSEUNG_MODEL_PROXY_API_KEY: '' },
      { JANGSEUNG_MODEL_PROXY_API_KEY: '   ' },
      { JANGSEUNG_MODEL_PROXY_MODELS: '' },
      { JANGSEUNG_MODEL_PROXY_MODELS: ' , ' },
    ];
    for (const patch of broken) {
      expect(containerRunnableBackend('api', { ...READY, ...patch }), JSON.stringify(patch)).toBe(false);
      expect(containerApiRefusal({ ...READY, ...patch }), JSON.stringify(patch)).toBeTruthy();
    }
  });

  it('컨테이너 기준 주소는 전용 귀의 포트다(본 서버 PORT·옛 CONTAINER_URL 설정을 읽지 않는다). 키는 설정 결과에 실리지 않는다', () => {
    expect(modelProxyContainerUrl(41234)).toBe('http://host.docker.internal:41234/api/model-proxy');
    // 본 서버 PORT나 옛 주소 설정이 있어도 설정 판정은 그것에 기대지 않는다
    expect(modelProxyReady({ ...READY, PORT: '9', JANGSEUNG_MODEL_PROXY_CONTAINER_URL: 'ftp://x' })).toBe(true);
    const resolution = modelProxyResolution(READY);
    expect(JSON.stringify(resolution)).not.toContain(READY.JANGSEUNG_MODEL_PROXY_API_KEY);
  });

  it('isTerminalRunnableBackend: 컨테이너 방식(서버 방식 포함)에서 api는 프록시 설정이 있을 때만이다', () => {
    const container = { ...SERVER };
    expect(isTerminalRunnableBackend('api', container)).toBe(false);
    expect(isTerminalRunnableBackend('api', { ...container, ...READY })).toBe(true);
    expect(isTerminalRunnableBackend('api', { ...container, ...READY, JANGSEUNG_MODEL_PROXY_API_KEY: '' })).toBe(false);
    // 개인 PC 컨테이너 방식(실험)에도 같은 규칙
    const personal = { JANGSEUNG_AUTH: 'none', JANGSEUNG_TERMINAL: 'container', JANGSEUNG_EXPERIMENTAL: '1' };
    expect(isTerminalRunnableBackend('api', personal)).toBe(false);
    expect(isTerminalRunnableBackend('api', { ...personal, ...READY })).toBe(true);
    // 이 컴퓨터 방식은 프록시와 무관하게 열려 있다
    expect(isTerminalRunnableBackend('api', { JANGSEUNG_AUTH: 'none', JANGSEUNG_TERMINAL: 'host' })).toBe(true);
  });
});

describe('세션 토큰은 터미널을 닫거나 세션이 멈추면 거둔다', () => {
  beforeEach(() => resetModelProxyForTests());

  it('터미널 닫기: 그 세션의 토큰만 무효가 되고 다른 세션의 토큰은 그대로다. 터미널이 없어도 거둔다', () => {
    const mine = issueModelProxyToken({ sessionId: 'sess-a', alive: () => true });
    const other = issueModelProxyToken({ sessionId: 'sess-b', alive: () => true });
    closeSessionTerminal('sess-a');
    expect(authenticateModelProxyToken(mine)).toBeUndefined();
    expect(authenticateModelProxyToken(other)?.sessionId).toBe('sess-b');
  });

  it('세션이 멈출 때(컨테이너 정리)도 거둔다', async () => {
    const token = issueModelProxyToken({ sessionId: 'sess-c', alive: () => true });
    await disposeSessionTerminal('sess-c', 'studio-c', { remove: async () => undefined } as never);
    expect(authenticateModelProxyToken(token)).toBeUndefined();
  });
});
