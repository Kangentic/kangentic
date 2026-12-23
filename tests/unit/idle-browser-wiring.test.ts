/**
 * Wiring pins for the idle browser work in `src/main/index.ts` (#1518), which cannot be imported.
 *
 * What a user loses if these go: the Browser button shows a clock while an agent works on an
 * offscreen page, or Settings > Performance > Idle browsers does nothing (the sweep never starts,
 * or closes pages with the switch off).
 *
 * A static scan, not a behavior test. What the sweep and the lane announcement do is pinned in
 * idle-browser-sweep.test.ts and browser-lane-manager.test.ts.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const REPO_ROOT = path.resolve(__dirname, '../..');
// Comment lines are dropped, so a mention of a call cannot stand in for the call.
const source = fs
  .readFileSync(path.join(REPO_ROOT, 'src/main/index.ts'), 'utf-8')
  .replace(/\r\n/g, '\n')
  .replace(/^\s*\/\/.*$/gm, '');

/** The text from `opening` to the first `closing` after it. Fails when either is missing. */
function block(opening: string, closing: string): string {
  const start = source.indexOf(opening);
  expect(start, `src/main/index.ts no longer has "${opening}"`).toBeGreaterThanOrEqual(0);
  const end = source.indexOf(closing, start);
  expect(end).toBeGreaterThan(start);
  return source.slice(start, end);
}

describe('idle browser wiring in src/main/index.ts', () => {
  it('announces a drive to the offscreen set before it returns for a page with no host window', () => {
    // An offscreen page has no pane to tell, so an announcement placed after that return
    // never goes out for the one kind of page it is for.
    const sender = block('setAgentInputSender((guest, active) => {', '\n});');
    const announced = sender.indexOf('announceLaneDrive(guest.id)');
    const returnsForNoHost = sender.indexOf('if (!hostWindow');

    expect(announced).toBeGreaterThanOrEqual(0);
    expect(returnsForNoHost).toBeGreaterThanOrEqual(0);
    expect(announced).toBeLessThan(returnsForNoHost);
  });

  it('starts the idle sweep with the Idle browsers setting as its switch', () => {
    const start = block('startIdleBrowserSweepOnce({', '});');

    expect(start).toMatch(/isEnabled:\s*\(\)\s*=>[\s\S]*\.load\(\)\.closeIdleBrowsers !== false/);
  });
});
