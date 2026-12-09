import { LocalDockerProvider } from './docker/compose-provider';
import { SandboxError } from './errors';
import type { SandboxProvider } from './types';
import { readEnv } from '@jangseung/spec/env';

/**
 * 스튜디오 서버와 CLI의 환경 변수로 샌드박스 제공자를 고른다.
 *  - JANGSEUNG_SANDBOX_PROVIDER: docker(기본)
 * kubernetes 제공자는 지웠습니다(ADR-221). 그 값을 넣으면 조용히 Docker로 떨어지지 않고 시작을 거절합니다
 */
export function providerFromEnv(env: NodeJS.ProcessEnv = process.env): SandboxProvider {
  // 고르던 런타임을 이제는 받지 않는다. 조용히 기본 런타임으로 떨어지면 격리됐다고 믿게 되므로 시작을 거절한다
  if (readEnv(env, 'JANGSEUNG_CONTAINER_RUNTIME')?.trim()) {
    throw new SandboxError('`JANGSEUNG_CONTAINER_RUNTIME`은 더는 지원하지 않습니다. 이 환경 변수를 지우세요');
  }
  const kind = readEnv(env, 'JANGSEUNG_SANDBOX_PROVIDER')?.trim() || 'docker';
  if (kind.toLowerCase() === 'kubernetes') {
    throw new SandboxError(
      '더는 지원하지 않습니다: Kubernetes 제공자(JANGSEUNG_SANDBOX_PROVIDER=kubernetes)는 지웠습니다. 이 값을 지우면 로컬 Docker로 시작합니다',
    );
  }
  if (kind !== 'docker') throw new SandboxError(`JANGSEUNG_SANDBOX_PROVIDER는 docker여야 합니다 (지금 값: ${kind})`);
  return new LocalDockerProvider();
}
