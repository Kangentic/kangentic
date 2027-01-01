/**
 * The installed Linux package starts versions that are many releases newer than
 * it (.claude/rules/linux-home-install.md). It cannot change without a password,
 * so a change to what only the package can provide must be a decision: raise
 * LINUX_BASE_REVISION (build/linux-base-manifest.js), or state here that an old
 * package still does the job.
 */
import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import * as ts from 'typescript';
import { LINUX_BASE_MANIFEST_NAME as NAME_THE_APP_READS } from '../../src/main/linux-home-install/base-install';

const REPO_ROOT = path.resolve(__dirname, '../..');
const { LINUX_BASE_REVISION, LINUX_BASE_MANIFEST_NAME } = createRequire(import.meta.url)('../../build/linux-base-manifest.js') as {
  LINUX_BASE_REVISION: number;
  LINUX_BASE_MANIFEST_NAME: string;
};

/**
 * What each part looked like when the revision was last decided. After a change:
 *
 * - A new library in `depends`, or an install script a new version relies on:
 *   raise the revision. Every Linux user then approves one password.
 * - A handoff change that an older package does without: keep the revision.
 * - A minimum version of a library every supported system already has: keep the
 *   revision. Nothing new is put in place. The updater checks the system itself
 *   before it unpacks (`glibc` in linux-base.json). Decided for glibc 2.34.
 *
 * Then paste the new hash.
 */
const DECIDED = {
  revision: 1,
  parts: {
    'package dependencies': 'd9612844a08b9e75',
    'install scripts and AppArmor profile': '9aa2e76a235a72d0',
    'launch handoff': 'cd4880ebba270140',
  } as Record<string, string>,
};

const read = (file: string): string => fs.readFileSync(path.join(REPO_ROOT, file), 'utf-8').replace(/\r\n/g, '\n');
const hash = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 16);

/** The `depends` lists and the deb's fpm arguments, without comments, so a renamed artifact is no base change. */
function dependencyLists(): string {
  const config = read('electron-builder.yml');
  return ['deb', 'rpm'].map((section) => {
    const block = new RegExp(`\\n${section}:\\n((?:[ \\t].*\\n|\\n)*)`).exec(config)?.[1] ?? '';
    const entries = [...block.matchAll(/^ {4}- (.+)$/gm)].map((entry) => entry[1].trim()).sort();
    if (entries.length === 0) throw new Error(`electron-builder.yml has no ${section} depends list`);
    return `${section}: ${entries.join(', ')}`;
  }).join('\n');
}

/** Code without comments, so rewording one asks nothing. */
function codeOf(file: string): string {
  return ts.transpileModule(read(file), { compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, removeComments: true } }).outputText;
}

const PARTS: Record<string, () => string> = {
  'package dependencies': dependencyLists,
  'install scripts and AppArmor profile': () => ['after-install.tpl', 'after-remove.tpl', 'apparmor-profile.tpl']
    .map((template) => read(`node_modules/app-builder-lib/templates/linux/${template}`)).join('\n'),
  'launch handoff': () => [
    'src/main/entry.ts',
    'src/main/linux-home-install/launch-handoff.ts',
    'src/main/linux-home-install/home-install-record.ts',
    'src/main/linux-home-install/base-install.ts',
    // Bundled into the launch entry too.
    'src/main/shared/child-env.ts',
    'src/shared/release/version-compare.ts',
  ].map(codeOf).join('\n'),
};

describe('the Linux base revision', () => {
  it('was decided for the package as it is now', () => {
    const now = Object.fromEntries(Object.entries(PARTS).map(([name, contents]) => [name, hash(contents())]));
    expect(
      now,
      'Something only the installed Linux package can provide has changed. Decide whether an older package can still start '
        + 'this version (.claude/rules/linux-home-install.md), raise LINUX_BASE_REVISION if not, then update DECIDED here.',
    ).toEqual(DECIDED.parts);
    expect(LINUX_BASE_REVISION).toBe(DECIDED.revision);
  });

  it('is written under the name the app reads', () => {
    expect(LINUX_BASE_MANIFEST_NAME).toBe(NAME_THE_APP_READS);
  });

  it('leaves no install script of ours outside the pinned parts', () => {
    const config = read('electron-builder.yml');
    const keys = [...config.matchAll(/^\s+(afterInstall|afterRemove|appArmorProfile|fpm):/gm)].map((match) => match[1]);
    // fpm takes install scripts as well, so only the deb's minimum versions may use it.
    expect(keys).toEqual(['fpm']);
    const flags = [...config.matchAll(/^\s+- (--\S+)/gm)].map((match) => match[1]);
    expect(new Set(flags)).toEqual(new Set(['--deb-pre-depends']));
  });
});
