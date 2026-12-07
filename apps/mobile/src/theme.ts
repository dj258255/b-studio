import { Platform } from 'react-native';
import type { Phase, GateState } from '@b-studio/phone-client';

export const color = {
  bg: '#0e1116',
  card: '#171c24',
  border: '#262d38',
  text: '#e6e9ee',
  dim: '#8b95a5',
  accent: '#6aa5ff',
  ok: '#4cc38a',
  warn: '#f5b84b',
  bad: '#ef6461',
};

export const PHASE_COLOR: Record<Phase, string> = {
  working: color.accent,
  interrupted: color.dim,
  idle: color.dim,
  input: color.warn,
  permission: color.warn,
  question: color.warn,
  done: color.dim,
  error: color.bad,
  booting: color.dim,
  dormant: color.dim,
};

export const GATE_COLOR: Record<GateState, string> = { verifying: color.accent, passed: color.ok, failed: color.bad, none: color.dim };

// 글꼴은 여기서만 정한다(화면은 fontFamily·fontWeight를 직접 쓰지 않고 `font`를 펼친다).
// 파일은 assets/fonts의 정적 OTF 넷이고 app.json의 expo-font 플러그인이 빌드 때 넣는다. 이름은 파일 이름(= PostScript 이름)이다.
// 안드로이드는 fontWeight만으로 다른 파일을 고르지 못하므로 굵기마다 글꼴 이름을 따로 둔다(fontWeight는 쓰지 않는다).
export const font = {
  regular: { fontFamily: 'Pretendard-Regular' },
  medium: { fontFamily: 'Pretendard-Medium' },
  semibold: { fontFamily: 'Pretendard-SemiBold' },
  bold: { fontFamily: 'Pretendard-Bold' },
  // 바뀐 내용·터미널 꼬리처럼 칸이 맞아야 하는 글은 고정폭 그대로 둔다
  mono: { fontFamily: Platform.select({ ios: 'Menlo', default: 'monospace' }) },
} as const;
