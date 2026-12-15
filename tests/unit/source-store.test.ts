/**
 * Unit tests for src/main/boards/shared/source-store.ts (ImportSourceStore).
 *
 * No dedicated test file existed for this class before this one. Every other
 * test that touches it (import-reconcile.test.ts, backlog-import-execute-
 * hydrate.test.ts, backlog-import-promote-dedup.test.ts,
 * backlog-promote-abort.test.ts) mocks ImportSourceStore wholesale, so the
 * real writeConfig() path - including the .kangentic directory creation that
 * used to be an explicit fs.mkdirSync before this diff folded it into
 * safeWriteJson (.claude/rules/guarded-sync-writes.md) - had zero real-disk
 * coverage anywhere in the suite.
 *
 * Uses a real temp directory per test, mirroring
 * tests/unit/browser-url-store.test.ts's technique, so directory creation
 * and the read/write round trip both happen on a real filesystem rather than
 * through a mock.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { ConfigManager } from '../../src/main/config/config-manager';
import { ImportSourceStore, registerSourceUrlParser } from '../../src/main/boards/shared/source-store';
import type { ExternalSource } from '../../src/shared/types';

// A refused write below reaches the failure report, which must not reach Sentry.
vi.mock('../../src/main/analytics/error-reporting', () => ({ reportHandledError: vi.fn() }));

// This file never imports the Trello adapter, and each test file runs in its
// own module graph, so the stand-in parser below is the only 'trello' parser
// registered here.
const TEST_SOURCE: ExternalSource = 'trello';

registerSourceUrlParser(TEST_SOURCE, {
  parse: (url) => ({ repository: url.replace(/^https?:\/\//, '') }),
  buildLabel: (repository) => `Trello: ${repository}`,
});

let tmpDir: string;
let configManager: ConfigManager;
let store: ImportSourceStore;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'source-store-'));
  configManager = new ConfigManager();
  store = new ImportSourceStore(tmpDir, configManager);
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('ImportSourceStore against a real project directory', () => {
  it('creates the .kangentic directory on the first add, when it does not exist yet', () => {
    // tmpDir has no .kangentic subdir yet.
    store.add(TEST_SOURCE, 'https://trello.com/b/abc123');
    const configPath = path.join(tmpDir, '.kangentic', 'config.json');
    expect(fs.existsSync(configPath)).toBe(true);
  });

  it('persists an added source that list() reads back from disk', () => {
    const added = store.add(TEST_SOURCE, 'https://trello.com/b/abc123');
    const listed = store.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]).toEqual(added);
    expect(listed[0].repository).toBe('trello.com/b/abc123');
  });

  it('preserves other config.json keys already on disk (merges, does not clobber)', () => {
    const dir = path.join(tmpDir, '.kangentic');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ someOtherSetting: 'keep-me' }));

    store.add(TEST_SOURCE, 'https://trello.com/b/abc123');

    const raw = fs.readFileSync(path.join(dir, 'config.json'), 'utf-8');
    const parsed = JSON.parse(raw) as { someOtherSetting?: string; importSources?: unknown[] };
    expect(parsed.someOtherSetting).toBe('keep-me');
    expect(parsed.importSources).toHaveLength(1);
  });

  it('keeps a project setting whose own write failed when a source is added after it', () => {
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw new Error('refused'); });
    try {
      expect(configManager.saveProjectOverrides(tmpDir, { theme: 'ember' })).toBe(false);
    } finally {
      rename.mockRestore();
    }

    store.add(TEST_SOURCE, 'https://trello.com/b/abc123');

    const saved = JSON.parse(fs.readFileSync(path.join(tmpDir, '.kangentic', 'config.json'), 'utf-8'));
    expect(saved.theme).toBe('ember');
    expect(saved.importSources).toHaveLength(1);
  });

  it('remove() deletes a persisted source', () => {
    const added = store.add(TEST_SOURCE, 'https://trello.com/b/abc123');
    store.remove(added.id);
    expect(store.list()).toEqual([]);
  });

  it('updateLabel() persists the new label', () => {
    const added = store.add(TEST_SOURCE, 'https://trello.com/b/abc123');
    store.updateLabel(added.id, 'My Renamed Board');
    expect(store.list()[0].label).toBe('My Renamed Board');
  });

  it('add() is idempotent for the same source+repository and does not write a duplicate', () => {
    const first = store.add(TEST_SOURCE, 'https://trello.com/b/abc123');
    const second = store.add(TEST_SOURCE, 'https://trello.com/b/abc123');
    expect(second).toEqual(first);
    expect(store.list()).toHaveLength(1);
  });
});

describe('ImportSourceStore.add with a prepared source', () => {
  const url = 'https://trello.com/b/typed-query';

  it('stores the prepared label and the completed repository, not the parsed ones', () => {
    const added = store.add(TEST_SOURCE, url, { label: 'Sprint board', repository: 'site.example|project = X' });

    expect(added.label).toBe('Sprint board');
    expect(added.repository).toBe('site.example|project = X');
    expect(store.list()[0]).toMatchObject({ label: 'Sprint board', repository: 'site.example|project = X', url });
  });

  it('returns the existing source for the same completed repository, without a duplicate', () => {
    const prepared = { label: 'Sprint board', repository: 'site.example|project = X' };
    const first = store.add(TEST_SOURCE, url, prepared);
    // A different typed URL that completes to the same repository is the same source.
    const second = store.add(TEST_SOURCE, 'https://trello.com/b/other-spelling', { label: 'Renamed', repository: prepared.repository });

    expect(second).toEqual(first);
    expect(store.list()).toHaveLength(1);
  });

  it('dedupes on the completed repository, not on what the URL parser reads', () => {
    store.add(TEST_SOURCE, url, { label: 'A', repository: 'site.example|one' });
    store.add(TEST_SOURCE, url, { label: 'B', repository: 'site.example|two' });

    expect(store.list().map((source) => source.repository)).toEqual(['site.example|one', 'site.example|two']);
  });

  it('stores and returns scopeKind and host when the prepared source carries them', () => {
    const added = store.add(TEST_SOURCE, url, {
      label: 'acme/platform',
      repository: 'git.example.com|group:acme/platform',
      scopeKind: 'group',
      host: 'git.example.com',
    });

    expect(added.scopeKind).toBe('group');
    expect(added.host).toBe('git.example.com');
    expect(store.list()[0]).toMatchObject({ scopeKind: 'group', host: 'git.example.com' });
    const raw = JSON.parse(fs.readFileSync(path.join(tmpDir, '.kangentic', 'config.json'), 'utf-8')) as {
      importSources: Array<{ scopeKind?: string; host?: string }>;
    };
    expect(raw.importSources[0].scopeKind).toBe('group');
    expect(raw.importSources[0].host).toBe('git.example.com');
  });

  it('stores neither scopeKind nor host for a prepared source without them', () => {
    const added = store.add(TEST_SOURCE, url, { label: 'Sprint board', repository: 'site.example|project = X' });

    expect(added).not.toHaveProperty('scopeKind');
    expect(added).not.toHaveProperty('host');
    const persisted = store.list()[0];
    expect(persisted).not.toHaveProperty('scopeKind');
    expect(persisted).not.toHaveProperty('host');
  });

  it('returns the existing scoped source when the same repository is added again', () => {
    const prepared = {
      label: 'acme/platform',
      repository: 'git.example.com|group:acme/platform',
      scopeKind: 'group' as const,
      host: 'git.example.com',
    };
    const first = store.add(TEST_SOURCE, url, prepared);
    const second = store.add(TEST_SOURCE, url, prepared);

    expect(second).toEqual(first);
    expect(second.scopeKind).toBe('group');
    expect(store.list()).toHaveLength(1);
  });

  it('falls back to the URL parser label when the prepared label is blank', () => {
    const added = store.add(TEST_SOURCE, url, { label: '   ', repository: 'site.example|project = X' });

    expect(added.label).toBe('Trello: site.example|project = X');
  });
});

describe('ImportSourceStore: a typed name, and a source type this build no longer has', () => {
  it('saves a typed name as the source\'s name, and renames it without touching its repository', () => {
    const added = store.add(TEST_SOURCE, 'https://trello.com/b/abc123', undefined, undefined, '  OpenSpec changes ');
    expect(added.label).toBe('OpenSpec changes');

    const renamed = store.update(added.id, { taskLabel: 'openspec', name: 'Changes' });
    expect(renamed).toMatchObject({ label: 'Changes', repository: 'trello.com/b/abc123', taskLabel: 'openspec' });
    // A blank name keeps the one it has.
    expect(store.update(added.id, { taskLabel: 'openspec', name: '   ' })?.label).toBe('Changes');
  });

  // Repository folder was removed (#965). A saved one is dropped, not shown as a
  // row that can no longer import. Red trigger: return the file's list unfiltered.
  it('drops a saved source whose type has no adapter any more, and leaves it out of the next write', () => {
    const dir = path.join(tmpDir, '.kangentic');
    fs.mkdirSync(dir, { recursive: true });
    const folder = { id: 'old', source: 'repo_folder', label: 'openspec/changes', repository: 'openspec/changes', url: 'openspec/changes', createdAt: '2026-11-01T00:00:00.000Z' };
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ importSources: [folder] }));

    expect(store.list()).toEqual([]);

    store.add(TEST_SOURCE, 'https://trello.com/b/abc123');
    const written = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf-8')) as { importSources: Array<{ source: string }> };
    expect(written.importSources.map((source) => source.source)).toEqual([TEST_SOURCE]);
  });
});
