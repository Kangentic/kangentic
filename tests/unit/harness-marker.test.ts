/**
 * A design kit captured from the web demo keeps only the app's own styles, because the page
 * script skips every sheet whose element carries the harness attribute (#1495). `demo/boot.js` is
 * a classic script that imports nothing, and the capture dataset writes the name inline, so each
 * writes the value out. A file that cannot import the constant is the case test-value.md allows
 * reading as text: this holds the copies equal to the one the serializer uses.
 */

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { HARNESS_STYLE_ATTRIBUTE } from '../../src/shared/artifacts/harness-marker';

const repoFile = (...parts: string[]): string => fs.readFileSync(path.join(__dirname, '..', '..', ...parts), 'utf8');

describe('HARNESS_STYLE_ATTRIBUTE', () => {
  it('is a data attribute name', () => {
    expect(HARNESS_STYLE_ATTRIBUTE).toMatch(/^data-[a-z-]+$/);
  });

  it('is the value demo/boot.js declares, and every style boot.js creates carries it', () => {
    const boot = repoFile('demo', 'boot.js');
    expect(boot).toContain(`var HARNESS_STYLE_ATTRIBUTE = '${HARNESS_STYLE_ATTRIBUTE}';`);
    const lines = boot.split('\n');
    const created = lines.flatMap((line, index) => (/createElement\('style'\)/.test(line) ? [index] : []));
    expect(created.length).toBeGreaterThan(0);
    for (const index of created) {
      // The mark is set on the element in the lines that build it, before it is appended.
      const building = lines.slice(index, index + 6).join('\n');
      expect(building, `style created at demo/boot.js line ${index + 1}`).toContain('.setAttribute(HARNESS_STYLE_ATTRIBUTE,');
    }
  });

  it('is the value the capture dataset writes on the style it injects', () => {
    const dataset = repoFile('tests', 'captures', 'helpers', 'demo-dataset.ts');
    expect(dataset).toContain(`setAttribute('${HARNESS_STYLE_ATTRIBUTE}', '')`);
  });
});
