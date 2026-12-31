/**
 * How src/main/index.ts runs the Windows launch install (task #1565).
 *
 * index.ts makes top-level electron calls and cannot be imported by a unit test, so this reads its
 * source as text, in the style of boot-settle-index-wiring.test.ts. What the install itself does is
 * driven for real in updater-launch-install.test.ts. What only the entry point decides is which
 * launches ask, that an `exit` answer ends the process, and that it all happens before a database
 * or a window is open, where ending the process loses nothing.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const INDEX_SOURCE = fs.readFileSync(path.resolve(__dirname, '../../src/main/index.ts'), 'utf-8');

/** Source with `//` comment lines blanked, so a call named in a comment is never counted. */
const CODE = INDEX_SOURCE
  .split(/\r?\n/)
  .map((line) => (line.trimStart().startsWith('//') ? '' : line))
  .join('\n');

function indexIn(source: string, text: string): number {
  const found = source.indexOf(text);
  expect(found, `${text} is not in src/main/index.ts`).toBeGreaterThanOrEqual(0);
  return found;
}

/** The startup body. A window is also made above it, by the re-create handler. */
const STARTUP = CODE.slice(indexIn(CODE, 'app.whenReady().then(async () => {'));

/** The `if` that guards the launch install: its condition and its whole block. */
function launchInstallGate(): { start: number; condition: string; block: string } {
  const call = indexIn(STARTUP, 'installUpdateAtLaunch(');
  const start = STARTUP.lastIndexOf('\n  if (', call);
  const end = STARTUP.indexOf('\n  }\n', call);
  expect(start, 'the launch install is not inside an if').toBeGreaterThanOrEqual(0);
  expect(end, 'the launch install gate never closes').toBeGreaterThan(call);
  const gate = STARTUP.slice(start, end);
  const blockStart = gate.indexOf('{\n');
  return { start, condition: gate.slice(0, blockStart), block: gate.slice(blockStart) };
}

describe('src/main/index.ts and the launch install', () => {
  it.each([
    "process.platform === 'win32'",
    'app.isPackaged',
    '!isEphemeral',
    '!isE2ETest',
    'getCwdArg() === null',
  ])('asks only on a launch where %s', (term) => {
    const { condition } = launchInstallGate();
    expect(condition).toContain(term);
    // Every term has to hold, so none may be offered as an alternative.
    expect(condition).not.toContain('||');
  });

  it('passes the saved Automatic updates setting and ends the process on an exit answer', () => {
    const { block } = launchInstallGate();
    expect(block).toMatch(
      /if \(await installUpdateAtLaunch\(windowConfigManager\.load\(\)\.autoUpdate\) === 'exit'\) \{\s*app\.exit\(0\);\s*return;\s*\}/,
    );
  });

  it('runs before the global database and the window are opened', () => {
    const { start } = launchInstallGate();
    expect(start).toBeLessThan(indexIn(STARTUP, 'await ensureGlobalDbReadable()'));
    expect(start).toBeLessThan(indexIn(STARTUP, 'createWindow();'));
  });

  it('reports the update with what started the install of the running version', () => {
    const reported = STARTUP.slice(indexIn(STARTUP, 'trackUpdateOutcome('));
    expect(reported.slice(0, reported.indexOf(';'))).toContain('updateTrigger: updateTriggerFor(app.getVersion())');
  });
});
