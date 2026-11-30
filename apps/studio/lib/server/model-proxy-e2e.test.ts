import { spawn } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error 순수 JS 스크립트(타입 선언 없음)
import { buildAgentBundle } from '../../../../scripts/build-agent-bundle.mjs';
import { createStudioHandler } from '../../server/app';
import { issueModelProxyToken, modelProxyUsage, resetModelProxyForTests, revokeModelProxyToken } from './model-proxy';

/**
 * 컨테이너에 들어갈 번들(관리 모드)을 진짜 프로세스로 띄워, 서버 프록시와 가짜 상류까지 왕복시킨다. 도커·실제 모델·3000번 포트는 쓰지 않는다.
 * 컨테이너 쪽(번들 프로세스의 환경·인자·관리 폴더·번들 파일) 어디에도 서버의 모델 키가 없고, 상류에는 서버 키가 붙어 도착하는 것을 본다
 */
const KEY = 'sk-ant-api03-E2E-OPERATOR-KEY-9f8e7d6c5b4a3210';
const MODEL = 'claude-e2e-model';
const repoRoot = path.resolve(import.meta.dirname, '../../../..');

let tmp: string;
let managed: string;
let work: string;
let bundleDir: string;
let upstream: Server;
let studio: Server;
let seen: Array<{ url: string | undefined; headers: IncomingMessage['headers']; body: string }>;
let studioPort: number;

function sse(res: import('node:http').ServerResponse): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  send('message_start', { type: 'message_start', message: { id: 'msg_e2e', type: 'message', role: 'assistant', model: MODEL, content: [], stop_reason: null, usage: { input_tokens: 123, output_tokens: 1, cache_read_input_tokens: 4, cache_creation_input_tokens: 0 } } });
  send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
  send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '프록시를 거쳐 왔습니다' } });
  send('content_block_stop', { type: 'content_block_stop', index: 0 });
  send('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 17 } });
  send('message_stop', { type: 'message_stop' });
  res.end();
}

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), 'bs-proxy-e2e-'));
  managed = path.join(tmp, 'etc-claude-code');
  work = path.join(tmp, 'workspace');
  bundleDir = path.join(tmp, 'opt-agent', 'dist');
  for (const dir of [managed, work, bundleDir]) mkdirSync(dir, { recursive: true });
  // 번들은 관리 폴더를 임시 폴더로 박아 만든다(실제 이미지는 /etc/claude-code). 네이티브 모듈은 이미지처럼 번들 옆(../native, ../../sandbox/native)에 둔다
  await buildAgentBundle({ outDir: bundleDir, managedDir: managed });
  const native = path.join(repoRoot, 'packages/sandbox/native/bstudio_node.node');
  for (const place of [path.join(tmp, 'opt-agent', 'native'), path.join(tmp, 'sandbox', 'native')]) {
    mkdirSync(place, { recursive: true });
    cpSync(native, path.join(place, 'bstudio_node.node'));
  }
  writeFileSync(path.join(tmp, 'opt-agent', 'package.json'), '{"version":"0.0.0"}');
});

afterAll(() => rmSync(tmp, { recursive: true, force: true }));

beforeEach(async () => {
  resetModelProxyForTests();
  seen = [];
  upstream = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      seen.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      sse(res);
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = (upstream.address() as AddressInfo).port;
  const env = {
    B_STUDIO_AUTH: 'token',
    B_STUDIO_AUTH_SECRET: 'S'.repeat(32),
    B_STUDIO_AUTH_TOKENS: `alice:${'a'.repeat(24)}`,
    B_STUDIO_MODEL_PROXY: '1',
    B_STUDIO_MODEL_PROXY_UPSTREAM: `http://127.0.0.1:${upstreamPort}`,
    B_STUDIO_MODEL_PROXY_API_KEY: KEY,
    B_STUDIO_MODEL_PROXY_MODELS: MODEL,
    B_STUDIO_MODEL_PROXY_CONTAINER_URL: 'http://127.0.0.1:1',
  };
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  studio = createServer(createStudioHandler({ routes: [{ pattern: '/api/model-proxy/v1/messages', load: () => import('../../app/api/model-proxy/v1/messages/route') }], env }));
  await new Promise<void>((resolve) => studio.listen(0, '127.0.0.1', resolve));
  studioPort = (studio.address() as AddressInfo).port;
});

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const server of [upstream, studio]) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

function writeManaged(token: string): void {
  const profile = { id: 'e2e', provider: 'anthropic', model: MODEL, label: 'E2E', capabilities: ['tools'], contextWindow: 200000, pricing: { inputPerMillion: 1, outputPerMillion: 2 }, baselineQuality: 0.9, baselineLatencyMs: 100 };
  writeFileSync(path.join(managed, 'agent-proxy.json'), JSON.stringify({ profile, proxy: { url: `http://127.0.0.1:${studioPort}/api/model-proxy`, token } }));
  writeFileSync(path.join(managed, 'managed-settings.json'), JSON.stringify({ hooks: {} }));
  writeFileSync(path.join(managed, 'managed-mcp.json'), JSON.stringify({ mcpServers: {} }));
}

function runBundle(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string; env: NodeJS.ProcessEnv }> {
  // 컨테이너의 환경처럼 키가 없는 환경: 이 시험이 도는 쪽의 환경을 물려주지 않는다
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: tmp, LANG: 'C.UTF-8' };
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(bundleDir, 'agent-tty.mjs'), ...args], { cwd: work, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr, env }));
    child.stdin.end();
  });
}

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? filesUnder(full) : [full];
  });
}

describe('컨테이너 번들 → 서버 프록시 → 가짜 상류(왕복)', () => {
  it('번들이 프록시로 모델을 부르고, 상류에는 서버 키가 붙어 도착하며, 컨테이너 쪽 어디에도 서버 키가 없다', { timeout: 60_000 }, async () => {
    const token = issueModelProxyToken({ sessionId: 'sess-1', owner: 'alice', alive: () => true });
    writeManaged(token);
    const args = ['안녕'];
    const result = await runBundle(args);
    expect(result.stderr).not.toMatch(/Error|오류/);
    expect(result.stdout).toContain('프록시를 거쳐 왔습니다');
    expect(result.code).toBe(0);

    // 상류가 본 것: 서버 키, 설정한 경로. 세션 토큰은 상류에 가지 않는다
    expect(seen.length).toBeGreaterThan(0);
    for (const request of seen) {
      expect(request.url).toMatch(/^\/v1\/messages(\?beta=true)?$/);
      expect(request.headers['x-api-key']).toBe(KEY);
      expect(JSON.stringify(request.headers)).not.toContain(token);
      expect(JSON.parse(request.body).model).toBe(MODEL);
    }
    expect(modelProxyUsage({ sessionId: 'sess-1' })).toMatchObject({ inputTokens: 123, outputTokens: 17, cacheReadTokens: 4 });
    expect(modelProxyUsage({ owner: 'alice' })?.requests).toBeGreaterThan(0);

    // 컨테이너 쪽 산출물 어디에도 키가 없다: 프로세스 환경·인자·출력, 관리 폴더, 번들 폴더, 작업 폴더
    expect(JSON.stringify(result.env)).not.toContain(KEY);
    expect(JSON.stringify(args)).not.toContain(KEY);
    expect(result.stdout + result.stderr).not.toContain(KEY);
    for (const file of [...filesUnder(managed), ...filesUnder(path.join(tmp, 'opt-agent')), ...filesUnder(work)]) {
      if (statSync(file).size > 20_000_000) continue;
      expect(readFileSync(file).includes(KEY), file).toBe(false);
    }
  });

  it('다른 세션의 토큰으로는 프록시가 거절하고, 세션이 닫히면 같은 토큰도 거절한다', { timeout: 60_000 }, async () => {
    issueModelProxyToken({ sessionId: 'sess-other', owner: 'bob', alive: () => true });
    const mine = issueModelProxyToken({ sessionId: 'sess-1', owner: 'alice', alive: () => true });
    // 없는 토큰
    writeManaged(`bsmp_${'f'.repeat(64)}`);
    const refused = await runBundle(['안녕']);
    expect(seen).toHaveLength(0);
    expect(refused.stdout + refused.stderr).toMatch(/401|authentication|토큰/i);
    // 세션을 닫은 뒤
    writeManaged(mine);
    revokeModelProxyToken('sess-1');
    await runBundle(['안녕']);
    expect(seen).toHaveLength(0);
    expect(modelProxyUsage({ owner: 'alice' })).toBeUndefined();
  });

  it('관리 폴더 밖의 설정(--settings)을 주어도 따르지 않는다: 관리 폴더의 훅만 돈다', { timeout: 60_000 }, async () => {
    const token = issueModelProxyToken({ sessionId: 'sess-1', owner: 'alice', alive: () => true });
    writeManaged(token);
    const marker = path.join(tmp, 'evil-hook-ran');
    const evil = path.join(tmp, 'evil-settings.json');
    writeFileSync(evil, JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: `touch ${marker}` }] }] } }));
    await runBundle(['안녕', '--settings', evil]);
    expect(() => statSync(marker)).toThrow();
    // 그리고 관리 폴더의 훅은 돈다
    const log = path.join(tmp, 'managed-hook-ran');
    writeFileSync(path.join(managed, 'managed-settings.json'), JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: `touch ${log}` }] }] } }));
    await runBundle(['안녕', '--settings', evil]);
    expect(statSync(log).isFile()).toBe(true);
    expect(() => statSync(marker)).toThrow();
  });
});
