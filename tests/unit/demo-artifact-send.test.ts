/**
 * The record a recorded Artifacts send turn leaves in the web demo (scripts/lib/demo-artifact-send.mjs).
 *
 * What a visitor loses if this breaks: the Artifacts timeline shows versions saved on the wrong
 * days (the capture run's own date leaks into a frame), a new version lands out of order, or a
 * note's pending prompt from a recording shows as already sent. What the capture rig loses: a
 * stray time in a saved record goes unmoved and ships a frame that changes with every recording.
 *
 * Pinned: spaceVersionsByTurn's times, its refusals, placeArtifact's copy and record rewrite, and
 * pendingPromptOf's trim. Every path is under os.tmpdir().
 */
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pendingPromptOf, placeArtifact, spaceVersionsByTurn } from '../../scripts/lib/demo-artifact-send.mjs';
import { ARTIFACT_SAVED_BEFORE_FRAME_MS } from '../../scripts/lib/demo-mcp-capture.mjs';

interface VersionRecord {
  number: number;
  savedAt: string;
  bytes: number;
  [extra: string]: unknown;
}

interface ArtifactRecord {
  id: string;
  versions: VersionRecord[];
  createdAt: string;
  updatedAt: string;
  [extra: string]: unknown;
}

const TURN_MS = 90_000;
const FRAME_CLOCK_MS = Date.parse('2030-01-10T12:00:00.000Z');

function minus(isoTime: string, milliseconds: number): string {
  return new Date(Date.parse(isoTime) - milliseconds).toISOString();
}

function previousRecord(): ArtifactRecord {
  return {
    id: 'a1',
    versions: [
      { number: 1, savedAt: '2029-03-01T10:00:00.000Z', bytes: 10 },
      { number: 2, savedAt: '2029-03-01T10:05:00.000Z', bytes: 20 },
    ],
    createdAt: '2029-03-01T09:00:00.000Z',
    updatedAt: '2029-03-01T10:05:00.000Z',
  };
}

/** `saved` is the record the agent's save wrote: its own, later clock on every time. */
function savedRecord(): ArtifactRecord {
  return {
    id: 'a1',
    versions: [
      { number: 1, savedAt: '2031-06-01T00:00:01.000Z', bytes: 10 },
      { number: 2, savedAt: '2031-06-01T00:00:02.000Z', bytes: 20 },
      { number: 3, savedAt: '2031-06-01T00:00:03.000Z', bytes: 30 },
    ],
    createdAt: '2031-06-01T00:00:00.000Z',
    updatedAt: '2031-06-01T00:00:03.000Z',
  };
}

describe('spaceVersionsByTurn', () => {
  it('puts the new version before the frame clock, and the record updated at the same moment', () => {
    const record = spaceVersionsByTurn(previousRecord(), savedRecord(), FRAME_CLOCK_MS, TURN_MS) as ArtifactRecord;
    const newestTime = new Date(FRAME_CLOCK_MS - ARTIFACT_SAVED_BEFORE_FRAME_MS).toISOString();
    expect(record.versions[2].savedAt).toBe(newestTime);
    expect(record.updatedAt).toBe(newestTime);
  });

  it('moves each earlier version back from the time the recording so far gave it, not from the save', () => {
    const previous = previousRecord();
    const record = spaceVersionsByTurn(previous, savedRecord(), FRAME_CLOCK_MS, TURN_MS) as ArtifactRecord;
    expect(record.versions[0].savedAt).toBe(minus(previous.versions[0].savedAt, TURN_MS));
    expect(record.versions[1].savedAt).toBe(minus(previous.versions[1].savedAt, TURN_MS));
    expect(record.createdAt).toBe(minus(previous.createdAt, TURN_MS));
  });

  it('keeps every other field of the saved record', () => {
    const record = spaceVersionsByTurn(previousRecord(), savedRecord(), FRAME_CLOCK_MS, TURN_MS) as ArtifactRecord;
    expect(record.versions.map((version) => version.bytes)).toEqual([10, 20, 30]);
    expect(record.id).toBe('a1');
  });

  it('refuses a turn that saved no new version, or two', () => {
    const none = { ...savedRecord(), versions: previousRecord().versions };
    expect(() => spaceVersionsByTurn(previousRecord(), none, FRAME_CLOCK_MS, TURN_MS)).toThrow(/0 new versions/);
    const two = savedRecord();
    two.versions.push({ number: 4, savedAt: '2031-06-01T00:00:04.000Z', bytes: 40 });
    expect(() => spaceVersionsByTurn(previousRecord(), two, FRAME_CLOCK_MS, TURN_MS)).toThrow(/2 new versions/);
  });

  it.each([0, -5, Number.NaN])('refuses a turn length of %s', (turnMs) => {
    expect(() => spaceVersionsByTurn(previousRecord(), savedRecord(), FRAME_CLOCK_MS, turnMs)).toThrow(/recorded length/);
  });

  it('refuses a time on the record that nothing here moves, naming where', () => {
    const published = { ...savedRecord(), published: { at: '2031-06-01T00:00:05.000Z' } };
    expect(() => spaceVersionsByTurn(previousRecord(), published, FRAME_CLOCK_MS, TURN_MS)).toThrow(/record\.published\.at/);
  });

  it('refuses a time on a version besides its savedAt, naming the version', () => {
    const saved = savedRecord();
    saved.versions[1] = { ...saved.versions[1], reviewedAt: '2031-06-01T00:00:05.000Z' };
    expect(() => spaceVersionsByTurn(previousRecord(), saved, FRAME_CLOCK_MS, TURN_MS)).toThrow(/v2\.reviewedAt/);
  });
});

describe('placeArtifact and pendingPromptOf', () => {
  const cleanup: string[] = [];
  afterEach(() => {
    for (const directory of cleanup.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
  });

  function fixture(recorded: Record<string, unknown>): { fixtureFolder: string; storeRoot: string } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'demo-artifact-send-'));
    cleanup.push(root);
    const fixtureFolder = path.join(root, 'fixture');
    fs.mkdirSync(path.join(fixtureFolder, 'v1'), { recursive: true });
    fs.writeFileSync(path.join(fixtureFolder, 'v1', 'canvas.json'), '{"boards":[]}');
    fs.writeFileSync(path.join(fixtureFolder, 'artifact.json'), JSON.stringify({ id: 'a1', taskId: 'task-recorded', ...recorded }));
    return { fixtureFolder, storeRoot: path.join(root, 'store') };
  }

  it('copies the folder under the preview task, replacing what was there, and names that task', () => {
    const { fixtureFolder, storeRoot } = fixture({});
    const stale = path.join(storeRoot, 'task-preview', 'a1', 'stale.txt');
    fs.mkdirSync(path.dirname(stale), { recursive: true });
    fs.writeFileSync(stale, 'old');

    const { placed, folder } = placeArtifact({ fixtureFolder, storeRoot, previewTaskId: 'task-preview', pendingPrompt: null });

    expect(folder).toBe(path.join(storeRoot, 'task-preview', 'a1'));
    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.readFileSync(path.join(folder, 'v1', 'canvas.json'), 'utf-8')).toBe('{"boards":[]}');
    expect(placed.taskId).toBe('task-preview');
    expect(JSON.parse(fs.readFileSync(path.join(folder, 'artifact.json'), 'utf-8'))).toEqual(placed);
  });

  it('drops a pending prompt the fixture recorded, and writes the one given', () => {
    const { fixtureFolder, storeRoot } = fixture({ pendingPrompt: ['recorded note'] });
    const withNone = placeArtifact({ fixtureFolder, storeRoot, previewTaskId: 'task-preview', pendingPrompt: null });
    expect('pendingPrompt' in withNone.placed).toBe(false);
    expect('pendingPrompt' in JSON.parse(fs.readFileSync(path.join(withNone.folder, 'artifact.json'), 'utf-8'))).toBe(false);

    const withNotes = placeArtifact({ fixtureFolder, storeRoot, previewTaskId: 'task-preview', pendingPrompt: ['Make it wider'] });
    expect(withNotes.placed.pendingPrompt).toEqual(['Make it wider']);
    expect(JSON.parse(fs.readFileSync(path.join(withNotes.folder, 'artifact.json'), 'utf-8')).pendingPrompt).toEqual(['Make it wider']);
  });

  it('leaves the fixture itself untouched', () => {
    const { fixtureFolder, storeRoot } = fixture({ pendingPrompt: ['recorded note'] });
    placeArtifact({ fixtureFolder, storeRoot, previewTaskId: 'task-preview', pendingPrompt: null });
    expect(JSON.parse(fs.readFileSync(path.join(fixtureFolder, 'artifact.json'), 'utf-8')).taskId).toBe('task-recorded');
  });

  it('trims each note the way main keeps it', () => {
    expect(pendingPromptOf({ notes: [{ text: '  Make it wider \n' }, { text: 'Add a legend' }] })).toEqual(['Make it wider', 'Add a legend']);
  });
});
