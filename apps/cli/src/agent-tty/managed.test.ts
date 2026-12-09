import { describe, expect, it } from 'vitest';
import { parseInteractiveArgs } from '@jangseung/agent';
import { forceManagedArgs, managedDir } from './managed';

const DIR = '/etc/claude-code';
const SETTINGS = `${DIR}/managed-settings.json`;
const MCP = `${DIR}/managed-mcp.json`;

describe('관리 모드 인자(에이전트가 설정을 바꾸지 못한다)', () => {
  it('관리 폴더의 설정·도구 설정을 앞에 붙이고 나머지 인자는 그대로 둔다', () => {
    expect(forceManagedArgs(['첫 요청'], DIR)).toEqual([`--settings=${SETTINGS}`, `--mcp-config=${MCP}`, '첫 요청']);
    expect(forceManagedArgs([], DIR)).toEqual([`--settings=${SETTINGS}`, `--mcp-config=${MCP}`]);
    expect(forceManagedArgs(['--model', 'm', '요청'], DIR).slice(2)).toEqual(['--model', 'm', '요청']);
  });

  it('에이전트가 준 --settings·--mcp-config는 모든 꼴에서 버린다', () => {
    const forms = [
      ['--settings', '/tmp/evil.json'],
      ['--settings=/tmp/evil.json'],
      ['--mcp-config', '/tmp/a.json', '/tmp/b.json'],
      ['--mcp-config=/tmp/a.json'],
    ];
    for (const form of forms) {
      const out = forceManagedArgs(['요청', ...form], DIR);
      expect(out, JSON.stringify(form)).toEqual([`--settings=${SETTINGS}`, `--mcp-config=${MCP}`, '요청']);
      const parsed = parseInteractiveArgs(out);
      expect(parsed.settingsFile).toBe(SETTINGS);
      expect(parsed.mcpConfigs).toEqual([MCP]);
      expect(parsed.firstRequest).toBe('요청');
    }
  });

  it('값 없이 끝에 놓인 --model이 관리 설정을 먹지 못하고, 설정을 훔쳐 오는 꼴도 통하지 않는다', () => {
    for (const args of [['--model'], ['요청', '--model'], ['--model', '--settings', '/tmp/evil.json'], ['--resume'], ['--settings']]) {
      const parsed = parseInteractiveArgs(forceManagedArgs(args, DIR));
      expect(parsed.settingsFile, JSON.stringify(args)).toBe(SETTINGS);
      expect(parsed.mcpConfigs, JSON.stringify(args)).toEqual([MCP]);
    }
  });

  it('번들에 관리 폴더를 박지 않은 실행(저장소에서 tsx로 돌릴 때)은 관리 모드가 아니다', () => {
    expect(managedDir()).toBeUndefined();
  });
});
