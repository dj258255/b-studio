import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadProxyFile, proxyFilePath, ProxyFileError } from './proxy-file';

const profile = {
  id: 'claude-test',
  provider: 'anthropic',
  model: 'claude-test-model',
  label: 'Claude test',
  capabilities: ['tools'],
  contextWindow: 200000,
  pricing: { inputPerMillion: 1, outputPerMillion: 2 },
  baselineQuality: 0.9,
  baselineLatencyMs: 100,
};
const proxy = { url: 'http://host.docker.internal:4321/api/model-proxy', token: 'bsmp_' + 'a'.repeat(64) };

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'proxy-file-'));
  file = proxyFilePath(dir);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const write = (content: unknown) => writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));

describe('프록시 설정 파일(컨테이너의 자체 CLI)', () => {
  it('올바른 파일을 읽는다: 모델 설정, 프록시 주소, 세션 토큰', () => {
    write({ profile, proxy });
    const loaded = loadProxyFile(file);
    expect(loaded.profile.model).toBe('claude-test-model');
    expect(loaded.url).toBe('http://host.docker.internal:4321/api/model-proxy');
    expect(loaded.token).toBe(proxy.token);
  });

  it('주소 끝 슬래시를 뗀다', () => {
    write({ profile, proxy: { ...proxy, url: `${proxy.url}/` } });
    expect(loadProxyFile(file).url).toBe(proxy.url);
  });

  it('링크·없는 파일·JSON이 아닌 것·객체가 아닌 것은 거절한다', () => {
    expect(() => loadProxyFile(file)).toThrow(ProxyFileError);
    const real = path.join(dir, 'real.json');
    writeFileSync(real, JSON.stringify({ profile, proxy }));
    symlinkSync(real, file);
    expect(() => loadProxyFile(file)).toThrow(/링크/);
    rmSync(file);
    write('{not json');
    expect(() => loadProxyFile(file)).toThrow(/JSON/);
    write('[1]');
    expect(() => loadProxyFile(file)).toThrow(/객체/);
    write('x'.repeat(70_000));
    expect(() => loadProxyFile(file)).toThrow(/너무 큽니다/);
  });

  it('직접 연결 설정(baseUrl·apiKeyEnv)이 든 모델 설정, anthropic이 아닌 공급자는 거절한다', () => {
    write({ profile: { ...profile, baseUrl: 'http://127.0.0.1:1' }, proxy });
    expect(() => loadProxyFile(file)).toThrow(/baseUrl/);
    write({ profile: { ...profile, apiKeyEnv: 'ANTHROPIC_API_KEY' }, proxy });
    expect(() => loadProxyFile(file)).toThrow(/apiKeyEnv/);
    write({ profile: { ...profile, provider: 'openai' }, proxy });
    expect(() => loadProxyFile(file)).toThrow(/anthropic/);
  });

  it('토큰·주소가 틀리면 거절한다', () => {
    for (const bad of [{ ...proxy, token: '' }, { ...proxy, token: 'short' }, { ...proxy, token: 'a b'.repeat(10) }, { url: proxy.url }, { ...proxy, url: 'ftp://x' }, { ...proxy, url: 'http://u:p@h:1/x' }, { ...proxy, url: 'http://h:1/x?y=1' }, { ...proxy, url: 'nope' }]) {
      write({ profile, proxy: bad });
      expect(() => loadProxyFile(file), JSON.stringify(bad)).toThrow(ProxyFileError);
    }
    write({ profile });
    expect(() => loadProxyFile(file)).toThrow(/proxy/);
  });

  it('키 값이 파일에 있어도 읽은 결과에 실리지 않는다(apiKey 같은 필드는 무시한다)', () => {
    write({ profile, proxy, apiKey: 'sk-ant-should-not-matter' });
    expect(JSON.stringify(loadProxyFile(file))).not.toContain('sk-ant-should-not-matter');
  });
});
