import path from 'node:path';
import { deskConfigDir, loadDeskConfig } from './desk/config';
import { cliVersion, readInstallMarker } from './install-mode';
import { cachedUpdate, checkUpdate, fetchLatestVersion, updateCheckEnabled, updateNoticeLine, updateStateFile, type CheckDeps } from './update-check';

/** 저장소 루트(설치본이면 묶음의 app 폴더). 이 파일은 apps/cli/src에 있다 */
export const APP_ROOT = path.resolve(import.meta.dirname, '../../..');

/** 실제 환경의 확인 deps: 지금 판은 `cliVersion`, 기록은 HOME의 상태 폴더, 시계·네트워크는 실제 */
export function realCheckDeps(env: NodeJS.ProcessEnv = process.env, appRoot: string = APP_ROOT, over: Partial<CheckDeps> = {}): CheckDeps {
  return { current: cliVersion(appRoot), stateFile: updateStateFile(env), now: () => Date.now(), fetchLatest: () => fetchLatestVersion(), ...over };
}

/** 하루 한 번의 자동 확인을 하는지(환경 변수 > desk.json의 updateCheck > 설치본 여부) */
export function autoCheckEnabled(env: NodeJS.ProcessEnv = process.env, appRoot: string = APP_ROOT): boolean {
  let configured: boolean | undefined;
  try {
    configured = loadDeskConfig(deskConfigDir(env)).config.updateCheck;
  } catch {
    configured = undefined;
  }
  return updateCheckEnabled({ env, configured, installed: readInstallMarker(appRoot) !== undefined });
}

/** 네트워크 없이, 기록에 남은 새 판이 있으면 알림 한 줄. 끄면 없다 */
export function cachedNotice(env: NodeJS.ProcessEnv = process.env, appRoot: string = APP_ROOT, over: Partial<CheckDeps> = {}): string | undefined {
  try {
    if (!autoCheckEnabled(env, appRoot)) return undefined;
    return updateNoticeLine(cachedUpdate(realCheckDeps(env, appRoot, over)));
  } catch {
    return undefined;
  }
}

/** 하루 한 번(기록이 낡았을 때만 네트워크, 상한 3초) 확인해 알림 한 줄. 끄거나 새 판이 없거나 모르면 없다. 던지지 않는다 */
export async function autoNotice(env: NodeJS.ProcessEnv = process.env, appRoot: string = APP_ROOT, over: Partial<CheckDeps> = {}): Promise<string | undefined> {
  try {
    if (!autoCheckEnabled(env, appRoot)) return undefined;
    return updateNoticeLine(await checkUpdate(realCheckDeps(env, appRoot, over)));
  } catch {
    return undefined;
  }
}
