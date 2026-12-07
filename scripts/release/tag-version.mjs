// 릴리스 태그(`v<유의적 버전>`)에서 묶음 버전을 뽑는다(릴리스 워크플로가 쓴다, 추적 #1689).
// 쓰는 법: node scripts/release/tag-version.mjs <태그>   (워크플로는 태그를 환경 변수로 받아 인자 하나로만 넘긴다)
// 태그 이름은 저장소에 쓸 수 있는 사람이 정하는 값이다. 셸·경로에 닿기 전에 모양을 엄격하게 검사한다.
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** build-release.mjs의 VERSION_PATTERN과 같은 모양(빌드 메타 `+`는 받지 않음). 앞자리 0(`01`)은 거절한다 */
const TAG_PATTERN = /^v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?)$/;

export function tagToVersion(tag) {
  if (typeof tag !== 'string') throw new Error('태그가 문자열이 아닙니다');
  const match = TAG_PATTERN.exec(tag);
  if (!match) throw new Error(`태그 모양이 맞지 않습니다(v<주>.<부>.<수>[-<표지>]): ${JSON.stringify(tag)}`);
  return match[1];
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    process.stdout.write(`${tagToVersion(process.argv[2])}\n`);
  } catch (error) {
    console.error(`[tag-version] ${error.message}`);
    process.exit(1);
  }
}
