/**
 * `AgentAdapter.reportsCompaction` against what each adapter wires. The design guide is kept past a
 * session only for an agent that declares it (`src/main/artifacts/design-guide-delivery.ts`), so a
 * declaration with no compaction event keeps a guide the conversation summarized away, and an
 * event with no declaration pastes the guide again in every new session.
 *
 * An adapter reports a compaction when a file in its folder raises the `Compact` event (a hook
 * bridged to `E.Compact`, a parser emitting `EventType.Compact`, a plugin line `type: 'compact'`),
 * or when it loads the activity plugin of a folder that does (the Kilo CLI loads OpenCode's).
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const ADAPTERS_DIR = path.resolve(__dirname, '../../src/main/agent/adapters');
const RAISES_COMPACT = /\bE\.Compact\b|\bEventType\.Compact\b|type: 'compact'/;
const LOADS_PLUGIN_FROM = /import\s*\{[^}]*\b(?:activityPluginUrl|packagedPluginScript)\b[^}]*\}\s*from\s*'\.\.\/([\w-]+)\//g;
const DECLARES = /readonly reportsCompaction = true;/;

function sourcesOf(folder: string): string[] {
  const found: string[] = [];
  const walk = (directory: string): void => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(ts|mjs|js)$/.test(entry.name)) found.push(fs.readFileSync(full, 'utf8'));
    }
  };
  walk(path.join(ADAPTERS_DIR, folder));
  return found;
}

function adapterFolders(): string[] {
  return fs.readdirSync(ADAPTERS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .filter((entry) => fs.readdirSync(path.join(ADAPTERS_DIR, entry.name)).some((file) => file.endsWith('-adapter.ts')))
    .map((entry) => entry.name);
}

function adapterSource(folder: string): string {
  const file = fs.readdirSync(path.join(ADAPTERS_DIR, folder)).find((name) => name.endsWith('-adapter.ts'));
  if (!file) throw new Error(`No adapter file in ${folder}`);
  return fs.readFileSync(path.join(ADAPTERS_DIR, folder, file), 'utf8');
}

describe('reportsCompaction', () => {
  const folders = adapterFolders();
  const raisesOwn = new Set(folders.filter((folder) => sourcesOf(folder).some((source) => RAISES_COMPACT.test(source))));

  function reports(folder: string): boolean {
    if (raisesOwn.has(folder)) return true;
    return sourcesOf(folder).some((source) =>
      [...source.matchAll(LOADS_PLUGIN_FROM)].some((match) => raisesOwn.has(match[1])));
  }

  it('finds the adapters it checks', () => {
    expect(folders.length).toBeGreaterThan(10);
    expect(raisesOwn.has('claude')).toBe(true);
  });

  it.each(adapterFolders())('is declared by %s exactly when it reports a compaction', (folder) => {
    expect(DECLARES.test(adapterSource(folder))).toBe(reports(folder));
  });
});
