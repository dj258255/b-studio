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
