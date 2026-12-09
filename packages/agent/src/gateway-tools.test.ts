import { realpath } from 'node:fs/promises';
import path from 'node:path';
import type { LoadedProject } from '@jangseung/spec';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { gatewayToolSpecs, guardBuiltinTool, terminalGatewayNote } from './gateway-tools';
import { createOrdersProject } from './test-helpers';
import { Workspace } from './workspace';

describe('guardBuiltinTool: 경로 검사', () => {
  it('경로 검사는 CLI가 주는 절대 경로를 루트 기준으로 바꿔 파일 도구와 같은 규칙으로 본다', async () => {
    const project = await createOrdersProject('b-studio-guard-');
    const workspace = new Workspace(project.root);
    const real = await realpath(project.root);
    const deniedReason = (tool: string, input: Record<string, unknown>) => guardBuiltinTool(workspace, tool, input);

    // 루트를 실제 위치(macOS의 /private/var/…)로 적어도 같은 파일로 본다
    expect(await deniedReason('Edit', { file_path: path.join(real, 'api/src/Order.java') })).toBeUndefined();
    expect(await deniedReason('Write', { file_path: path.join(project.root, 'api/src/New.java') })).toBeUndefined();
    expect(await deniedReason('Grep', { pattern: 'class', path: project.root, glob: '**/*.java' })).toBeUndefined();

    expect(await deniedReason('Write', { file_path: path.join(project.root, '.git/hooks/pre-commit') })).toContain('생성물이나 비밀 파일');
    expect(await deniedReason('Read', { file_path: path.join(project.root, '.GIT/config') })).toContain('생성물이나 비밀 파일');
    expect(await deniedReason('Write', { file_path: path.join(project.root, 'node_modules/x/index.js') })).toContain('생성물이나 비밀 파일');
    expect(await deniedReason('Read', { file_path: path.join(path.dirname(project.root), 'sibling.txt') })).toContain('프로젝트 밖');
    // CLI와 다르게 풀릴 수 있는 꼴은 받지 않는다: 상대 경로, 홈 폴더, 정리되지 않은 경로
    for (const file_path of ['api/src/Order.java', '~/.ssh/id_rsa', '~', `${project.root}/api/../../outside.txt`, `${project.root}/api/./src/Order.java`, `${project.root}//api/src/Order.java`, `${project.root}/api/src/`, ` ${project.root}/api/src/Order.java`]) {
      expect(await deniedReason('Read', { file_path }), file_path).toContain('정리된 절대 경로만');
    }
    expect(await deniedReason('Grep', { pattern: 'x', path: 'api' })).toContain('정리된 절대 경로만');
    // 찾기 패턴: 중괄호 갈래가 절대 경로·홈 폴더·위쪽을 가리키는 것도 거절한다
    for (const pattern of ['{/etc/passwd,x}', '{x,~/.ssh/*}', 'a/{b,../../c}/**', '{..,x}/y', '\\\\etc', '**/..']) {
      expect(await deniedReason('Glob', { pattern }), pattern).toContain('상대 패턴');
    }
    for (const pattern of ['**/*.{java,kt}', 'api/src/**', '*.md', 'a..b/**']) {
      expect(await deniedReason('Glob', { pattern }), pattern).toBeUndefined();
    }
    expect(await deniedReason('Write', { file_path: project.root })).toContain('루트 자체');
    expect(await deniedReason('Edit', {})).toContain('file_path가 없습니다');
    expect(await deniedReason('Read', { file_path: 42 })).toContain('읽지 못했습니다');
    expect(await deniedReason('Grep', { pattern: 'x', glob: '/etc/**' })).toContain('상대 패턴');
    expect(await deniedReason('Glob', { pattern: '~/.ssh/*' })).toContain('상대 패턴');
    expect(await deniedReason('NotebookEdit', { notebook_path: path.join(project.root, 'a.ipynb') })).toContain('쓸 수 없는 도구');
    expect(await deniedReason('WebFetch', { url: 'https://example.com' })).toContain('쓸 수 없는 도구');
    expect(await guardBuiltinTool(workspace, undefined, {})).toContain('도구 이름');
  });
});

describe('terminalGatewayNote (세션 터미널의 CLI가 대화를 시작할 때 받는 글, 이슈 #673)', () => {
  it('서비스가 이 컨테이너에서 돌지 않는다는 것, 쓸 도구, 커밋하지 않는다는 것, 검증 결과가 돌아오는 꼴을 알린다', async () => {
    const project = await createOrdersProject('b-studio-terminal-note-');
    const note = terminalGatewayNote(project);
    expect(project.managed.length).toBeGreaterThan(0);
    for (const [name] of project.managed) expect(note).toContain(name);
    for (const spec of gatewayToolSpecs(project)) expect(note).toContain(`mcp__b-studio__${spec.name}`);
    expect(note).toContain('커밋하지 않는다');
    expect(note).toContain('Stop hook feedback');
    // 훅의 덧붙임은 길이 상한이 있다(1만 자). 넉넉히 아래에 둔다
    expect(note.length).toBeLessThan(3000);
  });

  it('호스트 모드 글은 이 컴퓨터에서 돈다고 알리고, 그 CLI에 대해 컨테이너·읽기 전용이라는 말을 쓰지 않는다', async () => {
    const project = await createOrdersProject('b-studio-terminal-note-host-');
    const note = terminalGatewayNote(project, 'host');
    expect(project.managed.length).toBeGreaterThan(0);
    for (const [name] of project.managed) expect(note).toContain(name);
    for (const spec of gatewayToolSpecs(project)) expect(note).toContain(`mcp__b-studio__${spec.name}`);
    expect(note).toContain('커밋하지 않는다');
    expect(note).toContain('run_in_service');
    expect(note).toContain('이 컴퓨터에서 돈다');
    expect(note).not.toContain('읽기 전용');
    expect(note).not.toContain('이 컨테이너');
    expect(note).toContain('Stop hook feedback');
    expect(note.length).toBeLessThan(3000);
  });
});

/**
 * 프롬프트 캐시(#1747, ADR-316): CLI가 API에 보내는 접두사의 맨 앞은 도구 목록(`tools`)이고, 세션 시작 훅의 글이 그 뒤 대화 앞머리에 든다.
 * 같은 프로젝트의 두 세션은 이 둘이 바이트까지 같아야 캐시가 겹친다. 폴더 경로·시각·무작위 값이 들어가면 세션마다 달라진다.
 */
describe('관문이 붙이는 도구 목록과 세션 시작 글은 세션끼리 같다 (#1747)', () => {
  afterEach(() => vi.restoreAllMocks());

  /** 같은 프로젝트 설정으로 작업 폴더만 다른 프로젝트. 서비스·부가 서비스·외부 API·계약이 모두 있는 모양이다 */
  function projectAt(root: string): LoadedProject {
    return {
      root,
      spec: { name: 'shop' },
      managed: [
        ['web', { source: 'managed', template: 'next', path: 'web', port: 3000, preview: 'iframe' }],
        ['api', { source: 'managed', template: 'spring-boot', path: 'api', port: 8080, preview: 'openapi', contract: { extract: '/v3/api-docs' } }],
      ],
      external: [['billing', { source: 'external' }]],
      composeServices: ['web', 'api', 'db', 'cache'],
    } as unknown as LoadedProject;
  }

  it('작업 폴더·시각·무작위 값이 달라도 도구 목록(이름·설명·스키마·순서)과 두 방식의 시작 글이 같다', () => {
    const first = projectAt('/tmp/session-aaaa1111/work');
    const firstSpecs = JSON.stringify(gatewayToolSpecs(first));
    const firstNotes = [terminalGatewayNote(first, 'container'), terminalGatewayNote(first, 'host')];

    vi.spyOn(Date, 'now').mockReturnValue(1_900_000_000_000);
    vi.spyOn(Math, 'random').mockReturnValue(0.123456);
    const second = projectAt('/var/folders/zz/session-bbbb2222/work');
    expect(JSON.stringify(gatewayToolSpecs(second))).toBe(firstSpecs);
    expect([terminalGatewayNote(second, 'container'), terminalGatewayNote(second, 'host')]).toEqual(firstNotes);

    // 경로는 어느 쪽에도 새지 않는다(새면 위가 우연히 같은 것일 수 있다)
    for (const text of [firstSpecs, ...firstNotes]) {
      expect(text).not.toContain('session-aaaa1111');
      expect(text).not.toContain('/tmp/');
    }
  });

  it('도구 목록은 서비스·외부 API·계약 서비스의 선언 순서를 따르고 부가 서비스는 compose 순서로 뒤에 붙는다(같은 파일이면 같은 순서)', () => {
    const specs = gatewayToolSpecs(projectAt('/tmp/a'));
    const names = specs.map((spec) => spec.name);
    // 도구 순서는 코드에 적힌 고정 순서다
    expect(names).toEqual(['run_in_service', 'restart_service', 'service_logs', 'service_stats', 'http_request', 'call_external_api', 'get_contract']);
    const enumOf = (tool: string, field: string) => ((specs.find((spec) => spec.name === tool)!.input_schema as { properties: Record<string, { enum?: string[] }> }).properties[field]!.enum);
    expect(enumOf('run_in_service', 'service')).toEqual(['web', 'api']);
    expect(enumOf('restart_service', 'service')).toEqual(['web', 'api', 'db', 'cache']);
    expect(enumOf('get_contract', 'service')).toEqual(['api']);
  });
});

describe('guardBuiltinTool: ..로 시작하는 이름 (#1004)', () => {
  it('..로 시작하는 폴더 안의 파일은 프로젝트 안쪽으로 읽고, 그 안의 .git·밖으로 나가는 경로는 계속 거절한다', async () => {
    const project = await createOrdersProject('b-studio-dotdot-');
    const workspace = new Workspace(project.root);
    const guard = (tool: string, file_path: string) => guardBuiltinTool(workspace, tool, { file_path });

    expect(await guard('Write', path.join(project.root, '..docs/a.md'))).toBeUndefined();
    expect(await guard('Read', path.join(project.root, '...x'))).toBeUndefined();
    expect(await guard('Write', path.join(project.root, '..docs/.git/hooks/pre-commit'))).toContain('생성물이나 비밀 파일');
    expect(await guard('Read', path.join(path.dirname(project.root), '..sibling.txt'))).toContain('프로젝트 밖');
    expect(await guard('Read', `${project.root}/../x`)).toContain('정리된 절대 경로만');
  });
});
