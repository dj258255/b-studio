import { describe, expect, it } from 'vitest';
import { isBundled } from './bundle-files.mjs';

/** 묶음에 넣을 추적 파일을 고르는 규칙(포함 목록 방식). 목록에 없는 것은 넣지 않는다 */
describe('isBundled', () => {
  it('실행에 필요한 코드·설정·예제를 넣는다', () => {
    for (const file of [
      'package.json',
      'pnpm-workspace.yaml',
      'pnpm-lock.yaml',
      'tsconfig.base.json',
      'LICENSE',
      'bin/jangseung.mjs',
      'apps/cli/package.json',
      'apps/cli/src/main.ts',
      'apps/cli/tsconfig.json',
      'apps/studio/server/main.ts',
      'apps/studio/server/routes.gen.ts',
      'apps/studio/lib/server/projects.ts',
      'apps/studio/tsconfig.json',
      'packages/sandbox/edge/edge.mjs',
      'packages/sandbox/load/runner.mjs',
      'packages/spec/src/native.ts',
      'packages/agent/pi/jangseung-policy.ts',
      'packages/phone-client/package.json',
      'examples/orders/studio.yaml',
      'examples/orders/e2e/fixtures/data.json',
    ]) {
      expect(isBundled(file), file).toBe(true);
    }
  });

  it('시험·e2e·bench·baseline·fixtures·Dockerfile·에이전트 이미지는 뺀다', () => {
    for (const file of [
      'apps/cli/src/commands/launch.test.ts',
      'apps/studio/lib/server/projects.test.tsx',
      'apps/studio/e2e/fleet-terminal-local.ts',
      'apps/studio/bench/coordination/run.ts',
      'apps/studio/server/baseline/harness.ts',
      'apps/studio/server/fixtures/a.json',
      'apps/studio/Dockerfile',
      'packages/sandbox/bench/boot.ts',
      'packages/sandbox/agent-image/build.sh',
      'packages/spec/src/native.test.ts',
    ]) {
      expect(isBundled(file), file).toBe(false);
    }
  });

  it('목록에 없는 것(문서·crates·scripts·모바일 앱·CI 설정)은 넣지 않는다', () => {
    for (const file of ['README.md', 'docs/decisions.md', 'crates/jangseung-server/src/main.rs', 'Cargo.toml', 'scripts/build-native.mjs', 'apps/mobile/package.json', '.github/workflows/ci.yml', 'wiki/Home.md']) {
      expect(isBundled(file), file).toBe(false);
    }
  });
});
