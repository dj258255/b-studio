// 설치본 묶음에 넣을 추적 파일을 고르는 규칙(포함 목록 방식). scripts/build-release.mjs와 그 시험이 쓴다.
// 목록에 없는 것은 넣지 않는다 — 새 폴더가 생겨도 묶음에 저절로 들어가지 않는다.

/** 저장소 루트의 파일 중 묶음에 넣는 것 */
const ROOT_FILES = new Set(['package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml', 'tsconfig.base.json', 'LICENSE']);

/** 통째로 넣는 폴더(아래 제외 규칙을 거친다) */
const CODE_DIRS = ['bin/', 'apps/cli/', 'apps/studio/', 'packages/agent/', 'packages/sandbox/', 'packages/spec/', 'packages/phone-client/'];

/** 코드 폴더 안에서 뺄 경로 조각: 시험·e2e·bench·baseline·fixtures·에이전트 이미지 */
const EXCLUDED_SEGMENTS = new Set(['e2e', 'bench', 'baseline', 'fixtures', '__tests__', 'agent-image']);

/**
 * 추적 파일(저장소 루트 기준 `/` 구분 경로)이 묶음에 들어가는지.
 * - 루트 파일, 코드 폴더(bin·apps/cli·apps/studio·packages/{agent,sandbox,spec,phone-client}), examples/ 전체
 * - 코드 폴더에서는 시험 파일(`*.test.*`), e2e·bench·baseline·fixtures·agent-image 폴더, `Dockerfile`을 뺀다. examples/는 예제 그대로라 빼지 않는다
 */
export function isBundled(file) {
  if (ROOT_FILES.has(file)) return true;
  if (file.startsWith('examples/')) return true;
  if (!CODE_DIRS.some((dir) => file.startsWith(dir))) return false;
  const segments = file.split('/');
  const name = segments[segments.length - 1];
  if (segments.slice(0, -1).some((segment) => EXCLUDED_SEGMENTS.has(segment))) return false;
  if (/\.test\.[cm]?[jt]sx?$/.test(name)) return false;
  if (name === 'Dockerfile') return false;
  return true;
}
