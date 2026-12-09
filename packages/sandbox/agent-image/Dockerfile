# 세션 터미널(컨테이너 방식)의 에이전트 이미지. 기본 이미지(node:22-bookworm-slim, EDGE_IMAGE와 같다)에 codex CLI와 b-studio 자체 CLI(API 모드)를 **에이전트가 쓸 수 없는 자리**에 더한다.
# 빌드는 `pnpm agent-image:build`(packages/sandbox/agent-image/build.sh)가 한다: 자체 CLI 번들을 먼저 만들고(scripts/build-agent-bundle.mjs), 저장소 루트를 컨텍스트로 이 파일을 빌드한다.
# 이 파일을 바꾸면 이미지 이름의 판(AGENT_CODEX_IMAGE)도 올린다.
#
# 왜 이미지에 넣는가: 홈 볼륨(/home/node)은 에이전트가 쓸 수 있다. 거기에 설치한 CLI는 에이전트가 바꿔 둘 수 있고, 그 CLI가 다음 세션의 로그인을 읽는다.
# 이미지의 /opt/b-studio는 root 소유·쓰기 불가이고, 컨테이너의 루트 파일 시스템은 읽기 전용이며 node 사용자로 돈다(agentRunArgs: --read-only, --user node, --cap-drop ALL).
# 자체 CLI는 모델 키 없이 돈다: 서버의 모델 프록시(세션 토큰으로만 통한다)로 요청하고 서버가 키를 붙인다(ADR-247). 이 파일과 이미지 어디에도 키·토큰이 없다.
# OS 샌드박스(bwrap)는 넣지 않는다: --cap-drop ALL·no-new-privileges 컨테이너에서는 사용자 네임스페이스를 만들 수 없다고 판단했고(실측하지 않았다),
# 명령의 쓰기는 컨테이너(읽기 전용 루트, 작업 폴더·홈 볼륨·/tmp만 쓰기)가 가둔다(ADR-247).

# 막는 검사 판정의 Rust 모듈(ADR-191)을 이 이미지의 리눅스(glibc)용으로 다시 빌드한다. 번들은 .node 파일을 묶을 수 없어 번들 옆에 둔다.
# 판은 rust-toolchain.toml과 같다(이름 접기가 Rust std의 Unicode 표를 따라서 판을 고정했다, #1323). 잠금 파일(--locked)대로 받는다
FROM rust:1.100.0-bookworm AS native
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY crates ./crates
RUN cargo build --release --locked -p jangseung-node && cp target/release/libjangseung_node.so /jangseung_node.node

FROM node:22-bookworm-slim

# 고정한 판. 올릴 때는 가두기와 훅(ADR-168, ADR-180)을 다시 확인한다. 호스트의 이 컴퓨터 방식 훅을 실측한 판과 같다
ARG CODEX_VERSION=0.160.1

USER root
# 자체 CLI 번들(esbuild로 묶은 파일 하나)과 그 옆의 네이티브 모듈. 번들이 ../native와 ../../sandbox/native에서 불러온다
COPY packages/sandbox/agent-image/bundle/agent-tty.mjs /opt/b-studio/agent/dist/agent-tty.mjs
COPY packages/sandbox/agent-image/bundle/package.json /opt/b-studio/agent/package.json
COPY --from=native /jangseung_node.node /opt/b-studio/agent/native/jangseung_node.node
COPY --from=native /jangseung_node.node /opt/b-studio/sandbox/native/jangseung_node.node
RUN npm install --global --prefix /opt/b-studio/codex --no-fund --no-audit "@openai/codex@${CODEX_VERSION}" \
 && chown -R root:root /opt/b-studio \
 && chmod -R go-w,a-s /opt/b-studio \
 && test -x /opt/b-studio/codex/bin/codex \
 && test -f /opt/b-studio/agent/dist/agent-tty.mjs \
 && test -f /opt/b-studio/agent/native/jangseung_node.node \
 && test -f /opt/b-studio/sandbox/native/jangseung_node.node
USER node
