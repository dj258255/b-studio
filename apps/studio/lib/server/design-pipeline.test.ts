import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fake: { workDir?: string; status: 'ready' | 'idle'; owner?: string; modelId?: string; backend?: string } = { status: 'ready' };

const mocks = vi.hoisted(() => ({ commitWorkingCopyDocs: vi.fn(async () => undefined) }));
vi.mock('./sessions', () => ({
  getSnapshot: vi.fn((id: string) => (id === 'missing' ? undefined : { id, workDir: fake.workDir, status: fake.status, owner: fake.owner, modelId: fake.modelId })),
  commitWorkingCopyDocs: mocks.commitWorkingCopyDocs,
  sessionBackend: vi.fn(() => (fake.backend ?? 'api') as never),
}));

import { assertDesignApprovedForRequest } from './design-pipeline';

const SESSION_ID = 's1';

describe('design-pipeline', () => {
  let workDir: string;

  beforeEach(() => {
    workDir = mkdtempSync(path.join(tmpdir(), 'b-studio-design-pipeline-'));
    fake.workDir = workDir;
    fake.status = 'ready';
    mocks.commitWorkingCopyDocs.mockClear();
  });

  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  describe('assertDesignApprovedForRequest — 서버 강제 승인 게이트', () => {
    it('그 요구사항을 다루는 설계 문서가 없으면 통과한다(옵트인)', async () => {
      await expect(assertDesignApprovedForRequest(SESSION_ID, '[R9] 아무 요청')).resolves.toBeUndefined();
    });

    it('제어 문자나 방향 제어 문자로 숨긴 요구사항 id도 찾아, 승인되지 않은 설계면 409로 막는다(#1823)', async () => {
      mkdirSync(path.join(workDir, 'docs', 'design'), { recursive: true });
      writeFileSync(
        path.join(workDir, 'docs', 'design', '01-로그인.meta.json'),
        JSON.stringify({ path: 'docs/design/01-로그인.md', number: 1, title: '로그인', requirementIds: ['R4.1'], bundles: [], status: 'draft', createdAt: '2026-12-11T00:00:00.000Z', createdBy: 'a' }),
      );
      await expect(assertDesignApprovedForRequest(SESSION_ID, 'R4.1 구현해 줘')).rejects.toMatchObject({ status: 409 });
      for (const hidden of ['R\u00014.1 구현해 줘', 'R\u202e4.1 구현해 줘', 'R\u00854.1 구현해 줘']) {
        await expect(assertDesignApprovedForRequest(SESSION_ID, hidden), JSON.stringify(hidden)).rejects.toMatchObject({ status: 409 });
      }
      await expect(assertDesignApprovedForRequest(SESSION_ID, 'R9 다른 것')).resolves.toBeUndefined();
    });

  });
});
