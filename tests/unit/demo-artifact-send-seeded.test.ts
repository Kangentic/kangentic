/**
 * The versions the artifacts-timeline scene steps through after v1 are saves an agent made in a
 * recorded turn: the matrix resumed the conversation and pasted the note main's own send path
 * builds (manifest artifactSends, scripts/lib/demo-artifact-send.mjs). A version's Prompt is what
 * the scene shows, and nothing else in the build would notice one written by hand, a send whose
 * reply never saved, or a still from another save. So this holds each send to its recording, its
 * version and its still.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEMO_SUBSCRIPTIONS_ARTIFACT } from '../captures/helpers/demo-dataset';
import { DEMO_FIXTURES_DIR } from '../captures/helpers/demo-scrollback';
import { loadDemoArtifacts, loadDemoArtifactStills } from '../captures/helpers/demo-artifacts';
import { SCENES } from '../captures/scenes';
import type { LocalArtifact } from '../../src/shared/types';

interface ArtifactSendListing {
  file: string;
  artifactId: string;
  version: number;
  scene?: string;
  note?: string;
  stopWhen: string;
}

interface SendRecording {
  stopReason: string;
  durationMs: number;
  paste?: { atMs: number; enterAtMs: number; text: string };
  answers?: Array<{ atMs: number }>;
  messageTrail?: unknown[];
}

const manifest = JSON.parse(fs.readFileSync(path.join(DEMO_FIXTURES_DIR, 'manifest.json'), 'utf-8')) as { artifactSends?: ArtifactSendListing[] };
const sends = manifest.artifactSends ?? [];
const recorded = loadDemoArtifacts();

/** The note a scene types before its Send, which is the note the view sent for it. */
function sceneNote(sceneName: string): string | null {
  const scene = SCENES[sceneName];
  for (const step of scene?.choreography ?? []) {
    if ('type' in step) return step.type.text;
  }
  return null;
}

function noteOf(send: ArtifactSendListing): string | null {
  return send.note ?? (send.scene ? sceneNote(send.scene) : null);
}

function readSend(send: ArtifactSendListing): SendRecording {
  return JSON.parse(fs.readFileSync(path.join(DEMO_FIXTURES_DIR, send.file), 'utf-8')) as SendRecording;
}

const rerecord = 'run "node scripts/capture-demo-sessions.mjs --only artifact-send" against a /preview of this checkout';

describe('recorded artifact sends', () => {
  it('lists the sends that saved v2 and v3 of the subscriptions canvas', () => {
    // Vacuity guard: every check below loops over these.
    expect(sends.map((send) => send.version)).toEqual([1, 2]);
    expect(sends.every((send) => send.artifactId === DEMO_SUBSCRIPTIONS_ARTIFACT.id)).toBe(true);
  });

  it('keeps each send whole: the note main pastes, Enter after it, and the reply cut on its save', () => {
    for (const send of sends) {
      expect(fs.existsSync(path.join(DEMO_FIXTURES_DIR, send.file)), `${send.file} is missing; ${rerecord}`).toBe(true);
      const recording = readSend(send);
      const note = noteOf(send);
      expect(note, `${send.file} names no note, by its own text or its scene's`).toBeTruthy();
      const paste = recording.paste;
      expect(paste, `${send.file} carries no paste; ${rerecord}`).toBeDefined();
      if (!paste || !note) continue;
      expect(paste.text, `${send.file} pasted no artifact block for v${send.version}`).toContain(`id="${send.artifactId}" version="${send.version}"`);
      expect(paste.text, `${send.file} pasted another note than its own`).toContain(note);
      expect(paste.enterAtMs, `${send.file} sent Enter before its paste`).toBeGreaterThan(paste.atMs);
      // Cut on the save the reply made, so the reply made exactly one version (module comment).
      expect(recording.stopReason, `${send.file} stopped on ${recording.stopReason}, not on its save`).toBe('stop-when');
      expect(new RegExp(send.stopWhen, 'i').test('Saved v2 of "Subscriptions layout"'), `${send.file}'s stopWhen does not match main's save line`).toBe(true);
      for (const answer of recording.answers ?? []) {
        expect(answer.atMs, `${send.file} answered a question before its note went in`).toBeGreaterThan(paste.enterAtMs);
      }
      expect(Array.isArray(recording.messageTrail), `${send.file} carries no messageTrail`).toBe(true);
    }
  });

  it('gives each saved version the note that asked for it as its Prompt', () => {
    const artifact = recorded[DEMO_SUBSCRIPTIONS_ARTIFACT.id]?.artifact as LocalArtifact;
    expect(artifact.versions.map((version) => version.number)).toEqual([1, ...sends.map((send) => send.version + 1)]);
    expect(artifact.versions[0].prompt, 'v1 came from the first turn, which no note asked for').toBeUndefined();
    for (const send of sends) {
      const saved = artifact.versions.find((version) => version.number === send.version + 1);
      expect(saved?.prompt, `v${send.version + 1}'s Prompt is not the note ${send.file} sent`).toEqual([noteOf(send)?.trim()]);
    }
    expect(artifact.pendingPrompt ?? [], 'a note is pending that no version took').toEqual([]);
  });

  it('has a still of every version, which the Timeline scene shows', () => {
    const stills = loadDemoArtifactStills(recorded);
    for (const version of DEMO_SUBSCRIPTIONS_ARTIFACT.versions) {
      const still = stills[`${DEMO_SUBSCRIPTIONS_ARTIFACT.id}:${version.number}`];
      expect(still, `no still for v${version.number}; ${rerecord}`).toBeDefined();
      // A JPEG, as main's ARTIFACTS_STILL draws it.
      expect(still?.subarray(0, 3).toString('hex')).toBe('ffd8ff');
    }
    const seeded = (SCENES['artifacts-timeline']?.seeds?.__mockLocalArtifacts as Record<string, LocalArtifact[]> | undefined) ?? {};
    expect(Object.values(seeded).flat(), 'artifacts-timeline seeds another record than the whole recording').toEqual([DEMO_SUBSCRIPTIONS_ARTIFACT]);
  });
});
