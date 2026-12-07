import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * 휴대폰 앱(apps/mobile)의 글꼴 규칙(#1692). 앱은 pnpm 작업 공간 밖이라 렌더하지 않고 소스를 읽어 확인한다.
 * - 글꼴 이름과 굵기는 theme.ts 한 곳에서만 정한다(화면에 fontFamily·fontWeight를 흩어 쓰지 않는다)
 * - 화면의 Text·TextInput은 본문 글꼴을 까는 ../text를 쓴다(react-native의 것을 직접 쓰면 시스템 글꼴이 나온다)
 * - 바뀐 내용·터미널 꼬리(mono 스타일)는 고정폭이다
 * - 이름이 가리키는 파일이 assets/fonts에 있고 app.json의 expo-font 플러그인이 그 파일을 넣는다
 */
const mobile = path.resolve(import.meta.dirname, '../../../../mobile');
const src = path.join(mobile, 'src');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? sourceFiles(full) : /\.(ts|tsx)$/.test(name) ? [full] : [];
  });
}
// 주석 안의 낱말(설명)은 코드가 아니다
const code = (file: string) => readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const rel = (file: string) => path.relative(src, file);
const files = sourceFiles(src);

describe('휴대폰 앱 글꼴', () => {
  it('fontFamily·fontWeight는 theme.ts 밖에서 직접 쓰지 않는다', () => {
    const offenders = files.filter((f) => rel(f) !== 'theme.ts' && /\bfont(Family|Weight)\b/.test(code(f))).map(rel);
    expect(offenders).toEqual([]);
  });

  it('Text·TextInput은 react-native에서 직접 가져오지 않고 text.tsx를 거친다', () => {
    const offenders = files
      .filter((f) => rel(f) !== 'text.tsx')
      .filter((f) => [...code(f).matchAll(/import\s*\{([^}]*)\}\s*from\s*'react-native'/g)].some((m) => /\bText(Input)?\b/.test(m[1] ?? '')))
      .map(rel);
    expect(offenders).toEqual([]);
    const wrapper = code(path.join(src, 'text.tsx'));
    expect(wrapper.match(/font\.regular/g)?.length).toBe(2);
  });

  it('mono 스타일은 고정폭이고 theme의 고정폭은 Menlo/monospace다', () => {
    const monoUsers = files.filter((f) => rel(f) !== 'theme.ts' && /\bmono:\s*\{/.test(code(f)));
    expect(monoUsers.map(rel).sort()).toEqual(['screens/ChangesScreen.tsx', 'screens/SessionScreen.tsx']);
    for (const f of monoUsers) expect(code(f)).toMatch(/\bmono:\s*\{[^}]*\.\.\.font\.mono\b/);
    expect(code(path.join(src, 'theme.ts'))).toMatch(/mono:\s*\{\s*fontFamily:\s*Platform\.select\(\{\s*ios:\s*'Menlo',\s*default:\s*'monospace'\s*\}\)/);
  });

  it('굵기마다 정적 글꼴 이름이 있고 그 파일이 있고 expo-font 플러그인이 넣는다', () => {
    const theme = code(path.join(src, 'theme.ts'));
    // 굵기 목록은 theme에서 읽는다. 쓰지 않는 굵기는 파일 하나(약 1.5MB)만큼 앱을 키우므로 화면에서 쓰는 것만 둔다
    const weights = [...theme.matchAll(/\b(\w+):\s*\{\s*fontFamily:\s*'Pretendard-\w+'/g)].map((m) => m[1]!);
    expect(weights).toEqual(['regular', 'semibold', 'bold']);
    const screens = files.filter((f) => !f.endsWith('theme.ts')).map(code).join('\n');
    for (const w of weights) expect(screens, `font.${w}를 쓰는 화면이 없다`).toMatch(new RegExp(`\\bfont\\.${w}\\b`));
    const names = weights.map((w) => new RegExp(`\\b${w}:\\s*\\{\\s*fontFamily:\\s*'(Pretendard-\\w+)'`).exec(theme)?.[1]);
    expect(names).toEqual(['Pretendard-Regular', 'Pretendard-SemiBold', 'Pretendard-Bold']);
    const app = JSON.parse(readFileSync(path.join(mobile, 'app.json'), 'utf8')) as { expo: { plugins: unknown[] } };
    const plugin = app.expo.plugins.find((p) => Array.isArray(p) && p[0] === 'expo-font') as [string, { fonts: string[] }] | undefined;
    expect(plugin?.[1].fonts.map((f) => path.basename(f, '.otf'))).toEqual(names);
    for (const f of plugin?.[1].fonts ?? []) expect(statSync(path.resolve(mobile, f)).size).toBeGreaterThan(1_000_000);
    expect(statSync(path.join(mobile, 'assets/fonts/Pretendard-OFL.txt')).size).toBeGreaterThan(0);
    expect(JSON.parse(readFileSync(path.join(mobile, 'package.json'), 'utf8')).dependencies['expo-font']).toBeTruthy();
  });
});
