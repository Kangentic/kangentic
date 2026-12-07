/**
 * A preview an agent launches must open minimized and never take the user's
 * foreground (#1302). The argument that asks for it crosses from
 * `scripts/dev.js`, which is CommonJS and cannot import TypeScript, into main,
 * which reads `BACKGROUND_LAUNCH_ARG`. If the two literals drift, every preview
 * silently goes back to opening maximized and activated. dev.js cannot be
 * imported (it starts a server at module scope), so this reads its text.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { BACKGROUND_LAUNCH_ARG, DEV_RESTART_BACKGROUND_LINE } from '../../src/shared/background-launch';
import { buildBackgroundLaunch } from '../../scripts/worktree-preview.js';

const repoRoot = path.resolve(__dirname, '..', '..');

describe('background launch argument parity', () => {
  it('dev.js forwards the same argument main reads', () => {
    const devScript = fs.readFileSync(path.join(repoRoot, 'scripts', 'dev.js'), 'utf8');
    const declared = devScript.match(/const BACKGROUND_LAUNCH_ARG = '([^']+)';/);
    expect(declared?.[1]).toBe(BACKGROUND_LAUNCH_ARG);
  });

  it('dev.js reads the same restart line main writes for a minimized window', () => {
    // A drift brings every agent-triggered restart of a minimized preview back
    // maximized and activated.
    const devScript = fs.readFileSync(path.join(repoRoot, 'scripts', 'dev.js'), 'utf8');
    const declared = devScript.match(/const DEV_RESTART_BACKGROUND_LINE = '([^']+)';/);
    expect(declared?.[1]).toBe(DEV_RESTART_BACKGROUND_LINE);
  });

  it('dev.js reads the flag the preview launcher passes and hands it to the first Electron launch', () => {
    // The restart path is pinned in dev-restart-channel.test.ts. This is the
    // first launch: dropped, every preview opens maximized and activated.
    const devScript = fs.readFileSync(path.join(repoRoot, 'scripts', 'dev.js'), 'utf8');
    const launcherArgs = buildBackgroundLaunch(repoRoot, 5180, { baseEnv: {} }).args;
    const declared = devScript.match(/const background = process\.argv\.includes\('([^']+)'\);/);
    expect(launcherArgs).toContain(declared?.[1]);
    expect(devScript).toContain('spawnElectron(electronArgs, spawnEnv, { inBackground: background });');
  });

  it('main acts on it only behind the dev-build guard', () => {
    const mainSource = fs.readFileSync(path.join(repoRoot, 'src', 'main', 'index.ts'), 'utf8');
    expect(mainSource).toMatch(/__KANGENTIC_DEV__ && process\.argv\.includes\(BACKGROUND_LAUNCH_ARG\)/);
  });
});
