# 스튜디오 서버 이미지. 저장소 루트에서 빌드한다: docker build -f apps/studio/Dockerfile .
# 샌드박스와 운영 배포는 호스트의 Docker 데몬이 만들므로, 실행할 때 Docker 소켓을 넘기고 세션·배포 폴더를 호스트와 같은 경로로 마운트한다 (README)

# 막는 검사 판정의 Rust 모듈(ADR-191). 런타임 이미지와 같은 bookworm에서 빌드해야 glibc가 맞는다
FROM rust:1.90-bookworm AS native
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY crates ./crates
RUN cargo build --release --locked -p jangseung-node && cp target/release/libjangseung_node.so /jangseung_node.node

FROM node:22-bookworm-slim AS build

RUN corepack enable
WORKDIR /repo
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    npm_config_update_notifier=false \
    npm_config_store_dir=/pnpm/store \
    JANGSEUNG_SKIP_NATIVE_BUILD=1

# 잠금 파일과 패키지 목록이 같으면 의존성 층을 다시 쓴다
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# pnpm install의 postinstall이 부른다. 이 단계에는 cargo가 없어 JANGSEUNG_SKIP_NATIVE_BUILD로 건너뛰고 앞 단계의 결과를 넣는다
COPY scripts/build-native.mjs scripts/install-native.mjs scripts/
COPY apps/studio/package.json apps/studio/
COPY apps/cli/package.json apps/cli/
COPY packages/agent/package.json packages/agent/
COPY packages/sandbox/package.json packages/sandbox/
COPY packages/spec/package.json packages/spec/
# --filter로 스튜디오에 필요한 것만 설치한다(터미널 작업대 CLI는 이미지에 들어가지 않는다)
RUN --mount=type=cache,id=b-studio-pnpm,target=/pnpm/store pnpm install --frozen-lockfile --filter "@jangseung/studio..."
COPY packages ./packages
COPY --from=native /jangseung_node.node packages/sandbox/native/jangseung_node.node
COPY apps/studio ./apps/studio
# 서버는 빌드 결과물 없이 tsx로 TypeScript를 바로 돌린다(ADR-188). build는 라우트 표가 app 폴더와 같은지만 본다
RUN pnpm --filter @jangseung/studio build

# 정적 링크된 docker CLI와 compose·buildx 플러그인만 가져온다. 운영 배포 빌드는 BuildKit 캐시 마운트를 쓰므로 buildx가 필요하다
FROM docker:28-cli AS docker-cli

FROM node:22-bookworm-slim

# 마운트한 세션·프로젝트 폴더는 호스트 사용자 소유라, root로 도는 git이 dubious ownership으로 저장소를 거부한다.
# 세션 폴더는 실행 중에 새로 생기므로 경로를 하나씩 등록할 수 없어 전체를 허용한다 (docs/troubleshooting.md 33)
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates git openssh-client tar \
    && rm -rf /var/lib/apt/lists/* \
    && git config --system --add safe.directory '*'
COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker-cli /usr/local/libexec/docker/cli-plugins /usr/local/libexec/docker/cli-plugins

WORKDIR /app
# --network host로 띄우므로 기본은 호스트 루프백에만 연다. 다른 PC에 공개할 때는 인증을 켜고 HOSTNAME을 바꾼다
# 프로젝트 폴더의 이미지 기본값은 일부러 옛 이름(B_STUDIO_PROJECTS_DIR)으로 둔다: 읽는 쪽은 새 이름(JANGSEUNG_PROJECTS_DIR)을 먼저 보므로,
# 기본값을 새 이름으로 적으면 운영자가 `-e B_STUDIO_PROJECTS_DIR=...`로 정한 값이 이 기본값에 가려진다. 운영자가 새 이름으로 정하면 새 이름이 이긴다
ENV NODE_ENV=production \
    HOSTNAME=127.0.0.1 \
    PORT=3000 \
    B_STUDIO_PROJECTS_DIR=/projects

# 설치한 의존성(네이티브 모듈 포함)과 서버·워크스페이스 패키지 원본을 그대로 옮긴다
COPY --from=build /repo/package.json /repo/pnpm-workspace.yaml ./
COPY --from=build /repo/node_modules ./node_modules
COPY --from=build /repo/packages ./packages
COPY --from=build /repo/apps/studio ./apps/studio

EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=3s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/api/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
# 포트·주소는 PORT·HOSTNAME 환경 변수로 받는다(server/main.ts)
CMD ["apps/studio/node_modules/.bin/tsx", "--tsconfig", "apps/studio/tsconfig.json", "apps/studio/server/main.ts"]
