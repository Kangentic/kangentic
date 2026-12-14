/**
 * design-edit-bridge.js, the PreToolUse hook that keeps a Design agent's file
 * edits in its drawing folder (#1370 [63]). A note worded as a code change
 * ("make the button blue") is what talks one into editing the app.
 *
 * The specs come from the shipped Claude and Droid builders, so the reply is
 * the one each CLI reads and the paths are the form each place writes. It fails
 * closed, unlike the other bridges: a watched tool whose file it cannot read is
 * refused.
 */
import { describe, it, expect, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { claudeDesignEditSpec } from '../../src/main/agent/adapters/claude/hook-manager';
import { droidDesignEditSpec } from '../../src/main/agent/adapters/droid/hook-manager';
import { designEditReply } from '../../src/main/agent/design-edit-bridge';
import { buildDesignEditCommand, designEditMatcher, type DesignEditHookSpec } from '../../src/main/agent/shared/design-edit-hook';
import { encodeHookSpec } from '../../src/main/agent/shared/hook-utils';
import type { CliPlace } from '../../src/main/agent/shared/cli-target';

const BRIDGE = path.resolve(__dirname, '../../src/main/agent/design-edit-bridge.js');
const PROJECT = path.resolve('/projects/shop');
const DRAWING = path.join(PROJECT, '.kangentic', 'drawings', 'task-1');
const CLAUDE = claudeDesignEditSpec([DRAWING], null);

const call = (tool: string, input: unknown, cwd: string = PROJECT): string => JSON.stringify({ tool_name: tool, tool_input: input, cwd });

function reasonOf(spec: DesignEditHookSpec, payload: string): string | null {
  return designEditReplyFor(spec === undefined ? (undefined as unknown as string) : encodeHookSpec(spec), payload);
}

/** The refusal's reason for an encoded spec, or null when the call runs. */
function designEditReplyFor(encodedSpec: string, payload: string): string | null {
  const printed = designEditReply(encodedSpec, payload);
  if (printed === null) return null;
  const output = (JSON.parse(printed) as { hookSpecificOutput: Record<string, string> }).hookSpecificOutput;
  expect(output).toMatchObject({ hookEventName: 'PreToolUse', permissionDecision: 'deny' });
  return output.permissionDecisionReason;
}

const REFUSED = /^You only draw\. Write the drawing in .*drawings\/task-1, then save it with kangentic_artifact_save\.$/;

/** A spec as it is built on Windows, whichever machine the test runs on. */
const onWindows: DesignEditHookSpec = { ...CLAUDE, pathStyle: 'win32', folders: ['C:/Users/dev/shop/.kangentic/drawings/task-1', 'C:/Users/dev/AppData/Local/Temp'] };

describe('design-edit-bridge', () => {
  it.each([
    ['a drawing', 'Write', { file_path: path.join(DRAWING, 'index.html') }],
    ['a file in a folder of the drawing', 'Edit', { file_path: path.join(DRAWING, 'pages', 'a.html') }],
    ['a relative path that lands there', 'Write', { file_path: '.kangentic/drawings/task-1/index.html' }],
    ['a scratch file in the temp folder', 'Write', { file_path: path.join(os.tmpdir(), 'scratch', 'note.md') }],
    ['a tool it does not watch', 'Read', { file_path: path.join(PROJECT, 'src', 'app.ts') }],
  ])('lets %s through', (_case, tool, input) => {
    expect(reasonOf(CLAUDE, call(tool, input))).toBeNull();
  });

  it.each([
    ['the app\'s code', 'Edit', { file_path: path.join(PROJECT, 'src', 'app.ts') }],
    ['a relative path into the code', 'Write', { file_path: 'src/app.ts' }],
    ['a saved artifact', 'Write', { file_path: path.join(PROJECT, '.kangentic', 'artifacts', 'task-1', 'a', 'v1', 'index.html') }],
    ['another task\'s drawing', 'Write', { file_path: `${DRAWING}0${path.sep}index.html` }],
    ['a path that climbs out with ..', 'Write', { file_path: `${DRAWING}${path.sep}..${path.sep}..${path.sep}..${path.sep}src${path.sep}app.ts` }],
    ['the drawing folder itself', 'Write', { file_path: DRAWING }],
    ['a notebook', 'NotebookEdit', { notebook_path: path.join(PROJECT, 'a.ipynb') }],
    ['a notebook whose path came in another field', 'NotebookEdit', { file_path: path.join(DRAWING, 'a.ipynb') }],
    ['a call that names no file', 'Edit', { old_string: 'a' }],
    ['a call with no arguments', 'Write', null],
  ])('refuses %s, naming where to draw', (_case, tool, input) => {
    expect(reasonOf(CLAUDE, call(tool, input))).toMatch(REFUSED);
  });

  it('refuses a payload it cannot read, and a relative path with no folder to be in', () => {
    expect(reasonOf(CLAUDE, 'not json')).toMatch(REFUSED);
    expect(reasonOf(CLAUDE, '{}')).toMatch(REFUSED);
    expect(reasonOf(CLAUDE, JSON.stringify({ tool_name: 'Write', tool_input: { file_path: 'index.html' } }))).toMatch(REFUSED);
  });

  it('refuses every call when it cannot read its spec, which holds the folders', () => {
    const unchecked = /^Kangentic could not check this edit, so it was refused\./;
    const inDrawing = call('Write', { file_path: path.join(DRAWING, 'index.html') });
    expect(reasonOf(undefined as unknown as DesignEditHookSpec, inDrawing)).toMatch(unchecked);
    expect(designEditReplyFor('%%%', inDrawing)).toMatch(unchecked);
    expect(designEditReplyFor(encodeHookSpec({ ...CLAUDE, reply: undefined as unknown as DesignEditHookSpec['reply'] }), inDrawing)).toMatch(unchecked);
  });

  it('compares Windows paths in any case and either slash', () => {
    for (const file of ['c:\\users\\DEV\\shop\\.kangentic\\Drawings\\task-1\\index.html', 'C:/Users/dev/shop/.kangentic/drawings/task-1/a.png']) {
      expect(reasonOf(onWindows, call('Write', { file_path: file })), file).toBeNull();
    }
    for (const file of ['C:\\Users\\dev\\shop\\src\\app.ts', 'D:\\Users\\dev\\shop\\.kangentic\\drawings\\task-1\\a.html', '/c/Users/dev/shop/src/app.ts']) {
      expect(reasonOf(onWindows, call('Write', { file_path: file })), file).toMatch(REFUSED);
    }
  });

  it('names a host\'s own folders, and only its /tmp, for a CLI that runs there', () => {
    const place: CliPlace = { kind: 'ssh', hostId: 'host-1', home: '/home/dev', shellName: 'bash', localHome: '', roots: [{ local: PROJECT, host: '/home/dev/shop' }] };
    const spec = claudeDesignEditSpec([DRAWING], place);
    expect(spec).toMatchObject({ folders: ['/home/dev/shop/.kangentic/drawings/task-1', '/tmp'], pathStyle: 'posix' });
    for (const file of ['/home/dev/shop/.kangentic/drawings/task-1/a.html', '/tmp/a.html']) {
      expect(reasonOf(spec, call('Write', { file_path: file }, '/home/dev/shop')), file).toBeNull();
    }
    expect(reasonOf(spec, call('Write', { file_path: '/home/dev/shop/src/app.ts' }, '/home/dev/shop')))
      .toBe('You only draw. Write the drawing in /home/dev/shop/.kangentic/drawings/task-1, then save it with kangentic_artifact_save.');
  });

  it('leaves the temp folder closed to a project kept inside it', () => {
    const project = path.join(os.tmpdir(), 'shop');
    const spec = claudeDesignEditSpec([path.join(project, '.kangentic', 'drawings', 'task-1')], null);
    expect(reasonOf(spec, call('Write', { file_path: path.join(project, 'src', 'app.ts') }, project))).toMatch(REFUSED);
  });

  it('counts a project folder named like ..cache as inside the temp folder, and a sibling of it or its parent as outside', () => {
    const tempFile = path.join(os.tmpdir(), 'scratch.html');
    const inside = path.join(os.tmpdir(), '..cache');
    const closed = claudeDesignEditSpec([path.join(inside, '.kangentic', 'drawings', 'task-1')], null);
    expect(reasonOf(closed, call('Write', { file_path: path.join(inside, 'src', 'app.ts') }, inside))).toMatch(REFUSED);
    expect(reasonOf(closed, call('Write', { file_path: tempFile }, inside))).toMatch(REFUSED);

    for (const outside of [path.dirname(os.tmpdir()), path.join(os.tmpdir(), '..', 'other-shop')]) {
      const open = claudeDesignEditSpec([path.join(outside, '.kangentic', 'drawings', 'task-1')], null);
      expect(reasonOf(open, call('Write', { file_path: tempFile }, outside)), outside).toBeNull();
    }
  });

  it.runIf(process.platform === 'win32')('counts a project folder on another drive as outside the temp folder', () => {
    const tempDrive = path.parse(os.tmpdir()).root.toUpperCase();
    const otherRoot = tempDrive.startsWith('C') ? 'D:\\' : 'C:\\';
    const folder = path.win32.join(otherRoot, 'shop', '.kangentic', 'drawings', 'task-1');
    const spec = claudeDesignEditSpec([folder], null);
    expect(reasonOf(spec, call('Write', { file_path: path.join(os.tmpdir(), 'scratch.html') }, otherRoot))).toBeNull();
  });

  it('closes every name of the temp folder to a project kept inside it, as macOS names its by /private', () => {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'design-edit-alias-')));
    const realTemp = path.join(root, 'real');
    const aliasTemp = path.join(root, 'alias');
    fs.mkdirSync(realTemp);
    fs.symlinkSync(realTemp, aliasTemp, 'junction');
    const tmpdir = vi.spyOn(os, 'tmpdir').mockReturnValue(aliasTemp);
    try {
      const project = path.join(realTemp, 'shop');
      const spec = claudeDesignEditSpec([path.join(project, '.kangentic', 'drawings', 'task-1')], null);
      expect(spec.folders.map((folder) => path.resolve(folder))).not.toContain(path.resolve(aliasTemp));
      expect(reasonOf(spec, call('Write', { file_path: path.join(aliasTemp, 'shop', 'src', 'app.ts') }, project))).toMatch(REFUSED);
      expect(reasonOf(spec, call('Write', { file_path: path.join(project, 'src', 'app.ts') }, project))).toMatch(REFUSED);
    } finally {
      tmpdir.mockRestore();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('watches exactly the file tools each agent declares', () => {
    expect(designEditMatcher(CLAUDE)).toBe('Edit|Write|MultiEdit|NotebookEdit');
    const droid = droidDesignEditSpec([DRAWING], null);
    expect(designEditMatcher(droid)).toBe('Create|Edit|ApplyPatch');
    expect(reasonOf(droid, call('ApplyPatch', { patch: '*** Begin Patch' }))).toMatch(REFUSED);
  });

  it('answers as the hook a CLI runs, a drawing larger than the other bridges read included', () => {
    const [bridge, spec] = [BRIDGE, encodeHookSpec(CLAUDE)];
    const run = (payload: string): string => execFileSync(process.execPath, [bridge, spec], { input: payload, encoding: 'utf8', maxBuffer: 1024 * 1024 });
    expect(run(call('Write', { file_path: path.join(DRAWING, 'a.html'), content: 'x'.repeat(2 * 1024 * 1024) }))).toBe('');
    expect(JSON.parse(run(call('Write', { file_path: path.join(PROJECT, 'a.ts') })))).toHaveProperty('hookSpecificOutput.permissionDecision', 'deny');
    expect(buildDesignEditCommand('sh-or-powershell', '/opt/app/design-edit-bridge.js', CLAUDE)).toMatch(/^node "\/opt\/app\/design-edit-bridge\.js" [A-Za-z0-9+/=]+$/);
  });
});
