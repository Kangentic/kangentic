import fs from 'node:fs';
import { placeFromStored, type CliPlace } from '../../shared/cli-target';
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
 * list. `--model` names an entry of that list, and this is not told a column's
 * `--model`. So a list with no default is `unknown`, where `probeAuth`, which
 * drives the sign-in hint, counts any configured model.
 *
 * `signed_out` can drop a report, so it must be proven. For an id that never came,
 * only an index that holds the session still saves the report. Kimi's one prompt
 * event comes from its wire file, which is found by the id, so no prompt is ever
 * seen without one. And the store check reads the index the capture read, so a bug
 * that missed the id can read `absent` too.
 *
 * A login file is `signed_in` whatever the model, which only lets the report go
 * out. A file that cannot be read is `unknown`. So is a missing home folder: every
 * interactive launch makes one, so this Kimi keeps its home somewhere else. Read
 * where the CLI runs, a distro's home included. A host's files are not here to read.
 *
 * Two working setups can still read `signed_out`: a `KIMI_MODEL_NAME` set in a
 * distro or only in a shell profile, and a `KIMI_CODE_HOME` set only in a shell
 * profile while an old `~/.kimi-code` is still there. A late id from either
 * reports only once a prompt was seen.
 */
export async function kimiLoginEvidence(options: { cliPath: string | null; cliTarget?: StoredCliTarget | null }): Promise<SessionIdLoginEvidence> {
  const { cliPath, cliTarget } = options;
  const place = placeFromStored(cliTarget);
  // A distro stored without its homes has no place, and this computer's home is no answer for it.
  if (!cliPath || place?.kind === 'ssh' || (cliTarget && !place)) return 'unknown';
  try {
    // A home that is a file is asked for here, because Windows answers ENOENT for a path under one.
    if (!(await fs.promises.stat(kimiCodeHome(place))).isDirectory()) return 'unknown';
    if (await hasKimiCredential(place)) return 'signed_in';
    if (!place && process.env.KIMI_MODEL_NAME?.trim()) return 'signed_in';
    const config = await unlessMissing(fs.promises.readFile(kimiConfigPath(place), 'utf8'));
    const { defaultModel, models } = parseKimiCodeConfig(config ?? '');
    if (defaultModel?.trim()) return 'signed_in';
    return models.length > 0 ? 'unknown' : 'signed_out';
  } catch {
    // report-ok: a home or file that cannot be read is the fixed value `unknown`, which the report sends.
    return 'unknown';
  }
}

/**
 * Whether `/login` left a credential, `credentials/<name>.json`. An MCP server's
 * own login sits in a subfolder and is not one. Throws when the folder is there
 * and cannot be read.
 */
export async function hasKimiCredential(place: CliPlace | null): Promise<boolean> {
  const entries = await unlessMissing(fs.promises.readdir(kimiCredentialsDir(place)));
  return entries?.some((entry) => entry.endsWith('.json')) ?? false;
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
