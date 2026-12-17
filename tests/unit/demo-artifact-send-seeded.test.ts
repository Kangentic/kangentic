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
import { DEMO_FIXTURES_DIR, loadDemoRecordings, loadDemoSendFrames } from '../captures/helpers/demo-scrollback';
import { loadDemoArtifactPictures, loadDemoArtifacts, loadDemoArtifactStills } from '../captures/helpers/demo-artifacts';
import { SCENES } from '../captures/scenes';
import { sendTurnMs } from '../../scripts/lib/demo-artifact-send.mjs';
import { sendsRecordedNotes } from '../../demo/artifact-send';
import type { ArtifactSendInput, LocalArtifact } from '../../src/shared/types';

// The capture's own --stop-when reading, so the check below runs the rig's code over the recording.
const { stopWhenTail } = require('../../scripts/capture-agent-scrollback.js') as { stopWhenTail: (raw: string, fromIndex?: number | null) => string };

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
  stream: Array<{ t: number; data: string }>;
  /** The Send the view made, which the capture pasted (scripts/capture-demo-sessions.mjs). */
  sendInput?: ArtifactSendInput;
}

/** The reply's output as --stop-when read it at the cut: the stream after the paste's Enter. */
function replyTail(recording: SendRecording, enterAtMs: number): string {
  const beforeEnter = recording.stream.filter((window) => window.t < enterAtMs).map((window) => window.data).join('');
  const whole = recording.stream.map((window) => window.data).join('');
  return stopWhenTail(whole, beforeEnter.length);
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

// The committed record already holds every send's version, so a send re-records only after the
// first turn, which writes the record back to v1 in a new conversation whose id the sends resume.
const rerecord = 'against a /preview of this checkout, run "node scripts/capture-demo-sessions.mjs --only subscriptions-layout-mcp", put its conversation id in the manifest\'s artifactSends captureSessionId, then run "--only artifact-send"';
const redrawStills = 'run "node scripts/capture-demo-sessions.mjs --only artifact-send --artifact-stills" against a /preview of this checkout';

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
      // The cut matched in the reply itself, read as the capture read it, never in the pasted note.
      expect(new RegExp(send.stopWhen, 'i').test(replyTail(recording, paste.enterAtMs)), `${send.file}'s stopWhen matches nothing the reply printed`).toBe(true);
      expect(new RegExp(send.stopWhen, 'i').test(paste.text), `${send.file}'s stopWhen matches the pasted note, so the reprint could cut it`).toBe(false);
      for (const answer of recording.answers ?? []) {
        expect(answer.atMs, `${send.file} answered a question before its note went in`).toBeGreaterThan(paste.enterAtMs);
      }
      expect(Array.isArray(recording.messageTrail), `${send.file} carries no messageTrail`).toBe(true);
    }
  });

  it('gives each saved version the note that asked for it as its Prompt', () => {
    const artifact = recorded[DEMO_SUBSCRIPTIONS_ARTIFACT.id]?.artifact;
    expect(artifact, `no recording of ${DEMO_SUBSCRIPTIONS_ARTIFACT.id}; ${rerecord}`).toBeDefined();
    if (!artifact) return;
    expect(artifact.versions.map((version) => version.number)).toEqual([1, ...sends.map((send) => send.version + 1)]);
    expect(artifact.versions[0].prompt, 'v1 came from the first turn, which no note asked for').toBeUndefined();
    for (const send of sends) {
      const saved = artifact.versions.find((version) => version.number === send.version + 1);
      expect(saved?.prompt, `v${send.version + 1}'s Prompt is not the note ${send.file} sent`).toEqual([noteOf(send)?.trim()]);
    }
    expect(artifact.pendingPrompt ?? [], 'a note is pending that no version took').toEqual([]);
  });

  it('spaces each saved version one recorded reply after the version its note was on', () => {
    // spaceVersionsByTurn moves every earlier time by the same span, so each gap is its own turn.
    const artifact = recorded[DEMO_SUBSCRIPTIONS_ARTIFACT.id]?.artifact;
    expect(artifact, `no recording of ${DEMO_SUBSCRIPTIONS_ARTIFACT.id}; ${rerecord}`).toBeDefined();
    for (const send of sends) {
      const before = artifact?.versions.find((version) => version.number === send.version);
      const saved = artifact?.versions.find((version) => version.number === send.version + 1);
      expect(before && saved, `${send.file} names v${send.version}, which the record does not hold with the version after it`).toBeTruthy();
      if (!before || !saved) continue;
      expect(Date.parse(saved.savedAt) - Date.parse(before.savedAt), `v${send.version + 1} is not one recorded reply (${send.file}) after v${send.version}`).toBe(sendTurnMs(readSend(send)));
    }
  });

  it('has a still of every version, which the Timeline scene shows', () => {
    const stills = loadDemoArtifactStills(recorded);
    for (const version of DEMO_SUBSCRIPTIONS_ARTIFACT.versions) {
      const still = stills[`${DEMO_SUBSCRIPTIONS_ARTIFACT.id}:${version.number}`];
      expect(still, `no still for v${version.number}; ${redrawStills}`).toBeDefined();
      // A JPEG, as main's ARTIFACTS_STILL draws it.
      expect(still?.subarray(0, 3).toString('hex')).toBe('ffd8ff');
    }
    const seeded = (SCENES['artifacts-timeline']?.seeds?.__mockLocalArtifacts as Record<string, LocalArtifact[]> | undefined) ?? {};
    expect(Object.values(seeded).flat(), 'artifacts-timeline seeds another record than the whole recording').toEqual([DEMO_SUBSCRIPTIONS_ARTIFACT]);
  });

  it('has main\'s picture of every board of every version, which Copy image puts on the clipboard', () => {
    // The loader refuses a missing or extra picture itself; this holds it to the recording's count.
    const pictures = loadDemoArtifactPictures(recorded);
    const artifact = recorded[DEMO_SUBSCRIPTIONS_ARTIFACT.id];
    expect(artifact, `no recording of ${DEMO_SUBSCRIPTIONS_ARTIFACT.id}; ${rerecord}`).toBeDefined();
    for (const version of DEMO_SUBSCRIPTIONS_ARTIFACT.versions) {
      const canvas = JSON.parse(fs.readFileSync(path.join(DEMO_FIXTURES_DIR, 'artifacts', DEMO_SUBSCRIPTIONS_ARTIFACT.id, `v${version.number}`, 'canvas.json'), 'utf-8')) as { boards: unknown[] };
      canvas.boards.forEach((_board, board) => {
        const picture = pictures[`${DEMO_SUBSCRIPTIONS_ARTIFACT.id}:${version.number}:${board}`];
        expect(picture, `no picture of board ${board} in v${version.number}; ${redrawStills}`).toBeDefined();
        // A PNG, as main's ARTIFACTS_COPY_PICTURE writes to the clipboard.
        expect(picture?.subarray(1, 4).toString('latin1')).toBe('PNG');
      });
    }
  });

  it('plays the scene\'s Send only for the notes the view sent when it was recorded', () => {
    const played = sends.filter((send) => send.scene);
    // Vacuity guard: artifacts-canvas plays send 1.
    expect(played.map((send) => send.scene)).toEqual(['artifacts-canvas']);
    const index = loadDemoRecordings();
    const frames = loadDemoSendFrames();
    for (const send of played) {
      const recording = readSend(send);
      const entry = Object.values(index.artifactSends).find((candidate) => candidate.file === send.file);
      expect(entry, `the web build does not index ${send.file}, so its Send would play nothing`).toBeDefined();
      if (!entry) continue;
      // The session rests on the frame before the paste, as a browser send's does.
      expect(frames[Object.keys(index.artifactSends).find((sessionId) => index.artifactSends[sessionId] === entry) ?? '']).toBe((recording as { paste?: { frame?: string } }).paste?.frame);
      // The real match, over the Send the view made: a pick, a box or a paste the view can no longer
      // make would leave every visitor's Send refused while each check above stayed green.
      expect(recording.sendInput, `${send.file} keeps no Send input beside its paste; ${rerecord}`).toBeDefined();
      if (!recording.sendInput) continue;
      expect(sendsRecordedNotes(recording.sendInput, entry), `the Send ${send.file} recorded does not format to the note block it pasted`).toBe(true);
      // And not for another note: the scene's text changed by one word is refused.
      const otherNote = { ...recording.sendInput, notes: recording.sendInput.notes.map((note) => ({ ...note, text: `${note.text} now` })) };
      expect(sendsRecordedNotes(otherNote, entry)).toBe(false);
    }
  });
});

// Each refusal of sendsRecordedNotes, from the real recorded Send with one thing changed. A guard
// that stopped refusing would play the recorded reply for a Send the agent never answered.
describe('sendsRecordedNotes refusals', () => {
  const played = sends.find((send) => send.scene);
  const recordedInput = played ? readSend(played).sendInput : undefined;
  const entry = played ? Object.values(loadDemoRecordings().artifactSends).find((candidate) => candidate.file === played.file) : undefined;

  it('accepts the unchanged recorded Send (vacuity guard for the cases below)', () => {
    expect(recordedInput).toBeDefined();
    expect(entry).toBeDefined();
    if (!recordedInput || !entry) return;
    expect(sendsRecordedNotes(recordedInput, entry)).toBe(true);
  });

  it('refuses each Send that differs from the recorded one in a single field', () => {
    if (!recordedInput || !entry) throw new Error('the recorded Send or its index entry is missing');
    const refused: Record<string, unknown> = {
      'null input': null,
      'a string': 'notes',
      'another kind': { ...recordedInput, kind: 'comment' },
      'another artifact': { ...recordedInput, artifactId: 'zzzzzzzzzzzz' },
      'another version': { ...recordedInput, version: entry.version + 1 },
      'an image from the message box': { ...recordedInput, images: [{ name: 'a.png', dataUrl: 'data:image/png;base64,AAAA' }] },
      'no notes': { ...recordedInput, notes: [] },
    };
    for (const [label, input] of Object.entries(refused)) {
      expect(sendsRecordedNotes(input, entry), `${label} was accepted`).toBe(false);
    }
  });

  it('still accepts an empty images array', () => {
    if (!recordedInput || !entry) throw new Error('the recorded Send or its index entry is missing');
    expect(sendsRecordedNotes({ ...recordedInput, images: [] }, entry)).toBe(true);
  });
});
