/**
 * Loads the app once from the Vite dev server before the UI tier starts.
 *
 * Vite compiles a module the first time a page asks for it, so the first page of a run waits for the
 * whole app to compile. Without this, that wait came out of the first tests' own 15 s timeout, and
 * they ran out of it when the machine was busy (the first tests of a shard, in two local release
 * runs in a row). Playwright starts the dev server before globalSetup runs.
 */
import { chromium, type Browser } from '@playwright/test';
import path from 'node:path';

const WARM_TIMEOUT_MS = 90_000;

/** False for a run that names projects without `ui`, and for one on the prebuilt bundle, as on CI. */
export function runsUiOnDevServer(args: readonly string[], env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.KANGENTIC_UI_BUNDLE === '1') return false;
  const projects = args.flatMap((argument, index) => {
    if (argument.startsWith('--project=')) return [argument.slice('--project='.length)];
    return args[index - 1] === '--project' ? [argument] : [];
  });
  return projects.length === 0 || projects.includes('ui');
}

/** Never fails the run: a server that cannot serve the app fails the tests, which say more. */
export async function warmUiDevServer(args: readonly string[]): Promise<void> {
  const port = process.env.PLAYWRIGHT_VITE_PORT;
  if (!port || !runsUiOnDevServer(args)) return;
  const startedAt = Date.now();
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    await page.addInitScript({ path: path.join(__dirname, 'mock-electron-api.js') });
    await page.goto(`http://localhost:${port}`, { timeout: WARM_TIMEOUT_MS });
    await page.waitForSelector('text=Kangentic', { timeout: WARM_TIMEOUT_MS });
    console.log(`[warm-ui-dev-server] the app loaded once in ${Date.now() - startedAt} ms`);
  } catch (error) {
    console.warn(`[warm-ui-dev-server] the app did not load: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    await browser?.close();
  }
}