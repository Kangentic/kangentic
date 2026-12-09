/**
 * `src/shared/` stays filed by domain (.claude/rules/shared-domain-folders.md). It once held 130
 * files flat at its root, so a reader could not tell which subsystem owned a file. This fails on a
 * new file at the root and on a barrel `index.ts` in any shared folder, the two ways the folder
 * goes back to a flat or re-exporting layout without anyone deciding it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SHARED_ROOT = path.join(REPO_ROOT, 'src', 'shared');

/** The only files the root keeps, each for the reason the rule gives. */
const ROOT_ALLOWLIST = new Set(['types.ts', 'ipc-channels.ts', 'docs-links.ts']);

/** Every file under src/shared, as a path relative to it with forward slashes. */
function listSharedFiles(directory: string, prefix = ''): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const relativePath = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) files.push(...listSharedFiles(path.join(directory, entry.name), relativePath));
    else files.push(relativePath);
  }
  return files;
}

function layoutViolations(sharedFiles: readonly string[]): string[] {
  const violations: string[] = [];
  for (const file of sharedFiles) {
    if (!file.includes('/') && !ROOT_ALLOWLIST.has(file)) {
      violations.push(`${file} sits at the src/shared root. Put it in a domain folder, or in src/main or src/renderer if only one process imports it.`);
    }
    if (/(^|\/)index\.(ts|tsx)$/.test(file)) {
      violations.push(`${file} is a barrel. Import each module by its own path instead.`);
    }
  }
  return violations;
}

describe('src/shared domain folders', () => {
  const sharedFiles = listSharedFiles(SHARED_ROOT);

  it('keeps only the allowlisted files at the root and no barrel in any folder', () => {
    // Proves the walk reached the domain folders, so an empty or broken scan cannot pass.
    expect(sharedFiles.filter((file) => file.includes('/')).length).toBeGreaterThan(50);
    expect(layoutViolations(sharedFiles)).toEqual([]);
  });

  it('every allowlisted root file still exists, so the allowlist cannot go stale', () => {
    const rootFiles = new Set(sharedFiles.filter((file) => !file.includes('/')));
    expect([...ROOT_ALLOWLIST].filter((file) => !rootFiles.has(file))).toEqual([]);
  });

  it('fails a new root file and a barrel added to the real tree', () => {
    const mutated = [...sharedFiles, 'new-helper.ts', 'git/index.ts'];
    expect(layoutViolations(mutated)).toEqual([
      expect.stringContaining('new-helper.ts sits at the src/shared root'),
      expect.stringContaining('git/index.ts is a barrel'),
    ]);
  });
});
