
import { describe, expect, it } from 'vitest';
import { scanTestFilesForRequirementId, type ScannedFile } from './requirements';

describe('요구사항별 테스트 훑기는 파일을 한 번만 해석한다 (트러블슈팅 122)', () => {
  it('같은 파일 객체의 내용이 바뀌면 다시 해석한다(낡은 결과를 돌려주지 않는다)', () => {
    const file: ScannedFile = { path: 'web/cart.test.ts', content: `it('R1 담는다', () => {});\n` };
    expect(scanTestFilesForRequirementId([file], 'R1')).toHaveLength(1);
    file.content = `it('R2 뺀다', () => {});\n`;
    expect(scanTestFilesForRequirementId([file], 'R1')).toHaveLength(0);
    expect(scanTestFilesForRequirementId([file], 'R2').map((match) => match.name)).toEqual(['R2 뺀다']);
  });
});
