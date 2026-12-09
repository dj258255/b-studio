/**
 * 네이티브 모듈(`jangseung_node.node`)을 불러오지 못했을 때의 안내. spec·sandbox가 같은 글을 쓴다.
 * 저장소에서는 빌드가 빠진 것이 흔한 원인이고, Homebrew 설치본에서는 macOS 격리 표시가 남아 불러오기가 막힌 것이 흔한 원인이다
 * (격리 표시가 남은 설치본은 이 오류로 끝난다. 로컬 tap 리허설에서 확인함)
 */
export function nativeLoadMessage(detail: string): string {
  return [
    'jangseung 네이티브 모듈을 불러오지 못했습니다.',
    '저장소에서 실행 중이면 저장소 루트에서 pnpm build:native 를 실행하세요.',
    'Homebrew로 설치했다면 brew reinstall --cask jangseung 으로 다시 설치하세요(macOS 격리 표시가 남았을 수 있습니다).',
    `원인: ${detail}`,
  ].join(' ');
}
