import type { LoadedProject } from '@jangseung/spec';
import { beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createOrdersProject } from './test-helpers';
import { zodShape } from './tool-schema';
import { buildTools } from './tools';

// 관문의 MCP 서버가 도구 인자를 검사하는 규칙(`zodShape`). 러너 시험에 있던 것을 옮겼다
let project: LoadedProject;

beforeEach(async () => {
  project = await createOrdersProject('tool-schema-test-');
});

describe('zodShape', () => {
  it('buildTools의 입력 스키마를 그대로 검사한다', () => {
    const tools = Object.fromEntries(buildTools(project).map((tool) => [tool.name, z.object(zodShape(tool.input_schema))]));

    expect(tools.run_in_service!.safeParse({ service: 'api', command: ['./gradlew', 'test'] }).success).toBe(true);
    expect(tools.run_in_service!.safeParse({ service: 'db', command: ['psql'] }).success).toBe(false);
    expect(tools.service_logs!.safeParse({ service: 'api', lines: 1.5 }).success).toBe(false);
    expect(tools.http_request!.safeParse({ service: 'api', method: 'TRACE', path: '/', body: '' }).success).toBe(false);
  });
});
