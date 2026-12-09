#!/bin/sh
# 샌드박스 켜기 벡터(ADR-264)와 그 Rust 시험이 함께 쓰는 가짜 docker. 진짜 docker를 부르지 않는다.
#
# 기록(calls.log): 호출마다 한 줄. `인자1 US 인자2 US … US GS 환경1 US 환경2 US …`
#   (US = 0x1f, GS = 0x1d, 인자 안의 줄바꿈은 RS = 0x1e로 바꿔 한 줄로 만든다. 동시에 도는 호출이 서로 섞이지 않게 한 번에 덧붙인다)
#   환경은 PATH·PWD·HOME 같은 흔들리는 것을 뺀 정렬된 목록이다.
# 답: 이 스크립트 옆 `ans/` 폴더의 파일로 정한다.
#   `<키>.<호출 번호>.<out|err|code|sleep|sh|hang>`을 먼저 보고, 없으면 `<키>.<out|err|code|sleep|sh|hang>`을 본다.
#   out·err의 `@ID@`는 샌드박스 id(옆의 `sandbox.id` 파일의 글)로, `@HTTP@`는 `http.port` 파일의 글로 바꾼다.
#   sh는 그 호출 안에서 읽어 들일 셸 조각(부수 효과를 흉내 낸다), hang은 그 호출이 끝나지 않고 멈춰 있게 한다(취소 시험).
# 키(동시에 도는 호출이 같은 번호표를 쓰지 않게 서비스마다 나눈다):
#   compose의 config·build·up·down·start(`composestart`)·rm(`composerm`), `list`(ps --quiet --no-trunc), `statslist`(ps --quiet),
#   `state.<서비스>`(ps --format), `port.<edge 포트>`, `logs.<서비스>`, `exec.<서비스>`,
#   docker의 inspect·`startid`(docker start)·rm·stats·`other`
D=$(dirname "$0")
A="$D/ans"

line=$(printf '%s\037' "$@" | tr '\n' '\036')
envs=$(/usr/bin/env | LC_ALL=C sort | grep -v -E '^(PATH|PWD|OLDPWD|SHLVL|_|HOME|TMPDIR)=' | tr '\n' '\037')
printf '%s\035%s\n' "$line" "$envs" >> "$D/calls.log"

id=$(cat "$D/sandbox.id" 2>/dev/null)
key=other
if [ "$1" = compose ]; then
  shift
  while [ $# -gt 0 ]; do
    case "$1" in
      --project-name|--project-directory|--file|--profile) shift 2 ;;
      *) break ;;
    esac
  done
  verb=$1
  shift
  last=
  for a in "$@"; do last=$a; done
  case "$verb" in
    config) key=config ;;
    build) key=build ;;
    up) key=up ;;
    down) key=down ;;
    start) key=composestart ;;
    rm) key=composerm ;;
    port) key=port.$last ;;
    logs) key=logs.$last ;;
    exec)
      # exec -T <서비스> sh -c <스크립트>
      key=exec.other
      prev=
      for a in "$@"; do
        if [ "$prev" = -T ]; then key=exec.$a; break; fi
        prev=$a
      done
      ;;
    ps)
      case " $* " in
        *" --no-trunc "*) key=list ;;
        *" --format "*) key=state.$last ;;
        *) key=statslist ;;
      esac
      ;;
  esac
else
  case "$1" in
    inspect) key=inspect ;;
    start) key=startid ;;
    rm) key=rm ;;
    stats) key=stats ;;
  esac
fi

n=$(cat "$D/n.$key" 2>/dev/null || echo 0)
n=$((n + 1))
echo "$n" > "$D/n.$key"

pick() {
  if [ -f "$A/$key.$n.$1" ]; then f="$A/$key.$n.$1"; elif [ -f "$A/$key.$1" ]; then f="$A/$key.$1"; else return 1; fi
  cat "$f"
}
have() { [ -f "$A/$key.$n.$1" ] || [ -f "$A/$key.$1" ]; }
sub() { sed -e "s|@ID@|$id|g" -e "s|@HTTP@|$(cat "$D/http.port" 2>/dev/null)|g"; }

if have sh; then
  if [ -f "$A/$key.$n.sh" ]; then . "$A/$key.$n.sh"; else . "$A/$key.sh"; fi
fi
if have hang; then echo $$ > "$D/hang.pid"; exec sleep 600; fi
s=$(pick sleep)
[ -n "$s" ] && sleep "$s"
pick out | sub
pick err | sub >&2
code=$(pick code)
exit ${code:-0}
