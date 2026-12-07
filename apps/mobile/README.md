# jangseung 휴대폰 앱 (Expo)

휴대폰은 얇은 화면입니다. 컴퓨터의 jangseung이 세션 터미널을 돌리고, 이 앱은 그 화면을 받아 보여 주고 키를 보냅니다. 쓰는 법과 한계는 [docs/phone-app.md](../../docs/phone-app.md)입니다.

이 폴더는 **pnpm 작업 공간 밖**입니다(`pnpm-workspace.yaml`의 `!apps/mobile`). React Native·Expo 의존성이 루트 잠금 파일과 CI 설치를 무겁게 하기 때문입니다. 잠금 파일은 두지 않습니다.

```sh
cd apps/mobile
npm install
npx expo start          # 휴대폰의 Expo Go로 QR을 읽어 엽니다(Expo SDK 58)
npx tsc --noEmit        # 타입 검사
```

앱 아이콘은 장승입니다. 둥근 네모 세 칸(관모·얼굴·몸)을 쌓았고, 얼굴에는 터미널 글자 눈 `>` `-`를 뚫었습니다. 먹색 바탕에 나무색으로 칠하고 화면 왼쪽 위에 둡니다.
- 원본 SVG(`assets/icon/src/`)는 `assets/icon/make-icon.mjs`가 만듭니다. 모양·색을 바꿀 때는 이 파일을 고치고 `assets/icon/render.sh`로 SVG와 PNG를 함께 다시 뽑습니다. librsvg의 `rsvg-convert`가 필요합니다.
- iOS는 밝은·어두운·색조 세 변형을 씁니다. 밝은 것은 투명한 곳이 없는 1024px 정사각형이고, 모서리는 시스템이 깎습니다.
- 안드로이드 적응형 아이콘은 전경·배경·단색(테마 아이콘)으로 나눕니다. 원으로 깎는 기기가 있어서, 장승을 108dp 캔버스 중 지름 66dp 안전 구역 안에서 왼쪽 위로 가능한 만큼 옮깁니다. 이 위치는 스크립트가 계산합니다.
- 아이콘은 Expo Go에서는 보이지 않습니다. 빌드한 앱으로 확인합니다.

통신 부분은 `../../packages/phone-client`의 소스를 Metro가 직접 읽습니다(`metro.config.js`). 앱을 고칠 때 통신·입력 규칙은 그 패키지에서 고치고 `pnpm test`의 시험(`apps/studio/lib/server/phone/phone-client.test.ts`)으로 확인합니다.
