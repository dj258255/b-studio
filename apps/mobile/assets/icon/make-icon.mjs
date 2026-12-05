// 휴대폰 앱 아이콘 원본 SVG(src/)를 만든다. 실행: node make-icon.mjs (render.sh가 부른다)
// 모양: 둥근 네모 세 칸을 쌓은 장승(위 관모 · 가운데 얼굴 · 아래 몸). 얼굴에는 터미널 글자 눈 `>` `-`를 뚫는다.
// 깨비(kkaebi) 아이콘처럼 화면 왼쪽 위에 둔다. 색: 먹 바탕, 옅은 나뭇결의 나무색 장승
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const out = join(dirname(fileURLToPath(import.meta.url)), "src");
const C = {
  bgTop: "#3A3430",
  bgBottom: "#1A1716",
  woodTop: "#E9BE84",
  woodBottom: "#B0743F",
  grain: "#6B3E1C",
  grayTop: "#FFFFFF",
  grayBottom: "#9A9A9A",
  grayGrain: "#3A3A3A",
};

// 장승 세 칸. (x0, y0)는 전체 상자의 왼쪽 위, k는 배율. 상자는 너비 270k, 높이 520k
function totem(x0, y0, k) {
  const s = (v) => +(v * k).toFixed(2);
  const width = s(270);
  const gap = s(20);
  const cx = x0 + width / 2;
  const blocks = [
    { w: s(196), h: s(124), r: s(42) },
    { w: width, h: s(232), r: s(60) },
    { w: width, h: s(124), r: s(42) },
  ];
  let y = y0;
  const rects = blocks.map((b) => {
    const r = { x: +(cx - b.w / 2).toFixed(2), y: +y.toFixed(2), w: b.w, h: b.h, r: b.r };
    y += b.h + gap;
    return r;
  });
  const face = rects[1];
  const ey = +(face.y + face.h / 2).toFixed(2);
  const ew = s(50);
  const eh = s(48);
  const left = cx - s(62);
  const right = cx + s(66);
  const n = (v) => +v.toFixed(2);
  const eyes = `M ${n(left - ew / 2)} ${n(ey - eh)} L ${n(left + ew / 2)} ${ey} L ${n(left - ew / 2)} ${n(ey + eh)} M ${n(right - ew * 0.72)} ${ey} L ${n(right + ew * 0.72)} ${ey}`;
  return { rects, eyes, eyeWidth: s(42), top: y0, bottom: n(y - gap) };
}

const rectSvg = (r) => `<rect x="${r.x}" y="${r.y}" width="${r.w}" height="${r.h}" rx="${r.r}"/>`;
const mask = (t) =>
  `<mask id="totem" maskUnits="userSpaceOnUse" x="0" y="0" width="1024" height="1024"><g fill="#fff">${t.rects.map(rectSvg).join("")}</g>` +
  `<path d="${t.eyes}" fill="none" stroke="#000" stroke-width="${t.eyeWidth}" stroke-linecap="round" stroke-linejoin="round"/></mask>`;
const grain = (color) =>
  `<pattern id="grain" width="1024" height="34" patternUnits="userSpaceOnUse"><path d="M0 17 C 120 9, 260 25, 400 16 S 700 8, 1024 18" fill="none" stroke="${color}" stroke-opacity="0.18" stroke-width="3"/></pattern>`;

const background = [
  `<linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${C.bgTop}"/><stop offset="1" stop-color="${C.bgBottom}"/></linearGradient>`,
  `<radialGradient id="sheen" cx="0.25" cy="0.1" r="0.8"><stop offset="0" stop-color="#fff" stop-opacity="0.12"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient>`,
  `<pattern id="dots" width="20" height="20" patternUnits="userSpaceOnUse"><circle cx="10" cy="10" r="2" fill="#fff" fill-opacity="0.06"/></pattern>`,
].join("\n");
const backgroundBody = `<rect width="1024" height="1024" fill="url(#bg)"/><rect width="1024" height="1024" fill="url(#dots)"/><rect width="1024" height="1024" fill="url(#sheen)"/>`;

function figure(t, { top, bottom, grainColor, shadow }) {
  const defs = [
    `<linearGradient id="wood" x1="0" y1="${t.top}" x2="0" y2="${t.bottom}" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="${top}"/><stop offset="1" stop-color="${bottom}"/></linearGradient>`,
    grain(grainColor),
    `<filter id="shadow" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="16"/></filter>`,
    mask(t),
  ].join("\n");
  const shade = shadow
    ? `<rect width="1024" height="1024" fill="#000" opacity="0.4" mask="url(#totem)" filter="url(#shadow)" transform="translate(0 14)"/>`
    : "";
  const body = `${shade}<g mask="url(#totem)"><rect width="1024" height="1024" fill="url(#wood)"/><rect width="1024" height="1024" fill="url(#grain)"/></g>`;
  return { defs, body };
}
const svg = (defs, body) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">\n<defs>\n${defs}\n</defs>\n${body}\n</svg>\n`;

// iOS: 1024 캔버스, 왼쪽 위(깨비와 같은 자리). 모서리는 시스템이 깎는다
const ios = totem(196, 176, 1);
const wood = { top: C.woodTop, bottom: C.woodBottom, grainColor: C.grain };
const iosLight = figure(ios, { ...wood, shadow: true });
const iosDark = figure(ios, { ...wood, shadow: false });
const iosTinted = figure(ios, { top: C.grayTop, bottom: C.grayBottom, grainColor: C.grayGrain, shadow: false });

// 안드로이드: 108dp 중 지름 66dp(1024px 기준 반지름 313px) 원이 안전 구역.
// 0.78배로 줄이고, 모든 칸이 그 원 안에 드는 한도에서 가운데에서 왼쪽 위로 가장 멀리 옮긴다
const K = 0.78;
const SAFE = 313;
function farthest(t) {
  let max = 0;
  for (const r of t.rects) {
    for (const cx of [r.x + r.r, r.x + r.w - r.r]) {
      for (const cy of [r.y + r.r, r.y + r.h - r.r]) {
        max = Math.max(max, Math.hypot(cx - 512, cy - 512) + r.r);
      }
    }
  }
  return max;
}
const w = 270 * K;
const h = 520 * K;
let android = totem(512 - w / 2, 512 - h / 2, K);
for (let d = 1; d < 300; d += 1) {
  const t = totem(512 - w / 2 - d, 512 - h / 2 - d, K);
  if (farthest(t) > SAFE) break;
  android = t;
}
const androidFg = figure(android, { ...wood, shadow: true });

const files = {
  "light.svg": svg(`${background}\n${iosLight.defs}`, `${backgroundBody}\n${iosLight.body}`),
  "dark.svg": svg(iosDark.defs, iosDark.body),
  "tinted.svg": svg(iosTinted.defs, iosTinted.body),
  "android-background.svg": svg(background, backgroundBody),
  "android-foreground.svg": svg(androidFg.defs, androidFg.body),
  "android-monochrome.svg": svg(mask(android), `<rect width="1024" height="1024" fill="#fff" mask="url(#totem)"/>`),
};
for (const [name, text] of Object.entries(files)) writeFileSync(join(out, name), text);
console.log(`안드로이드 장승: 상자 왼쪽 위 (${android.rects[1].x.toFixed(0)}, ${android.top.toFixed(0)}), 가운데에서 가장 먼 점 ${farthest(android).toFixed(0)}px (안전 구역 반지름 ${SAFE}px)`);
