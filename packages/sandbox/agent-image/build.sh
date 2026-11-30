#!/bin/sh
# 에이전트 이미지(codex·자체 CLI 포함)를 만든다. 이 스크립트는 사람이 부른다 — 시험과 CI는 이미지를 만들지 않는다.
# 이미지 이름은 packages/sandbox/src/docker/agent-image.ts의 AGENT_CODEX_IMAGE와 같아야 한다(시험이 확인한다).
# 순서: 자체 CLI 번들을 먼저 만들고(scripts/build-agent-bundle.mjs, esbuild), 저장소 루트를 컨텍스트로 Dockerfile을 빌드한다(리눅스용 네이티브 모듈은 Dockerfile의 native 단계가 만든다).
set -eu
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../../.." && pwd)
tag=$(sed -n "s/^export const AGENT_CODEX_IMAGE = '\(.*\)';$/\1/p" "$here/../src/docker/agent-image.ts")
[ -n "$tag" ] || { echo "AGENT_CODEX_IMAGE를 읽지 못했습니다" >&2; exit 1; }
node "$root/scripts/build-agent-bundle.mjs"
exec docker build --file "$here/Dockerfile" --tag "$tag" "$root"
