/**
 * Vitest setup: the launch report's network check reads `unknown` and looks
 * nothing up. A spawn stamps the network (`logLaunchStep('spawned')`,
 * `agent-launch-report.ts`), so without this every suite that starts a session
 * through the session manager would resolve `github.com` for real, and a test
 * would wait on the machine's resolver. The module's own test unmocks it, and a
 * suite that asserts the tag mocks it again with its own answers.
 */
import { vi } from 'vitest';

vi.mock('../../../src/main/pty/launch-network-state', () => ({
  networkStateNow: async () => 'unknown',
  networkStateIfKnown: () => null,
  resetNetworkState: () => undefined,
}));
