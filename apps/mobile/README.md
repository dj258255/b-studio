# b-studio 휴대폰 앱 (Expo)

휴대폰은 얇은 화면입니다. 컴퓨터의 b-studio가 세션 터미널을 돌리고, 이 앱은 그 화면을 받아 보여 주고 키를 보냅니다. 쓰는 법과 한계는 [docs/phone-app.md](../../docs/phone-app.md)입니다.

이 폴더는 **pnpm 작업 공간 밖**입니다(`pnpm-workspace.yaml`의 `!apps/mobile`). React Native·Expo 의존성이 루트 잠금 파일과 CI 설치를 무겁게 하기 때문입니다. 잠금 파일은 두지 않습니다.

```sh
cd apps/mobile
npm install
npx expo start          # 휴대폰의 Expo Go로 QR을 읽어 엽니다(Expo SDK 58)
npx tsc --noEmit        # 타입 검사
```

통신 부분은 `../../packages/phone-client`의 소스를 Metro가 직접 읽습니다(`metro.config.js`). 앱을 고칠 때 통신·입력 규칙은 그 패키지에서 고치고 `pnpm test`의 시험(`apps/studio/lib/server/phone/phone-client.test.ts`)으로 확인합니다.
