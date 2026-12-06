/**
 * The web demo's workflow-create scene types a request to a workflow agent that asked what to
 * build, and plays what the matrix recorded: the agent's question, the request echoed key by key,
 * and the planning turn that saved the plan the scene lands on the canvas. So the recording has to
 * carry the request whole (when it was typed, at what key gap, when Enter went), rest on the
 * question before the first key, run to the agent's own end at the pane's grid, and reach the
 * seed, which plays it only for that text and forgets it at the cut. A recording that drifted from
 * the scene's request would echo words the visitor never saw typed.
 *
 * Re-record with `node scripts/capture-demo-sessions.mjs --only workflow-wf-cw-dark-mode`.
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildDemoPreConfig, DEMO_ALL_SESSIONS, DEMO_BACKLOG, DEMO_PROJECTS } from '../captures/helpers/demo-dataset';
import { loadDemoRecordings, validatedFollowUp, type DemoFollowUp } from '../captures/helpers/demo-scrollback';
import { SCENES, WORKFLOW_AGENT_TERMINAL, WORKFLOW_DARK_MODE, WORKFLOW_DARK_MODE_REQUEST, newWorkflowIdOf } from '../captures/scenes';

const FIXTURES = path.resolve(__dirname, '..', 'captures', 'fixtures', 'demo');
const VITE_CONFIG = path.resolve(__dirname, '..', '..', 'demo', 'vite.config.mts');

interface CaptureRig {
  claudeVersionOf(output: string): string | null;
  outputJustBefore(stream: Array<{ t: number; data: string }>, atMs: number): boolean;
  FOLLOW_UP_QUIET_MS: number;
}
const rig = createRequire(import.meta.url)('../../scripts/capture-agent-scrollback.js') as CaptureRig;

interface Manifest {
  geometry: { workflowAgentPane: { cols: number; rows: number } };
  workflowAgents: Array<{ file: string; workflowId: string; project: string; backlog?: string; followUp?: string }>;
}
const manifest = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'manifest.json'), 'utf-8')) as Manifest;
const recording = loadDemoRecordings().workflowAgents[WORKFLOW_DARK_MODE];

describe('the web demo plays a request typed to a recorded workflow agent', () => {
  it('records the request the scene types, at the matrix\'s key gap', () => {
    // The loader refuses a follow-up sent before its keys could be typed (validatedFollowUp,
    // pinned below), so a recording that loads has a consistent one.
    const followUp = recording?.followUp;
    expect(followUp, `${WORKFLOW_DARK_MODE} has no recorded request`).toBeDefined();
    if (!followUp) return;
    expect(followUp.text).toBe(WORKFLOW_DARK_MODE_REQUEST);
    expect(manifest.workflowAgents.find((entry) => entry.workflowId === WORKFLOW_DARK_MODE)?.followUp).toBe(WORKFLOW_DARK_MODE_REQUEST);
  });

  it('rests on the agent\'s question before the first key, and runs to the agent\'s own end at the pane\'s grid', () => {
    const followUp = recording?.followUp;
    if (!recording || !followUp) throw new Error(`${WORKFLOW_DARK_MODE} has no recorded request`);
    // The seed shows the agent waiting from its last byte before the request: output that ran on
    // into the typing would land after the first key while the pane said it was waiting. The
    // capture refuses that with the same check.
    const asked = recording.stream.filter((chunk) => chunk.t <= followUp.atMs);
    expect(asked.length, 'the agent printed nothing before the request was typed').toBeGreaterThan(0);
    expect(rig.outputJustBefore(recording.stream, followUp.atMs)).toBe(false);
    expect(['idle', 'exited']).toContain(recording.stopReason);
    const pane = manifest.geometry.workflowAgentPane;
    expect({ cols: recording.cols, rows: recording.rows }).toEqual({ cols: pane.cols, rows: pane.rows });
  });

  it('is typed by the workflow-create scene into the agent of the workflow its New workflow makes', () => {
    const scene = SCENES['workflow-create'];
    expect(newWorkflowIdOf(scene)).toBe(WORKFLOW_DARK_MODE);
    const sends = (scene.choreography ?? []).flatMap((step) => ('send' in step ? [step.send] : []));
    expect(sends).toEqual([{ into: WORKFLOW_AGENT_TERMINAL, text: WORKFLOW_DARK_MODE_REQUEST }]);
  });

  it('reaches the seed, which takes the typed keys, and forgets the replay at the cut', () => {
    // Executed, so the generated seed is proven to carry it, not just the source.
    const scrollback = Object.fromEntries(DEMO_ALL_SESSIONS.map((session) => [session.id, 'frame']));
    const seed = buildDemoPreConfig({ scrollback });
    expect(seed).toContain('window.electronAPI.sessions.write = function');
    expect(seed).toMatch(/getAttribute\('data-demo-cut'\) !== 'reset'\) return;\s*rewindSends\(\);\s*rewindWorkflowRequests\(\);/);
    // The web build indexes the request, without the frame the seed never reads.
    expect(fs.readFileSync(VITE_CONFIG, 'utf-8')).toContain('followUp: { atMs, enterAtMs, keyMs, text }');
  });
});

describe('the loader refuses a follow-up it cannot play honestly', () => {
  const whole: DemoFollowUp = { atMs: 1000, enterAtMs: 1500, keyMs: 30, text: 'abc', frame: 'question' };

  it('keeps one whose Enter came after its last key', () => {
    expect(validatedFollowUp('workflow-x.json', { followUp: whole })).toBe(whole);
    // The last key goes in at atMs + keyMs * (length - 1); Enter at that moment is still after it.
    expect(validatedFollowUp('workflow-x.json', { followUp: { ...whole, enterAtMs: 1060 } }).enterAtMs).toBe(1060);
  });

  it('refuses no text, no frame, no key gap, or an Enter before the last key', () => {
    expect(() => validatedFollowUp('workflow-x.json', { followUp: { ...whole, text: '' } })).toThrow(/no text or no frame/);
    expect(() => validatedFollowUp('workflow-x.json', { followUp: { ...whole, frame: '' } })).toThrow(/no text or no frame/);
    expect(() => validatedFollowUp('workflow-x.json', { followUp: { ...whole, keyMs: 0 } })).toThrow(/before its keys/);
    expect(() => validatedFollowUp('workflow-x.json', { followUp: { ...whole, enterAtMs: 1059 } })).toThrow(/before its keys/);
    expect(() => validatedFollowUp('workflow-x.json', { followUp: { ...whole, enterAtMs: 1059 } })).toThrow('--only workflow-x"');
  });
});

describe('the capture rig records the follow-up the scene types', () => {
  it('refuses output that lands in the quiet span before the first key, and nothing earlier or later', () => {
    const atMs = 5000;
    expect(rig.outputJustBefore([{ t: atMs - rig.FOLLOW_UP_QUIET_MS, data: 'x' }, { t: atMs + 1, data: 'y' }], atMs)).toBe(false);
    expect(rig.outputJustBefore([{ t: atMs - rig.FOLLOW_UP_QUIET_MS + 1, data: 'x' }], atMs)).toBe(true);
    expect(rig.outputJustBefore([{ t: atMs, data: 'x' }], atMs)).toBe(true);
  });

  it('reads the version `claude --version` prints, as lastReleaseNotesSeen spells it', () => {
    // The installed CLI's own line, captured with `claude --version` on Claude Code 2.1.337.
    expect(rig.claudeVersionOf('2.1.337 (Claude Code)\n')).toBe('2.1.337');
    expect(rig.claudeVersionOf('\r\n2.1.337 (Claude Code)\r\n')).toBe('2.1.337');
    expect(rig.claudeVersionOf('command not found')).toBeNull();
  });

  it('gives every workflow agent the manifest records a brief: a backlog item the dataset holds, or a request typed after it asks', () => {
    // A workflow made with New workflow has no card, so its agent's first turn asks what to build
    // (demo-mcp-capture.mjs refuses such an entry with no followUp, and finds its project by name).
    for (const entry of manifest.workflowAgents) {
      const projectNames = DEMO_PROJECTS.map((project) => project.name);
      expect(projectNames, `${entry.file} names a project the dataset does not have`).toContain(entry.project);
      if (entry.backlog) {
        expect(DEMO_BACKLOG.some((item) => item.id === entry.backlog), `${entry.file} names a backlog item the dataset does not have`).toBe(true);
      } else {
        expect(entry.followUp, `${entry.file} has no backlog item and no request to answer the agent's question`).toBeTruthy();
      }
    }
  });
});
