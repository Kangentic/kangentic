import { describe, expect, it } from 'vitest';
import { copyName } from '../../src/renderer/components/settings/tabs/board-prompt-copy-name';

describe('copyName', () => {
  it('appends the suffix, then numbers from 2 while the earlier names are taken', () => {
    expect(copyName('Ship it', ['Ship it'], 'copy')).toBe('Ship it copy');
    expect(copyName('Ship it', ['Ship it', 'Ship it copy'], 'copy')).toBe('Ship it copy 2');
    expect(copyName('Ship it', ['Ship it', 'Ship it copy', 'Ship it copy 2'], 'copy')).toBe('Ship it copy 3');
  });

  it('compares case and surrounding space the way prompt names are compared', () => {
    expect(copyName('Ship it', ['  SHIP IT COPY '], 'copy')).toBe('Ship it copy 2');
  });

  it('uses the translated suffix it is given', () => {
    expect(copyName('Plan', ['Plan kopie'], 'kopie')).toBe('Plan kopie 2');
  });

  // A copy over the limit could never be saved, so Duplicate on a long name
  // would open an editor whose Save is refused.
  it('cuts a long base so the copy stays within the 80-character name limit', () => {
    const base = 'x'.repeat(78);
    const first = copyName(base, [], 'copy');
    expect(first).toBe(`${'x'.repeat(75)} copy`);
    const second = copyName(base, [first], 'copy');
    expect(second).toBe(`${'x'.repeat(73)} copy 2`);
    expect(first.length).toBeLessThanOrEqual(80);
    expect(second.length).toBeLessThanOrEqual(80);
  });
});
