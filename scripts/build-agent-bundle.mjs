// 에이전트 이미지(컨테이너 방식 세션 터미널)에 넣을 b-studio 자체 CLI(API 모드)를 파일 하나로 묶는다.
// 사람이 `pnpm agent-image:bundle`(또는 `pnpm agent-image:build`가 먼저)로 부른다. 시험과 CI는 이미지를 만들지 않지만 이 묶기는 시험이 돌린다.
//
// 번들러는 esbuild(0.28.2, pnpm-lock.yaml로 판 고정)다. tsx가 이미 쓰는 것이라 새 도구가 아니다.
// - 관리 모드 표지(__B_STUDIO_MANAGED_DIR__)를 박는다: 박힌 번들은 에이전트가 준 --settings·--mcp-config를 따르지 않고 늘 /etc/claude-code(읽기 전용 마운트)의 설정을 쓴다
// - playwright-core는 묶지 않고 빈 껍데기로 바꾼다(브라우저 점검용이고 자체 CLI의 경로에서 쓰지 않는다). 쓰려 하면 던진다(fail closed).
//   빈 껍데기가 필요한 까닭: 에이전트 패키지가 정적으로 불러와서, 모듈을 아예 빼면 번들이 시작하지 못한다(실측)
// - 네이티브 판정 모듈(.node)은 묶을 수 없다. 이미지의 native 단계가 리눅스용으로 다시 빌드해 번들 옆(../native)에 둔다(Dockerfile)
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** 컨테이너 안의 관문(관리 설정) 폴더. packages/sandbox/src/docker/agent-terminal.ts의 AGENT_GATEWAY_TARGET과 같아야 한다(시험이 확인한다) */
export const MANAGED_DIR = '/etc/claude-code';
export const DEFAULT_OUT_DIR = path.join(root, 'packages', 'sandbox', 'agent-image', 'bundle');

/** 번들과 그 옆의 package.json(--version이 읽는다)을 outDir에 만든다. managedDir는 시험이 임시 폴더로 바꾼다 */
export async function buildAgentBundle({ outDir = DEFAULT_OUT_DIR, managedDir = MANAGED_DIR } = {}) {
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  const result = await build({
    entryPoints: [path.join(root, 'apps/cli/src/agent-tty.ts')],
    outfile: path.join(outDir, 'agent-tty.mjs'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    external: ['*.node'],
    plugins: [
      {
        name: 'b-studio-playwright-stub',
        setup(b) {
          b.onResolve({ filter: /^playwright-core$/ }, () => ({ path: 'playwright-core', namespace: 'bstudio-stub' }));
          b.onLoad({ filter: /.*/, namespace: 'bstudio-stub' }, () => ({
            contents: "const refuse = () => { throw new Error('이 번들에는 브라우저 점검이 들어 있지 않습니다'); };\nexport const chromium = new Proxy({}, { get: refuse });\nexport default new Proxy({}, { get: refuse });\n",
            loader: 'js',
          }));
        },
      },
    ],
    define: { __B_STUDIO_MANAGED_DIR__: JSON.stringify(managedDir) },
    banner: { js: "import { createRequire as __bStudioCreateRequire } from 'node:module'; const require = __bStudioCreateRequire(import.meta.url);" },
    legalComments: 'none',
    logLevel: 'warning',
    metafile: true,
  });
  const { version } = JSON.parse(readFileSync(path.join(root, 'apps/cli/package.json'), 'utf8'));
  writeFileSync(path.join(outDir, 'package.json'), `${JSON.stringify({ name: '@jangseung/agent-bundle', version, private: true, type: 'module' }, null, 2)}\n`);
  return { file: path.join(outDir, 'agent-tty.mjs'), inputs: Object.keys(result.metafile.inputs).length };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { file, inputs } = await buildAgentBundle();
  console.log(`[agent-bundle] ${path.relative(root, file)} (입력 ${inputs}개, 관리 폴더 ${MANAGED_DIR})`);
}
