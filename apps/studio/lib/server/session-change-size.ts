import { stripEscapes } from './session-gate-repeat';
import { cleanDraftText } from './session-terminal-draft';

/**
 * 체크포인트 하나의 변경이 크면 나누기를 권하는 알림(ADR-269). 이 모듈은 git이 준 `diff --numstat -z -M` 글을 읽어 크기를 세고, 알릴 크기인지와 보일 글을 정하는 순수 함수뿐이다.
 * 기억(세션당 하나)·알림 내기·git 실행은 `sessions.ts`가 한다.
 *
 * **알림만 한다.** 게이트 판정·체크포인트·PR은 이 모듈의 결과로 바뀌지 않는다. 틀리는 방향은 "알리지 않는 쪽"이다:
 * 읽을 수 없는 출력은 0이 아니라 모름(`undefined`)이고, 모름은 알림이 없다.
 */

/**
 * 파일이 이만큼 이상 바뀌면 알린다. 근거는 "리뷰 가능성은 변경이 클수록 떨어진다"는 실무 권고뿐이고 이 저장소에서 잰 값이 아니다(ADR-269).
 * 설정으로 열지 않았다: 사용해 보고 바꿔야 하면 상수 하나를 고친다
 */
export const CHANGE_SIZE_FILES = 20;
/** 바꾼 줄(추가+삭제)이 이만큼 이상이면 알린다(근거는 위와 같다) */
export const CHANGE_SIZE_LINES = 400;

/** 센 크기. `top`은 가장 많이 바뀐 파일(에이전트가 만든 이름이라 보이기 전에 거른다) */
export interface ChangeSize {
  files: number;
  lines: number;
  top?: string;
}

/** 알린 크기. 보이는 곳(desk·상태)이 읽는 값이고 `top`은 이미 거른 글이다 */
export interface ChangeSizeView {
  /** 이 크기를 센 체크포인트. 지금 최신 체크포인트와 다르면 보이지 않는다 */
  sha: string;
  files: number;
  lines: number;
  top?: string;
}

/**
 * 줄 수를 세지 않는 파일. 사람이 리뷰하지 않는 만들어진 파일이라 크기에 넣으면 의존성 한 줄 바꾼 체크포인트도 알림이 된다.
 * 빼면 알림이 덜 난다 — 알림 기능이라 그쪽으로 틀리는 것이 낫다. 이름(마지막 구성요소)으로만 가린다
 */
function isCountedOut(file: string): boolean {
  const name = file.slice(file.lastIndexOf('/') + 1).toLowerCase();
  return name.endsWith('.lock') || name.endsWith('.lockb') || name === 'package-lock.json' || name === 'pnpm-lock.yaml' || name === 'packages.lock.json' || name === 'npm-shrinkwrap.json' || name === 'go.sum' || name === 'gradle.lockfile' || name.endsWith('.min.js') || name.endsWith('.min.css') || name.endsWith('.map');
}

const ROW = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/;

/**
 * `git diff --numstat -z -M` 글에서 크기를 센다. 한 줄은 `추가\t삭제\t경로\0`이고, 이름 바꾸기는 `추가\t삭제\t\0옛\0새\0`다(새 이름만 센다).
 * 이진 파일은 `-\t-`라 파일로만 세고 줄은 더하지 않는다. **읽을 수 없는 모양이 하나라도 있으면 `undefined`(모름)다** — 일부만 읽은 합계로 알리거나 0으로 세지 않는다
 */
export function measureChangeSize(numstat: string): ChangeSize | undefined {
  const tokens = numstat.split('\0');
  // 마지막 NUL 뒤의 빈 조각은 끝 표시다
  if (tokens.at(-1) === '') tokens.pop();
  let files = 0;
  let lines = 0;
  let top: string | undefined;
  let topLines = 0;
  for (let index = 0; index < tokens.length; ) {
    const match = ROW.exec(tokens[index]!);
    if (!match) return undefined;
    let file = match[3]!;
    if (file === '') {
      // 이름 바꾸기·복사: 다음 두 조각이 옛 이름과 새 이름이다
      const to = tokens[index + 2];
      if (tokens[index + 1] === undefined || to === undefined || to === '') return undefined;
      file = to;
      index += 3;
    } else {
      index += 1;
    }
    if (isCountedOut(file)) continue;
    files += 1;
    const changed = (match[1] === '-' ? 0 : Number(match[1])) + (match[2] === '-' ? 0 : Number(match[2]));
    lines += changed;
    if (changed > topLines) {
      topLines = changed;
      top = file;
    }
  }
  if (!Number.isSafeInteger(files) || !Number.isSafeInteger(lines)) return undefined;
  return { files, lines, ...(top !== undefined ? { top } : {}) };
}

const TOP_CHARS = 60;

/** 화면·알림에 낼 파일 이름. 에이전트가 만든 글이라 제어 문자·이스케이프를 거르고, 길면 끝 60자만 남긴다 */
function describeFile(file: string): string {
  const clean = cleanDraftText(stripEscapes(file)).replace(/\s+/g, ' ').trim();
  return clean.length > TOP_CHARS ? `…${clean.slice(-TOP_CHARS).trimStart()}` : clean;
}

/** 알릴 크기면 보일 값을, 아니거나 모르면(`undefined`) 아무것도 돌려주지 않는다 */
export function changeSizeView(size: ChangeSize | undefined, sha = ''): ChangeSizeView | undefined {
  if (!size) return undefined;
  if (size.files < CHANGE_SIZE_FILES && size.lines < CHANGE_SIZE_LINES) return undefined;
  const top = size.top === undefined ? '' : describeFile(size.top);
  return { sha, files: size.files, lines: size.lines, ...(top ? { top } : {}) };
}

/** 세션 알림 글. 화면 문구라 내부 문서 번호를 쓰지 않는다 */
export function changeSizeNotice(view: Pick<ChangeSizeView, 'files' | 'lines' | 'top'>): string {
  const top = view.top ? describeFile(view.top) : '';
  return `이번 체크포인트가 파일 ${view.files}개, ${view.lines}줄(추가+삭제)을 바꿨습니다${top ? `. 가장 많이 바뀐 파일: ${top}` : ''}. 한 번에 리뷰하기에는 큰 변경일 수 있어 요청을 나눠 체크포인트를 작게 남기는 것을 권합니다. 잠금 파일은 세지 않았고, 게이트와 체크포인트는 그대로입니다`;
}
