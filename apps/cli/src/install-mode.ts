import { randomBytes } from 'node:crypto';
import { constants, lstatSync, readFileSync } from 'node:fs';
import { copyFile, lstat, mkdir, readdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';

/**
 * 설치본 모드(묶음에서 실행, #1697). `brew install --cask`로 받은 묶음에는 저장소·pnpm·cargo가 없다.
 * 묶음인지는 앱 폴더(저장소 루트 자리)의 표지 파일로만 안다 — 환경 변수로 켜지 않는다(사용자의 환경이 모드를 바꾸지 못하게).
 * 표지는 `scripts/build-release.mjs`가 묶음을 만들 때 쓴다. 저장소 체크아웃에는 없으므로 개발 모드의 동작은 바뀌지 않는다
 */
export const INSTALL_MARKER_FILE = '.jangseung-install.json';

export interface InstallMarker {
  /** 묶음의 버전(파일 이름에 들어가는 값과 같다) */
  version: string;
  arch: 'arm64' | 'x64';
  /** 묶음에 든 Node의 버전 */
  node: string;
}

const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/**
 * 앱 폴더의 설치본 표지를 읽는다. 없거나 깨졌거나 링크이거나 모양이 틀리면 undefined(= 개발 모드).
 * 링크는 따라가지 않는다 — 표지가 있다는 사실이 설치·빌드를 건너뛰는 근거라서, 다른 곳을 가리키는 링크로 켜지지 않게 한다
 */
export function readInstallMarker(appRoot: string): InstallMarker | undefined {
  const file = path.join(appRoot, INSTALL_MARKER_FILE);
  try {
    if (!lstatSync(file).isFile()) return undefined;
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown> | null;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const { version, arch, node } = parsed;
    if (typeof version !== 'string' || !VERSION.test(version)) return undefined;
    if (arch !== 'arm64' && arch !== 'x64') return undefined;
    if (typeof node !== 'string' || !VERSION.test(node)) return undefined;
    return { version, arch, node };
  } catch {
    return undefined;
  }
}

/** `jangseung --version`이 알리는 값. 설치본이면 표지의 버전, 아니면 apps/cli/package.json의 버전. 읽지 못하면 undefined */
export function cliVersion(appRoot: string): string | undefined {
  const marker = readInstallMarker(appRoot);
  if (marker) return marker.version;
  try {
    const parsed = JSON.parse(readFileSync(path.join(appRoot, 'apps', 'cli', 'package.json'), 'utf8')) as { version?: unknown } | null;
    return typeof parsed?.version === 'string' ? parsed.version : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 묶음의 예제 폴더를 사용자 쓰기 가능한 `dest`로 복사한다. 설치 폴더(Homebrew Caskroom)에는 쓰지 않는다 —
 * 예제에서 세션을 열면 그 폴더에 git init이 일어나기 때문이다.
 * - 예제(직접 하위 폴더) 하나씩, `dest`에 같은 이름이 아직 없을 때만 복사한다. 있으면(사용자가 고쳤을 수 있다) 덮지 않는다. 링크여도 건드리지 않는다.
 * - 임시 이름(`.<이름>.<무작위>.tmp`)에 다 복사한 뒤 이름을 바꿔 넣는다. 동시에 불려도, 중간에 끊겨도 반쯤 복사된 예제가 이름을 차지하지 않는다
 * - 원본에 링크나 특수 파일이 있으면 거절한다(링크 너머를 복사하지 않는다). `dest` 자체가 링크여도 거절한다
 */
export async function ensureExamples(source: string, dest: string): Promise<void> {
  const existing = await lstat(dest).catch(() => undefined);
  if (existing?.isSymbolicLink()) throw new Error(`예제 폴더가 링크라서 쓰지 않습니다: ${dest}`);
  if (existing && !existing.isDirectory()) throw new Error(`예제 폴더 자리에 폴더가 아닌 것이 있습니다: ${dest}`);
  await mkdir(dest, { recursive: true });

  for (const entry of await readdir(source, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw new Error(`묶음의 예제에 링크가 있어 복사하지 않습니다: ${path.join(source, entry.name)}`);
    // 폴더가 아닌 것(예제 폴더 바로 아래의 파일)은 프로젝트가 아니다
    if (!entry.isDirectory()) continue;
    const target = path.join(dest, entry.name);
    if (await lstat(target).then(() => true, () => false)) continue;
    const temporary = path.join(dest, `.${entry.name}.${randomBytes(6).toString('hex')}.tmp`);
    try {
      await copyTree(path.join(source, entry.name), temporary);
      await rename(temporary, target).catch((error: NodeJS.ErrnoException) => {
        // 그 사이에 다른 launch가 먼저 넣었으면 그쪽을 둔다
        if (error.code !== 'EEXIST' && error.code !== 'ENOTEMPTY') throw error;
      });
    } finally {
      // 임시 폴더는 위에서 우리가 고유한 이름으로 만든 것이다
      await rm(temporary, { recursive: true, force: true });
    }
  }
}

async function copyTree(from: string, to: string): Promise<void> {
  await mkdir(to);
  for (const entry of await readdir(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name);
    if (entry.isDirectory()) await copyTree(source, target);
    else if (entry.isFile()) await copyFile(source, target, constants.COPYFILE_EXCL);
    else throw new Error(`묶음의 예제에 링크나 특수 파일이 있어 복사하지 않습니다: ${source}`);
  }
}
