import fs from 'node:fs';
import { placeFromStored } from '../../shared/cli-target';
import { parseKimiCodeConfig } from './config-toml';
import { kimiCodeHome, kimiConfigPath, kimiCredentialsDir } from './kimi-home';
import type { SessionIdLoginEvidence, StoredCliTarget } from '../../../../shared/types';

/**
 * Whether Kimi could take a prompt (`sessionId.loginEvidence`, Sentry DESKTOP-6Z).
 * With no current model it answers one with "LLM not set, send /login to login"
 * and makes no session, so no id ever comes.
 *
 * Kimi Code 2.12.0's source (`hydrateLazyConfigDefaults` in
 * `apps/kimi-code/src/tui/kimi-tui.ts`) takes the current model from `--model`,
 * else `KIMI_MODEL_NAME`, else `default_model`, and never from the `[models]`
 * list. So a list with no default is `signed_out` here, where `probeAuth`, which
 * drives the sign-in hint, counts any configured model.
 *
 * `signed_out` can drop a report, so a file that cannot be read is `unknown`, and
 * so is a missing home folder: every interactive launch makes it, so that Kimi
 * keeps its home somewhere else. Read where the CLI runs, a distro's home
 * included. A host's files are not here to read.
 *
 * Two working setups still read `signed_out`: a column's `--model` with no
 * default, and a `KIMI_MODEL_NAME` set in a distro or only in a shell profile. For
 * those, an id that never came still reports once a prompt was seen or the index
 * holds the session, and a late id only once a prompt was seen.
 */
export async function kimiLoginEvidence(options: { cliPath: string | null; cliTarget?: StoredCliTarget | null }): Promise<SessionIdLoginEvidence> {
  const { cliPath, cliTarget } = options;
  const place = placeFromStored(cliTarget);
  // A distro stored without its homes has no place, and this computer's home is no answer for it.
  if (!cliPath || place?.kind === 'ssh' || (cliTarget && !place)) return 'unknown';
  try {
    await fs.promises.access(kimiCodeHome(place));
    const credentials = await unlessMissing(fs.promises.readdir(kimiCredentialsDir(place)));
    if (credentials?.some((entry) => entry.endsWith('.json'))) return 'signed_in';
    if (!place && process.env.KIMI_MODEL_NAME?.trim()) return 'signed_in';
    const config = await unlessMissing(fs.promises.readFile(kimiConfigPath(place), 'utf8'));
    return config !== null && parseKimiCodeConfig(config).defaultModel?.trim() ? 'signed_in' : 'signed_out';
  } catch {
    // report-ok: a home or file that cannot be read is the fixed value `unknown`, which the report sends.
    return 'unknown';
  }
}

/** What a read gave, or null when there is nothing at its path. Any other failure is thrown on. */
async function unlessMissing<Content>(read: Promise<Content>): Promise<Content | null> {
  try {
    return await read;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}
