import { realpathSync } from 'node:fs';

/**
 * 이 모듈이 `node 파일`·`tsx 파일`로 직접 실행됐는지. `selfFile`은 `import.meta.filename`(링크가 풀린 경로), `argv1`은 `process.argv[1]`(사용자가 친 경로라
 * 링크일 수 있다: macOS의 `/var` → `/private/var`, Homebrew의 링크, 링크를 건 폴더). 문자열로 비교하면 같은 파일인데 다르다고 보고 서버가 조용히 exit 0으로 끝난다.
 * 두 쪽을 모두 풀어서 비교한다. 값이 없거나 풀 수 없으면 직접 실행으로 치지 않는다(기존과 같다)
 */
export function isDirectRun(selfFile: string, argv1: string | undefined): boolean {
  if (!argv1) return false;
  try {
    return realpathSync(argv1) === realpathSync(selfFile);
  } catch {
    return false;
  }
}
