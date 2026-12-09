import { readFileSync } from 'node:fs';
import path from 'node:path';
import { apiKeyEnvName, clientForProfile, parseInteractiveArgs, runInteractiveSession } from '@jangseung/agent';
import { loadModelFile, modelFilePath, ModelFileError } from './agent-tty/model-file';
import { forceManagedArgs, managedDir } from './agent-tty/managed';
import { loadProxyFile, proxyFilePath, ProxyFileError } from './agent-tty/proxy-file';

/** 컨테이너에서 도는 자체 CLI의 명령 실행 알림: 쓰기를 가두는 것은 OS 샌드박스가 아니라 컨테이너다 */
const CONTAINER_CONFINED_NOTICE = '이 컨테이너가 명령의 쓰기를 가둡니다(읽기 전용 루트, 작업 폴더·홈·임시 폴더만 쓸 수 있습니다). 명령 안에서 bwrap 같은 도구는 쓰지 않습니다';

/**
 * API 모드의 자체 에이전트 CLI 진입점(ADR-225). claude CLI와 같은 인자로 불리고, 모델은 `--settings` 파일 옆의
 * agent-model.json에서 읽는다. 모델 파일을 읽지 못하면 세션을 시작하지 않고 사유를 stderr에 적고 1로 끝난다
 */
async function main(): Promise<number> {
  const args = process.argv.slice(2);
  if (args.includes('--version')) {
    const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
    process.stdout.write(`${version} (jangseung agent)\n`);
    return 0;
  }
  // 컨테이너 번들(관리 모드): 설정·도구 설정은 늘 관리 폴더(읽기 전용 마운트)의 것이다. 모델 키는 없고, 서버 프록시 주소와 세션 토큰만 있다
  const managed = managedDir();
  if (managed) return runManaged(managed, args);
  const { settingsFile } = parseInteractiveArgs(args);
  if (!settingsFile) {
    process.stderr.write('--settings 파일이 필요합니다(모델 파일을 그 폴더에서 찾습니다)\n');
    return 1;
  }
  let loaded;
  try {
    loaded = loadModelFile(modelFilePath(settingsFile));
  } catch (error) {
    if (!(error instanceof ModelFileError)) throw error;
    process.stderr.write(`${error.message}\n`);
    return 1;
  }
  const abort = new AbortController();
  for (const name of ['SIGTERM', 'SIGHUP'] as const) process.once(name, () => abort.abort());
  await runInteractiveSession({
    args,
    cwd: process.cwd(),
    client: clientForProfile(loaded.profile, { env: loaded.env }),
    stdin: process.stdin,
    stdout: process.stdout,
    pricing: loaded.profile.pricing,
    signal: abort.signal,
    scrubEnvNames: [apiKeyEnvName(loaded.profile)],
    // 관문 폴더(훅 스크립트·주소·설정·모델 파일)는 Bash가 쓰지 못한다
    sandbox: { denyWrite: [path.resolve(path.dirname(settingsFile))] },
  });
  return 0;
}

/**
 * 컨테이너 방식의 자체 CLI. 모델 요청은 서버 프록시로 간다: 클라이언트는 프록시 주소를 기준 주소로, 세션 토큰을 API 키 자리로 쓴다.
 * 그래서 이 프로세스의 환경·인자·파일 어디에도 모델 키가 없다. 프록시가 요청의 모델을 서버 허용 목록과 견주고 서버의 키를 붙인다
 */
async function runManaged(dir: string, args: string[]): Promise<number> {
  let loaded;
  try {
    loaded = loadProxyFile(proxyFilePath(dir));
  } catch (error) {
    if (!(error instanceof ProxyFileError)) throw error;
    process.stderr.write(`${error.message}\n`);
    return 1;
  }
  const abort = new AbortController();
  for (const name of ['SIGTERM', 'SIGHUP'] as const) process.once(name, () => abort.abort());
  const profile = { ...loaded.profile, baseUrl: loaded.url };
  await runInteractiveSession({
    args: forceManagedArgs(args, dir),
    cwd: process.cwd(),
    client: clientForProfile(profile, { env: { [apiKeyEnvName(profile)]: loaded.token } }),
    stdin: process.stdin,
    stdout: process.stdout,
    pricing: profile.pricing,
    signal: abort.signal,
    scrubEnvNames: [apiKeyEnvName(profile)],
    sandbox: { denyWrite: [path.resolve(dir)], unsandboxedNotice: CONTAINER_CONFINED_NOTICE },
  });
  return 0;
}

main().then(
  (code) => process.exit(code),
  (error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  },
);
