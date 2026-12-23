import { antigravityHelpFeatures, runCliStreams } from './capability-discovery';
import type { SessionIdLoginEvidence, StoredCliTarget } from '../../../../shared/types';

const LOGIN_STATUS_TIMEOUT_MS = 10_000;

/** agy 1.6.3's whole signed-out answer. It names the program as it was started. */
const SIGNED_OUT = /^Error: not signed in; run '[^']+ login' to sign in\r?$/m;

/**
 * Whether agy is signed in, from `agy login --status` (`sessionId.loginEvidence`,
 * Sentry DESKTOP-56). Run only on an agy whose `--help` lists `login`, since an
 * older one reads the word as something else.
 *
 * Measured on 1.6.3 (2026-12-23): exit 0 signed in, and on a Gemini API key whose
 * provider is set in agy's settings. Signed out it exits 1 with one sentence, in
 * each case where the TUI also stopped at its sign-in screen. So `signed_out` needs
 * that sentence, and any other answer is `unknown`.
 *
 * Exit 0 prints the account's email, so nothing agy printed is logged, kept or
 * sent. An agy in a distro or on a host is not asked.
 */
export async function antigravityLoginEvidence(options: { cliPath: string | null; cliTarget?: StoredCliTarget | null }): Promise<SessionIdLoginEvidence> {
  const { cliPath, cliTarget } = options;
  if (!cliPath || cliTarget || !antigravityHelpFeatures(cliPath)?.loginCommand) return 'unknown';
  try {
    await runCliStreams(cliPath, ['login', '--status'], LOGIN_STATUS_TIMEOUT_MS, null);
    return 'signed_in';
  } catch (error) {
    // report-ok: exit 1 is an answer, and a run that gave none is the fixed value `unknown`, which the report sends.
    const failure = error as { code?: unknown; stderr?: unknown };
    return failure.code === 1 && typeof failure.stderr === 'string' && SIGNED_OUT.test(failure.stderr) ? 'signed_out' : 'unknown';
  }
}
