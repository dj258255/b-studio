#!/usr/bin/env bash
# 원본 SVG(src/)를 make-icon.mjs로 만들고 앱 아이콘 PNG를 다시 뽑는다. node와 rsvg-convert(librsvg)가 필요하다
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p src
node make-icon.mjs
for name in light dark tinted android-foreground android-background android-monochrome; do
  rsvg-convert -w 1024 -h 1024 "src/$name.svg" -o "$name.png"
done
