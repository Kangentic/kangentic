/**
 * Every committed probe (`scripts/probe-*`, a file or a folder) must be named where the decision it
 * backs lives: a source comment, a doc, a rule, a test or a workflow. A probe nothing names is
 * scratch that outlived its task, and the rule is `.claude/rules/scratch-probes.md`.
 *
 * A probe counts as named when a file outside `scripts/` names it, or when a probe that is itself
 * named does (a helper such as `probe-ssh-daemon.entry.ts` is named through `probe-ssh-daemon.mjs`).
 * A probe naming itself, in its own `Usage:` line, does not count, and two probes nothing else names
 * cannot vouch for each other. Other scripts under `scripts/` do not count either: one can mention a
 * probe in a comment without using it.
 *
 * A name matches only whole: `agent-probe-cache.json` does not name `probe-cache.mjs`.
 *
 * Tier: Unit. Reads the working tree through `git ls-files`.
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

const ROOT = path.resolve(__dirname, '../..');
const THIS_TEST = 'tests/unit/probe-scripts-cited.test.ts';
const PROBE_PREFIX = 'scripts/probe-';
/** Larger files are data (a lockfile, a captured transcript), not where a decision is written down. */
const MAX_ROOT_BYTES = 4 * 1024 * 1024;

interface ProbeCorpus {
  /** Probe name (a file's basename or a folder's name) to the text of its file or every file in its folder. */
  probes: Map<string, string>;
  /** Every file outside `scripts/`, joined. */
  rootText: string;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function nameMatcher(name: string): RegExp {
  return new RegExp(`(?<![\\w-])${escapeRegExp(name)}(?![\\w-])`, 'g');
}

function names(text: string, name: string): boolean {
  return nameMatcher(name).test(text);
}

/** The probes nothing outside `scripts/` names, directly or through a named probe. Sorted. */
function findUncitedProbes(corpus: ProbeCorpus): string[] {
  const cited = new Set<string>();
  for (const name of corpus.probes.keys()) {
    if (names(corpus.rootText, name)) cited.add(name);
  }
  let grew = true;
  while (grew) {
    grew = false;
    for (const name of corpus.probes.keys()) {
      if (cited.has(name)) continue;
      for (const citer of cited) {
        if (citer !== name && names(corpus.probes.get(citer) ?? '', name)) {
          cited.add(name);
          grew = true;
          break;
        }
      }
    }
  }
  return [...corpus.probes.keys()].filter((name) => !cited.has(name)).sort();
}

function listRepoFiles(): string[] {
  // -z prints each path raw, NUL-terminated: without it git quotes a non-ASCII path, which
  // existsSync would then drop.
  return execFileSync('git', ['-C', ROOT, 'ls-files', '-co', '--exclude-standard', '-z'], { encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024 })
    .split('\0')
    .filter(Boolean)
    .filter((file) => fs.existsSync(path.join(ROOT, file)));
}

/** A file's text, or null for a binary or an oversized file. */
function readText(file: string): string | null {
  const absolutePath = path.join(ROOT, file);
  const stat = fs.statSync(absolutePath);
  if (!stat.isFile() || stat.size > MAX_ROOT_BYTES) return null;
  const buffer = fs.readFileSync(absolutePath);
  if (buffer.includes(0)) return null;
  return buffer.toString('utf-8');
}

function readCorpus(): ProbeCorpus {
  const probes = new Map<string, string>();
  const rootTexts: string[] = [];
  for (const file of listRepoFiles()) {
    if (file.startsWith(PROBE_PREFIX)) {
      const name = file.slice('scripts/'.length).split('/')[0];
      const text = readText(file) ?? '';
      probes.set(name, `${probes.get(name) ?? ''}\n${text}`);
      continue;
    }
    if (file.startsWith('scripts/') || file === THIS_TEST) continue;
    const text = readText(file);
    if (text !== null) rootTexts.push(text);
  }
  return { probes, rootText: rootTexts.join('\n') };
}

function withoutMentions(text: string, probeNames: string[]): string {
  return probeNames.reduce((remaining, name) => remaining.replace(nameMatcher(name), ''), text);
}

describe('every committed probe is named where its decision lives', () => {
  const corpus = readCorpus();

  it('finds no probe that nothing outside scripts/ names', () => {
    const uncited = findUncitedProbes(corpus);
    expect(
      uncited,
      'These probes are named by nothing outside scripts/, directly or through a named probe:\n'
      + `${uncited.map((name) => `  scripts/${name}`).join('\n')}\n`
      + 'Name each one where the decision it backs lives (a source comment, a doc, a rule, a test or '
      + 'a workflow), or delete it. See .claude/rules/scratch-probes.md.',
    ).toEqual([]);
  });

  it('reads the probes and their citations it is meant to check (proves the collector still matches)', () => {
    expect(corpus.probes.has('probe-droid.js')).toBe(true);
    expect(corpus.probes.has('probe-ssh-rig')).toBe(true);
    expect(names(corpus.rootText, 'probe-droid.js')).toBe(true);
    // Named only through probe-ssh-daemon.mjs, which copies it into the image it builds.
    expect(names(corpus.rootText, 'probe-ssh-daemon.relay.js')).toBe(false);
    expect(names(corpus.probes.get('probe-ssh-daemon.mjs') ?? '', 'probe-ssh-daemon.relay.js')).toBe(true);
  });

  it('flags a probe and its helpers once nothing outside scripts/ names the probe', () => {
    const baseline = findUncitedProbes(corpus);
    const family = ['probe-ssh-daemon.mjs', 'probe-ssh-daemon.entry.ts'];
    const mutated = { ...corpus, rootText: withoutMentions(corpus.rootText, family) };
    const newlyUncited = findUncitedProbes(mutated).filter((name) => !baseline.includes(name));
    expect(newlyUncited).toEqual([
      'probe-ssh-daemon.agent-check.ts',
      'probe-ssh-daemon.entry.ts',
      'probe-ssh-daemon.mjs',
      'probe-ssh-daemon.relay.js',
    ]);
  });

  it('flags a probe whose only mention is its own usage line', () => {
    const probes = new Map(corpus.probes);
    probes.set('probe-fake.js', ' * Usage: node scripts/probe-fake.js\n');
    expect(findUncitedProbes({ ...corpus, probes })).toContain('probe-fake.js');
  });

  it('does not read a longer name as a citation', () => {
    const probes = new Map(corpus.probes);
    probes.set('probe-fake.js', '');
    const rootText = `${corpus.rootText}\nconfig/agent-probe-fake.json and probe-fake.jsx and probe-fake.js2 and probe-fake.js-old\n`;
    expect(findUncitedProbes({ probes, rootText })).toContain('probe-fake.js');
    expect(findUncitedProbes({ probes, rootText: `${rootText}see scripts/probe-fake.js.\n` })).not.toContain('probe-fake.js');
  });

  it('flags two probes that name only each other', () => {
    const probes = new Map(corpus.probes);
    probes.set('probe-left.mjs', 'import "./probe-right.mjs";');
    probes.set('probe-right.mjs', '// helper for probe-left.mjs');
    const uncited = findUncitedProbes({ ...corpus, probes });
    expect(uncited).toContain('probe-left.mjs');
    expect(uncited).toContain('probe-right.mjs');
  });
});
