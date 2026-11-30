import { beforeEach, describe, expect, it } from 'vitest';
import { containerApiRefusal, containerRunnableBackend } from './terminal-allowed';
import { modelProxyContainerUrl, modelProxyReady, modelProxyResolution } from './model-proxy-config';
import { authenticateModelProxyToken, issueModelProxyToken, resetModelProxyForTests } from './model-proxy';
import { closeSessionTerminal, disposeSessionTerminal, isTerminalRunnableBackend } from './session-terminal';

const READY = {
  B_STUDIO_MODEL_PROXY: '1',
  B_STUDIO_MODEL_PROXY_UPSTREAM: 'https://api.anthropic.com',
  B_STUDIO_MODEL_PROXY_API_KEY: 'sk-ant-test-key-0123456789',
  B_STUDIO_MODEL_PROXY_MODELS: 'claude-test-model',
  B_STUDIO_MODEL_PROXY_CONTAINER_URL: 'http://host.docker.internal:4321',
};
const SERVER = { B_STUDIO_AUTH: 'token', B_STUDIO_AUTH_SECRET: 'x'.repeat(40), B_STUDIO_AUTH_TOKENS: `alice:${'t'.repeat(30)}`, B_STUDIO_SERVER_TERMINAL: '1', B_STUDIO_TERMINAL: 'container', B_STUDIO_EXPERIMENTAL: '1' };

describe('컨테이너 터미널의 api(자체 CLI): 모델 프록시가 설정됐을 때만 연다', () => {
  it('설정이 없으면 지금처럼 거절하고, 까닭을 적는다', () => {
    expect(containerRunnableBackend('api', {})).toBe(false);
    expect(containerRunnableBackend('api')).toBe(false);
    expect(containerApiRefusal({})).toContain('B_STUDIO_MODEL_PROXY=1');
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
      { B_STUDIO_MODEL_PROXY: '' },
      { B_STUDIO_MODEL_PROXY: 'true' },
      { B_STUDIO_MODEL_PROXY: '0' },
      { B_STUDIO_MODEL_PROXY_UPSTREAM: '' },
      { B_STUDIO_MODEL_PROXY_UPSTREAM: 'not a url' },
      { B_STUDIO_MODEL_PROXY_UPSTREAM: 'ftp://api.example.com' },
      { B_STUDIO_MODEL_PROXY_UPSTREAM: 'http://api.example.com' },
      { B_STUDIO_MODEL_PROXY_UPSTREAM: 'https://user:pw@api.example.com' },
      { B_STUDIO_MODEL_PROXY_UPSTREAM: 'https://api.example.com/?x=1' },
      { B_STUDIO_MODEL_PROXY_API_KEY: '' },
      { B_STUDIO_MODEL_PROXY_API_KEY: '   ' },
      { B_STUDIO_MODEL_PROXY_MODELS: '' },
      { B_STUDIO_MODEL_PROXY_MODELS: ' , ' },
      { B_STUDIO_MODEL_PROXY_CONTAINER_URL: 'ftp://x' },
      { B_STUDIO_MODEL_PROXY_CONTAINER_URL: 'http://u:p@host.docker.internal:1' },
    ];
    for (const patch of broken) {
      expect(containerRunnableBackend('api', { ...READY, ...patch }), JSON.stringify(patch)).toBe(false);
      expect(containerApiRefusal({ ...READY, ...patch }), JSON.stringify(patch)).toBeTruthy();
    }
  });

  it('컨테이너 기준 주소: 적었으면 그것, 없으면 PORT로 host.docker.internal, 둘 다 없으면 닫는다', () => {
    const noUrl: Record<string, string> = { ...READY };
    delete noUrl.B_STUDIO_MODEL_PROXY_CONTAINER_URL;
    expect(modelProxyReady({ ...noUrl })).toBe(false);
    expect(modelProxyReady({ ...noUrl, PORT: 'abc' })).toBe(false);
    expect(modelProxyReady({ ...noUrl, PORT: '0' })).toBe(false);
    const fromPort = modelProxyResolution({ ...noUrl, PORT: '4000' });
    expect(fromPort.ready && modelProxyContainerUrl(fromPort.config)).toBe('http://host.docker.internal:4000/api/model-proxy');
    const explicit = modelProxyResolution({ ...READY, PORT: '9' });
    expect(explicit.ready && modelProxyContainerUrl(explicit.config)).toBe('http://host.docker.internal:4321/api/model-proxy');
    // 키는 설정 객체에 실리지 않는다
    expect(JSON.stringify(explicit)).not.toContain(READY.B_STUDIO_MODEL_PROXY_API_KEY);
  });

  it('isTerminalRunnableBackend: 컨테이너 방식(서버 방식 포함)에서 api는 프록시 설정이 있을 때만이다', () => {
    const container = { ...SERVER };
    expect(isTerminalRunnableBackend('api', container)).toBe(false);
    expect(isTerminalRunnableBackend('api', { ...container, ...READY })).toBe(true);
    expect(isTerminalRunnableBackend('api', { ...container, ...READY, B_STUDIO_MODEL_PROXY_API_KEY: '' })).toBe(false);
    // 개인 PC 컨테이너 방식(실험)에도 같은 규칙
    const personal = { B_STUDIO_AUTH: 'none', B_STUDIO_TERMINAL: 'container', B_STUDIO_EXPERIMENTAL: '1' };
    expect(isTerminalRunnableBackend('api', personal)).toBe(false);
    expect(isTerminalRunnableBackend('api', { ...personal, ...READY })).toBe(true);
    // 이 컴퓨터 방식은 프록시와 무관하게 열려 있다
    expect(isTerminalRunnableBackend('api', { B_STUDIO_AUTH: 'none', B_STUDIO_TERMINAL: 'host' })).toBe(true);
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
