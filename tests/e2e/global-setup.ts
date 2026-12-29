/**
 * Playwright globalSetup, once per run:
 *  - Sweeps stale app-under-test Electron instances leaked by a previous run, so they cannot
 *    interfere or keep pinning worktree node_modules. See electron-janitor.ts for the safety contract.
 *  - Loads the app once from a cold Vite dev server. See warm-ui-dev-server.ts.
 */

import type { FullConfig } from '@playwright/test';
import { sweepLeakedElectronInstances } from './electron-janitor';
import { warmUiDevServer } from '../ui/warm-ui-dev-server';

export default async function globalSetup(_config: FullConfig): Promise<void> {
  await sweepLeakedElectronInstances('setup');
  await warmUiDevServer(process.argv);
}