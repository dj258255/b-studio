import { request as httpRequest } from 'node:http';
import type { LoadedProject } from '@jangseung/spec';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startToolServer, type ToolServer } from './mcp-http-server';
import { createOrdersProject } from './test-helpers';
import { buildTools, type ToolOutcome } from './tools';

let project: LoadedProject;
const opened: ToolServer[] = [];
const clients: Client[] = [];

beforeEach(async () => {
  project = await createOrdersProject('mcp-http-test-');
});

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close().catch(() => {});
  for (const server of opened.splice(0)) await server.close();
});

async function start(run: (name: string, args: unknown) => Promise<ToolOutcome>) {
  const server = await startToolServer({ specs: buildTools(project), run });
  opened.push(server);
  return server;
}

/** null이면 Authorization 헤더를 아예 붙이지 않는다 */
async function connect(server: ToolServer, authorization: string | null = `Bearer ${server.token}`) {
  const transport = new StreamableHTTPClientTransport(new URL(server.url), {
    requestInit: authorization === null ? {} : { headers: { authorization } },
  });
  const client = new Client({ name: 'mcp-http-test', version: '0.0.0' });
  clients.push(client);
  await client.connect(transport);
  return client;
}

describe('startToolServer', () => {
  it('buildTools의 도구를 그대로 노출하고, 호출을 run으로 넘겨 결과를 돌려준다', async () => {
    const calls: Array<{ name: string; args: unknown }> = [];
    const server = await start(async (name, args) => {
      calls.push({ name, args });
      return { ok: name !== 'list_files', content: `${name} 실행` };
    });
    const client = await connect(server);

    const listed = await client.listTools();
    expect(listed.tools.map((tool) => tool.name)).toEqual(buildTools(project).map((tool) => tool.name));

    const ok = await client.callTool({ name: 'read_file', arguments: { path: 'api/src/Order.java' } });
    expect(ok).toMatchObject({ isError: false, content: [{ type: 'text', text: 'read_file 실행' }] });

    const failed = await client.callTool({ name: 'list_files', arguments: { path: '.', depth: 1 } });
    expect(failed).toMatchObject({ isError: true, content: [{ type: 'text', text: 'list_files 실행' }] });

    expect(calls).toEqual([
      { name: 'read_file', args: { path: 'api/src/Order.java' } },
      { name: 'list_files', args: { path: '.', depth: 1 } },
    ]);
  });

  it('도구 호출은 요청이 오는 대로 실행한다(순서를 기다리거나 서로 막지 않는다)', async () => {
    let concurrent = 0;
    let maxConcurrent = 0;
    const server = await start(async (name) => {
      concurrent += 1;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      await new Promise((resolve) => setTimeout(resolve, 120));
      concurrent -= 1;
      return { ok: true, content: name };
    });
    const client = await connect(server);
    const results = await Promise.all([
      client.callTool({ name: 'read_file', arguments: { path: 'api/src/Order.java' } }),
      client.callTool({ name: 'read_file', arguments: { path: 'api/src/Order.java' } }),
      client.callTool({ name: 'list_files', arguments: { path: '.', depth: 1 } }),
    ]);
    expect(results.map((result) => (result.content as Array<{ text: string }>)[0]!.text)).toEqual(['read_file', 'read_file', 'list_files']);
    expect(maxConcurrent).toBeGreaterThan(1);
  });

  it('토큰이 없거나 다르면 401로 거부한다', async () => {
    const server = await start(async () => ({ ok: true, content: 'ok' }));

    await expect(connect(server, null)).rejects.toThrow();
    await expect(connect(server, 'Bearer 다른토큰')).rejects.toThrow();
    // 길이가 같고 값만 다른 토큰도 거부한다(값 비교는 시간이 달라지지 않게 한다)
    await expect(connect(server, `Bearer ${'a'.repeat(server.token.length)}`)).rejects.toThrow();
    // 맞는 토큰이면 붙는다
    await expect(connect(server)).resolves.toBeDefined();
  });

  it('루프백이 아닌 Host 헤더는 거부하고, IPv6 루프백 표기는 허용한다', async () => {
    const server = await start(async () => ({ ok: true, content: 'ok' }));
    const authorization = `Bearer ${server.token}`;
    const port = new URL(server.url).port;

    expect(await rawPost(server, { host: 'evil.com', authorization })).toBe(403);
    expect(await rawPost(server, { host: 'evil.com:80', authorization })).toBe(403);
    // 같은 요청이 대괄호로 감싼 IPv6 루프백 주소로는 통과한다
    expect(await rawPost(server, { host: `[::1]:${port}`, authorization })).toBe(200);
    expect(await rawPost(server, { host: `127.0.0.1:${port}`, authorization })).toBe(200);
    expect(await rawPost(server, { host: `localhost:${port}`, authorization })).toBe(200);
  });

  it('컨테이너가 호스트를 부르는 이름은 따로 허용했을 때만 받는다. 그때도 다른 이름과 토큰 없는 요청은 거부한다', async () => {
    const plain = await start(async () => ({ ok: true, content: 'ok' }));
    expect(await rawPost(plain, { host: 'host.docker.internal:1234', authorization: `Bearer ${plain.token}` })).toBe(403);

    const server = await startToolServer({ specs: buildTools(project), run: async () => ({ ok: true, content: 'ok' }), allowedHosts: ['host.docker.internal'] });
    opened.push(server);
    const authorization = `Bearer ${server.token}`;
    expect(await rawPost(server, { host: `host.docker.internal:${server.port}`, authorization })).toBe(200);
    // 이름은 대소문자를 가리지 않는다
    expect(await rawPost(server, { host: `Host.Docker.Internal:${server.port}`, authorization })).toBe(200);
    expect(await rawPost(server, { host: 'evil.com', authorization })).toBe(403);
    // 끝이나 앞이 같은 이름은 다른 이름이다
    expect(await rawPost(server, { host: 'host.docker.internal.evil.com', authorization })).toBe(403);
    expect(await rawPost(server, { host: 'evil-host.docker.internal', authorization })).toBe(403);
    expect(await rawPost(server, { host: `host.docker.internal:${server.port}`, authorization: 'Bearer nope' })).toBe(401);
  });

  it('도구 목록을 함수로 주면 요청마다 다시 읽는다(서버가 사는 동안 프로젝트 설정이 바뀌는 자리)', async () => {
    let specs = buildTools(project).filter((spec) => spec.name === 'list_files');
    const server = await startToolServer({ specs: () => specs, run: async () => ({ ok: true, content: 'ok' }) });
    opened.push(server);
    const client = await connect(server);
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['list_files']);
    specs = buildTools(project).filter((spec) => spec.name === 'read_file' || spec.name === 'list_files');
    expect((await client.listTools()).tools.map((tool) => tool.name).sort()).toEqual(['list_files', 'read_file']);
  });

  it('close() 뒤에는 연결할 수 없다', async () => {
    const server = await start(async () => ({ ok: true, content: 'ok' }));
    const client = await connect(server);
    await server.close();
    opened.splice(opened.indexOf(server), 1);
    await expect(client.listTools()).rejects.toThrow();
  });
});

/** fetch가 금지하는 Host 헤더까지 실어 보내려고 raw 소켓 요청을 쓴다 */
function rawPost(server: ToolServer, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const url = new URL(server.url);
    const req = httpRequest(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname,
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    );
    req.on('error', reject);
    req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }));
  });
}
