/**
 * Shared steps for the light-dismiss (Close on Outside Click) specs:
 * `window-click-outside-close`, `window-light-dismiss-terminal-panel` and the
 * Workflows canvas gestures.
 */
import type { Page } from '@playwright/test';

export type LightDismissPolicy = 'off' | 'single' | 'focused' | 'all';

/** Set the `windowLightDismiss` policy through the config store. */
export async function setLightDismissPolicy(page: Page, policy: LightDismissPolicy): Promise<void> {
  await page.evaluate((policyValue) => {
    const stores = (window as unknown as {
      __zustandStores?: { config: { getState: () => { updateConfig: (patch: Record<string, unknown>) => void } } };
    }).__zustandStores;
    if (!stores) throw new Error('window.__zustandStores is not registered');
    stores.config.getState().updateConfig({ windowLightDismiss: policyValue });
  }, policy);
}
