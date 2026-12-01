/**
 * `src/main/index.ts` cannot be imported by the unit tier, so this reads it as
 * text (the test-value rule allows a source read for exactly that file). It pins
 * two wirings of the updater (task #1264): a wake from sleep or a screen unlock
 * looks for an update, and the agent count the restart waits on follows a start
 * that ends as well as a session event.
 */
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';

const source = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'main', 'index.ts'), 'utf-8');

/** The text from `start` to the first `end` after it. */
function sliceBetween(start: string, end: string): string {
  const startIndex = source.indexOf(start);
  expect(startIndex, `${start} is in index.ts`).toBeGreaterThanOrEqual(0);
  const endIndex = source.indexOf(end, startIndex);
  expect(endIndex, `${end} follows ${start}`).toBeGreaterThan(startIndex);
  return source.slice(startIndex, endIndex);
}

describe('updater wiring in main/index.ts', () => {
  it("checks for an update on the powerMonitor 'resume' and 'unlock-screen' events", () => {
    const resumeHandler = sliceBetween("powerMonitor.on('resume'", "powerMonitor.on('unlock-screen'");
    expect(resumeHandler).toContain("requestUpdateCheck('wake')");
    const unlockHandler = sliceBetween("powerMonitor.on('unlock-screen'", "powerMonitor.on('speed-limit-change'");
    expect(unlockHandler).toContain("requestUpdateCheck('wake')");
  });

  it('follows both session events and spawn progress for the updater agent count', () => {
    const activitySource = sliceBetween('const updaterAgentActivity', '\n};');
    expect(activitySource).toContain('subscribeToAgentActivity(');
    expect(activitySource).toContain('onSpawnProgressChange(');
  });
});
