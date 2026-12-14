/**
 * The `no-restricted-imports` block in eslint.config.mjs is the mechanical half of
 * .claude/rules/shared-domain-folders.md: src/shared runs in several processes, so it never
 * imports main, renderer, preload, devtools, Electron or a Node built-in. `npm run lint` cannot
 * notice the block going missing, because deleting it (or a regex in it) makes lint pass with
 * fewer rules. If this test goes, a shared file can import `electron` or `node:fs` and break the
 * renderer and the web demo with nothing red until runtime.
 *
 * Lints virtual files through ESLint's own config resolution, so nothing is written to disk.
 *
 * Tier: Unit (no build, no browser).
 */
import { describe, it, expect } from 'vitest';
import { ESLint } from 'eslint';

const RULE_ID = 'no-restricted-imports';

/** Rule ids reported for `code` linted as if it lived at `filePath`. */
async function restrictedImportMessages(filePath: string, specifier: string): Promise<number> {
  const eslint = new ESLint({ overrideConfigFile: 'eslint.config.mjs' });
  // `export` keeps the import from being the only statement; the rule id filter ignores unused-import noise.
  const code = `import * as imported from '${specifier}';\nexport const value = imported;\n`;
  const [result] = await eslint.lintText(code, { filePath });
  return result.messages.filter((message) => message.ruleId === RULE_ID).length;
}

describe('eslint.config.mjs src/shared import restrictions', () => {
  it.each([
    ['../../main/x'],
    ['../../renderer/x'],
    ['../../preload/x'],
    ['../../devtools/x'],
  ])('reports a relative import of another process (%s) from a domain folder', async (specifier) => {
    expect(await restrictedImportMessages('src/shared/git/example.ts', specifier)).toBe(1);
  });

  it('reports a relative import of another process from the shared root', async () => {
    expect(await restrictedImportMessages('src/shared/example.ts', '../renderer/x')).toBe(1);
  });

  it.each([['electron'], ['electron/main'], ['node:fs'], ['fs'], ['fs/promises'], ['path']])(
    'reports %s from src/shared',
    async (specifier) => {
      expect(await restrictedImportMessages('src/shared/git/example.ts', specifier)).toBe(1);
    },
  );

  it.each([['../types'], ['./sibling'], ['../utils/shell-quote'], ['zod']])(
    'allows %s from src/shared',
    async (specifier) => {
      expect(await restrictedImportMessages('src/shared/git/example.ts', specifier)).toBe(0);
    },
  );

  it('does not apply to src/main', async () => {
    expect(await restrictedImportMessages('src/main/example.ts', 'node:fs')).toBe(0);
    expect(await restrictedImportMessages('src/main/example.ts', 'electron')).toBe(0);
  });
});
