# 시작하기

## 요구 사항

- Node.js 22 이상
- pnpm 10.29.3
- Rust 툴체인(cargo, [rustup](https://rustup.rs)). `pnpm install`이 Rust로 옮긴 판정 모듈을 빌드합니다
- Docker Desktop 또는 Colima
- Git
- 실제 모델 실행 시 Anthropic API 키 또는 로그인된 Claude Code CLI

## 설치

```bash
git clone https://github.com/dj258255/b-studio.git
cd b-studio
corepack enable
pnpm install
pnpm test
pnpm typecheck
```

## 주문 예제 실행

```bash
pnpm studio up examples/orders
```

준비가 끝나면 web 미리보기와 API 계약 주소가 표시됩니다. 종료할 때 `Ctrl+C`를 누르면 샌드박스 전용 컨테이너와 볼륨을 정리합니다. 문제를 분석하려고 환경을 남길 때만 `--keep`을 사용하세요.

## 터미널 작업대

```bash
# 스튜디오를 뒤에서 띄우고 터미널 작업대를 연다(개인 PC의 Claude Code 로그인 사용)
pnpm studio

# 모델을 호출하지 않는 시연 모드
pnpm studio --mode demo
```

웹 화면은 없습니다. `Ctrl-b n`으로 프로젝트를 고르고 새 요청을 보냅니다. 로컬 로그인 모드는 개인 PC 전용입니다.

`pnpm studio launch`는 스튜디오 서버만 백그라운드로 켭니다(브라우저는 열지 않고, `pnpm studio stop`으로 끕니다). 이미 떠 있는 스튜디오에 터미널 작업대만 붙이려면 `pnpm studio desk`를 씁니다.

## 스크립트에서 요청하기

터미널 없이 한 번 돌리고 끝나던 `studio agent` 명령은 없어졌습니다. 요청은 세션 터미널로 보내고, 스크립트는 스크립트 제어 명령을 씁니다.

```bash
id=$(pnpm studio new orders "주문 목록에 상태 필터를 추가해 줘")   # 규칙으로 AI를 골라 세션 터미널로 보낸다
pnpm studio wait "$id" --for idle --timeout 900               # 0이면 쉬는 중이고 게이트 통과, 1이면 게이트 실패
pnpm studio read "$id" --lines 40                             # 터미널 화면의 마지막 40줄
```

다음 단계는 [[프로젝트 설정|Project-Configuration]]입니다. 더 자세한 로컬 실행 설명은 [저장소 시작 가이드](https://github.com/dj258255/b-studio/blob/main/docs/getting-started.md)를 참고하세요.
