#!/usr/bin/env bash
# SVG 원본(src/)에서 앱 아이콘 PNG를 다시 뽑는다. rsvg-convert(librsvg)가 필요하다
set -euo pipefail
cd "$(dirname "$0")"
for name in light dark tinted android-foreground android-background android-monochrome; do
  rsvg-convert -w 1024 -h 1024 "src/$name.svg" -o "$name.png"
done
