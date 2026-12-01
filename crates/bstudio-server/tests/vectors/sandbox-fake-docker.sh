#!/bin/sh
# 샌드박스 만들기·되돌리기·종료 정리 벡터(ADR-260)와 그 Rust 시험이 함께 쓰는 가짜 docker. 진짜 docker를 부르지 않는다.
# 부른 작업 폴더·인자·환경(경로·시각 따위 흔들리는 이름은 뺀다)을 기록하고, 이 스크립트 옆의 파일로 `compose config`의 답을 정한다:
#   config.json(표준 출력), config.fail(있으면 그 글을 stderr에 쓰고 종료 코드 1), config.raw(있으면 JSON 대신 이 글), config.sleep(초), config.hook(실행할 셸 조각)
# 기록: 옆에 calls.d 폴더가 있으면 호출마다 파일 하나(동시에 도는 호출이 서로 섞이지 않게), 없으면 calls.log에 덧붙인다
D=$(dirname "$0")
if [ -d "$D/calls.d" ]; then OUT="$D/calls.d/$$"; else OUT="$D/calls.log"; fi
{
  printf 'CWD=%s\n' "$(pwd -P)"
  printf 'ARGS=%s\n' "$*"
  /usr/bin/env | LC_ALL=C sort | grep -v -E '^(PATH|PWD|OLDPWD|SHLVL|_|HOME|TMPDIR)=' | sed 's/^/ENV /'
  printf -- '--\n'
} >> "$OUT"
case "$*" in
  *" config --format json"*)
    [ -f "$D/config.hook" ] && . "$D/config.hook"
    [ -f "$D/config.sleep" ] && sleep "$(cat "$D/config.sleep")"
    if [ -f "$D/config.fail" ]; then cat "$D/config.fail" >&2; exit 1; fi
    if [ -f "$D/config.raw" ]; then cat "$D/config.raw"; exit 0; fi
    cat "$D/config.json"
    ;;
  "image ls "*)
    ref=$(printf '%s' "$*" | sed -n 's/.*reference=\([^ ]*\)-\*.*/\1/p')
    printf '%s-web:latest\nother-image:tag\n' "$ref"
    ;;
esac
exit 0
