/**
 * `http_request` 출력 조립·주소 풀기 벡터 생성기(H7b-5, ADR-295, #1646). 기대값은 진짜 TS(`packages/agent/src/tools.ts`의 `executeTool`의 `http_request` 갈래 +
 * `tool-output.ts`의 `clipText`·`visibleHtml`·`isHtmlContent` + 진짜 `Redactor`)가 만든다. 손으로 쓰지 않는다.
 *
 * `fetch`를 가짜로 바꿔 정해 둔 상태·머리글·본문을 돌려주고 받은 URL·메서드·머리글·본문·`redirect`를 적는다. 샌드박스의 `endpoint`는 정해 둔 URL을 돌려준다.
 * 두 묶음이다. `render`: 출력(`ok`·`content`·`rawChars`)과 `fetch`가 받은 것. `resolve`: `path`가 어떤 요청 대상이 되는가(또는 어떤 거절인가).
 * 기계에 달린 값(포트 등)은 없다: 밑 URL은 늘 `http://127.0.0.1:20000`이고 Rust 시험이 같은 값으로 푼다. 진짜 docker·모델·외부 네트워크를 쓰지 않는다.
 *
 * 실행(저장소 루트): pnpm exec tsx --tsconfig apps/studio/tsconfig.json crates/jangseung-server/tests/vectors/gen-http-request-vectors.ts
 * `pnpm build:native`가 먼저 필요하다.
 */
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { Redactor } from '../../../../packages/sandbox/src/secrets';
import { executeTool, type ToolContext } from '../../../../packages/agent/src/tools';
import { createToolResultCache } from '../../../../packages/agent/src/tool-output';

const OUT = process.env.VECTOR_OUT ?? path.join(import.meta.dirname, 'http-request-vectors.json');
const BASE = 'http://127.0.0.1:20000';

const service = { source: 'managed', template: 'nextjs', path: 'app', port: 3000 };
const project = { root: '/w', spec: {}, managed: [['app', service]], composeServices: ['app'], secrets: [] };

interface Seen {
  url: string;
  method: string;
  headers: unknown;
  body: unknown;
  redirect: unknown;
}

function run(input: Record<string, unknown>, reply: () => Response, secrets: Record<string, string>) {
  const redactor = new Redactor(secrets);
  const seen: Seen[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: URL, init: RequestInit) => {
    seen.push({ url: String(url), method: String(init.method), headers: init.headers ?? null, body: init.body ?? null, redirect: init.redirect });
    return reply();
  }) as typeof fetch;
  const context = {
    project,
    selfCheck: 'full',
    workspace: {},
    sandbox: { endpoint: async () => ({ service: 'app', containerPort: 3000, url: BASE }), redact: (text: string) => redactor.redact(text) },
    toolResults: createToolResultCache(),
  } as unknown as ToolContext;
  return executeTool('http_request', input, context)
    .then((outcome) => ({ outcome, seen }))
    .finally(() => {
      globalThis.fetch = original;
    });
}

const html = (n: number) => `<html><head><style>p{color:red}</style><script>var a = "<b>x</b>";</script></head><body>${Array.from({ length: n }, (_, i) => `<p>문단 ${i} &amp; &lt;b&gt;</p>`).join('')}</body></html>`;
const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode('bom body')]);
const secrets = { API_KEY: 'sk-live-1234567890abcdef' };
const entitySecret = { TOKEN: 'a<b>c' };

interface RenderCase {
  name: string;
  status: number;
  contentType?: string;
  body: string | Uint8Array;
  secrets?: Record<string, string>;
}
const render: RenderCase[] = [
  { name: '짧은 JSON', status: 200, contentType: 'application/json', body: '{"ok":true}' },
  { name: 'content-type 없음', status: 200, body: 'plain' },
  { name: '빈 content-type', status: 200, contentType: '', body: 'plain' },
  { name: '빈 본문', status: 200, contentType: 'text/plain', body: '' },
  { name: '404도 정상 결과', status: 404, contentType: 'text/plain', body: 'not found' },
  { name: '500도 정상 결과', status: 500, contentType: 'text/plain', body: 'boom' },
  { name: '301 리다이렉트는 따르지 않는다', status: 301, contentType: 'text/html', body: '<a href="/x">moved</a>' },
  { name: '4000자 정확히', status: 200, contentType: 'text/plain', body: 'a'.repeat(4000) },
  { name: '4001자', status: 200, contentType: 'text/plain', body: 'a'.repeat(4001) },
  { name: '4000자를 넘는 한글', status: 200, contentType: 'text/plain; charset=utf-8', body: '가나다라'.repeat(2000) },
  { name: '서로게이트 쌍이 경계에 걸린다', status: 200, contentType: 'text/plain', body: 'x' + '😀'.repeat(3000) },
  { name: 'HTML은 태그를 벗긴다', status: 200, contentType: 'text/html; charset=utf-8', body: '<html><body><h1>제목</h1><p>본문 &amp; 끝</p></body></html>' },
  { name: 'HTML 큰 문서', status: 200, contentType: 'text/html', body: html(400) },
  { name: 'content-type이 없어도 문서 시작이 HTML이면 벗긴다', status: 200, body: '<!DOCTYPE html><html><body>hi <b>there</b></body></html>' },
  { name: 'xhtml', status: 200, contentType: 'application/xhtml+xml', body: '<p>x</p>' },
  { name: 'JSON 안의 태그 글자는 벗기지 않는다', status: 200, contentType: 'application/json', body: '{"html":"<p>x</p>"}' },
  { name: 'BOM은 벗긴다', status: 200, contentType: 'text/plain', body: bom },
  { name: '잘못된 UTF-8은 대체 문자', status: 200, contentType: 'text/plain', body: new Uint8Array([0x61, 0xff, 0xfe, 0x62, 0xe2, 0x82]) },
  { name: '시크릿은 가린다', status: 200, contentType: 'application/json', body: '{"key":"sk-live-1234567890abcdef"}', secrets },
  { name: '시크릿은 자르기 앞에 가린다', status: 200, contentType: 'text/plain', body: 'f'.repeat(3990) + 'sk-live-1234567890abcdef' + 'g'.repeat(500), secrets },
  { name: 'HTML 엔티티가 풀린 시크릿도 가린다(#751)', status: 200, contentType: 'text/html', body: '<p>token: a&lt;b&gt;c</p>', secrets: entitySecret },
  { name: 'HTML에서 시크릿이 그대로 있어도 가린다', status: 200, contentType: 'text/html', body: '<p>token: a<b>c</p>', secrets: entitySecret },
  { name: 'rawChars는 가린 뒤 본문 길이다(HTML 벗기기 앞)', status: 200, contentType: 'text/html', body: `<p>${'k'.repeat(10)}</p><script>${'s'.repeat(5000)}</script>` },
];

const resolve: { name: string; path: string }[] = [
  { name: '루트', path: '/' },
  { name: '쿼리', path: '/a?b=1&c=2' },
  { name: '빈 쿼리', path: '/a?' },
  { name: '조각은 버린다', path: '/a#frag' },
  { name: '조각과 쿼리', path: '/a?x=1#frag' },
  { name: '공백은 인코딩', path: '/a b' },
  { name: '한글', path: '/가/나?q=한글' },
  { name: '점 구간', path: '/a/./b/../c' },
  { name: '%2e 점 구간', path: '/a/%2e/b/%2e%2e/c' },
  { name: '위로 넘치는 점', path: '/../../x' },
  { name: '빈 문자열', path: '' },
  { name: '슬래시로 시작하지 않음', path: 'a' },
  { name: '절대 URL', path: 'http://127.0.0.1:20000/x' },
  { name: '다른 호스트 절대 URL', path: 'http://evil.example/x' },
  { name: '스킴 상대 다른 호스트', path: '//evil.example/x' },
  { name: '스킴 상대 같은 호스트', path: '//127.0.0.1:20000/x' },
  { name: '스킴 상대 같은 호스트 다른 포트', path: '//127.0.0.1:20001/x' },
  { name: '스킴 상대 localhost', path: '//localhost:20000/x' },
  { name: '역슬래시 다른 호스트', path: '/\\evil.example/x' },
  { name: '역슬래시 둘', path: '\\\\evil.example/x' },
  { name: '슬래시와 역슬래시', path: '/\\/evil.example/x' },
  { name: '탭을 끼운 스킴 상대', path: '/\t/evil.example/x' },
  { name: '줄바꿈을 끼운 스킴 상대', path: '/\n/evil.example/x' },
  { name: '슬래시 셋', path: '///evil.example/x' },
  { name: '점 뒤 슬래시 둘', path: '/.//evil.example/x' },
  { name: '%2e 뒤 슬래시 둘', path: '/%2e//evil.example/x' },
  { name: '슬래시 둘 경로(같은 호스트의 경로)', path: '//' },
  { name: '자격 증명', path: '//user:pw@127.0.0.1:20000/x' },
  { name: '자격 증명으로 다른 호스트', path: '//127.0.0.1:20000@evil.example/x' },
  { name: '잘못된 호스트', path: '//[/x' },
  { name: '퍼센트 인코딩 슬래시', path: '/%2f%2fevil.example/x' },
  { name: '널 문자', path: '/a\u0000b' },
  { name: '따옴표와 꺾쇠', path: '/a"b<c>d`e{f}' },
  { name: '쿼리의 작은따옴표', path: "/a?x='y'" },
  { name: '앞의 공백', path: ' /a' },
  { name: '점 점 뒤 슬래시 둘', path: '/..//evil.example/x' },
  { name: '디렉터리 위로 올라간 뒤 슬래시 둘', path: '/a/..//evil.example/x' },
  { name: '쿼리 안의 슬래시 둘', path: '/?//evil.example' },
  { name: '조각 안의 슬래시 둘', path: '/#//evil.example' },
  { name: '%2E 대문자', path: '/%2E//evil.example/x' },
  { name: '점 %2e', path: '/.%2e//evil.example/x' },
  { name: '탭 둘', path: '/\t\t//evil.example/x' },
  { name: '캐리지 리턴', path: '/\r//evil.example/x' },
  { name: '공백을 낀 슬래시', path: '/ //evil.example/x' },
  { name: '줄 구분자', path: '/\u2028//evil.example/x' },
  { name: '소프트 하이픈', path: '/\u00ad//evil.example/x' },
  { name: 'BOM', path: '/\ufeff//evil.example/x' },
  { name: '퍼센트 인코딩된 호스트', path: '//%65vil.example/x' },
  { name: '포트가 둘', path: '//127.0.0.1:20000:80/x' },
  { name: '끝 점이 있는 호스트', path: '//127.0.0.1.:20000/x' },
  { name: '16진 IPv4', path: '//0x7f.1:20000/x' },
  { name: '10진 IPv4', path: '//2130706433:20000/x' },
  { name: '짧은 IPv4', path: '//127.1:20000/x' },
  { name: 'IPv6 매핑', path: '//[::ffff:127.0.0.1]:20000/x' },
  { name: '0이 앞선 포트', path: '//127.0.0.1:020000/x' },
  { name: '포트 없는 같은 호스트', path: '//127.0.0.1/x' },
  { name: '역슬래시로 시작하는 경로 조각', path: '/a\\..\\..\\evil' },
  { name: '퍼센트 인코딩된 역슬래시', path: '/%5c%5cevil.example/x' },
  { name: '스킴처럼 보이는 경로', path: '/http://evil.example/x' },
  { name: '쿼리에 URL', path: '/x?u=http://evil.example/' },
  { name: '@가 든 경로', path: '/@evil.example/x' },
  { name: '매우 긴 경로', path: '/' + 'a'.repeat(5000) },
];

const renderOut = [];
for (const item of render) {
  const headers = item.contentType === undefined ? {} : { 'content-type': item.contentType };
  const { outcome, seen } = await run(
    { service: 'app', method: 'POST', path: '/p?x=1', body: '{"a":1}' },
    // 글 본문은 바이트로 바꿔 넘긴다(`new Response('글')`은 content-type을 스스로 붙인다)
    () => new Response((typeof item.body === 'string' ? new TextEncoder().encode(item.body) : item.body) as BodyInit, { status: item.status, headers }),
    item.secrets ?? {},
  );
  renderOut.push({
    name: item.name,
    status: item.status,
    contentType: item.contentType ?? null,
    bodyBase64: Buffer.from(typeof item.body === 'string' ? new TextEncoder().encode(item.body) : item.body).toString('base64'),
    secrets: item.secrets ?? {},
    ok: outcome.ok,
    content: outcome.content,
    rawChars: outcome.rawChars ?? null,
    seen,
  });
}

const resolveOut = [];
for (const item of resolve) {
  const { outcome, seen } = await run({ service: 'app', method: 'GET', path: item.path, body: '' }, () => new Response('x', { status: 200, headers: { 'content-type': 'text/plain' } }), {});
  const sent = seen.length > 0;
  let target: string | null = null;
  if (sent) {
    const url = new URL(seen[0].url);
    target = url.pathname + url.search;
  }
  resolveOut.push({ name: item.name, path: item.path, sent, target, ok: outcome.ok, error: sent ? null : outcome.content });
}

writeFileSync(OUT, `${JSON.stringify({ base: BASE, render: renderOut, resolve: resolveOut }, null, 1)}\n`);
console.log(`render ${renderOut.length}개, resolve ${resolveOut.length}개를 ${OUT}에 썼습니다`);
