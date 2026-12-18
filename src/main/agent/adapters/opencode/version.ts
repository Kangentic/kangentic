/**
 * OpenCode 1 and OpenCode 2 both install as `opencode`, and they take
 * different command lines: V2's TUI rejects `--agent` and `--model`, V2 has
 * no `--pure`, and V2 starts a shared background service unless told
 * `--standalone`. So every launch and helper run picks its arguments by the
 * detected major version.
 *
 * `opencode --version` prints `opencode v2.2.5` on V2 and the bare version on
 * V1 (`1.18.31`); the detector strips the `opencode ` prefix, which leaves a
 * `v` on V2. A version this cannot read (none, or a new format) answers null,
 * and a session spawn then gets OpenCode 2's wiring (`openCodeSpawnWiresV2`).
 */
export function openCodeMajorVersion(version: string | null | undefined): number | null {
  return openCodeVersionParts(version)?.[0] ?? null;
}

/**
 * True for a version read as OpenCode 2 or later. False for one that cannot be
 * read. A session spawn picks its wiring with `openCodeSpawnWiresV2` instead.
 */
export function isOpenCodeV2(version: string | null | undefined): boolean {
  const major = openCodeMajorVersion(version);
  return major !== null && major >= 2;
}

/**
 * Whether a session spawn gets OpenCode 2's command line and plugin: OpenCode 2
 * and later, and a version that cannot be read. Only a version read as below 2
 * gets OpenCode 1's.
 *
 * Taken as OpenCode 1, an OpenCode 2 whose version could not be read ran with
 * V1's flags and no activity plugin (Sentry DESKTOP-3A on 0.73.1). OpenCode 1
 * prints its version through yargs as a bare `1.18.31`, so a version in another
 * shape is far more likely a newer OpenCode than an older one. An OpenCode 1
 * wired this way prints its help and exits, and the card says why
 * (`describeOpenCodeStartupFailure`).
 *
 * Only the local and SSH spawn reads this. Remote mode and the helper runs
 * (`run`, `session`, `models`) still pick their flags with `isOpenCodeV2`.
 */
export function openCodeSpawnWiresV2(version: string | null | undefined): boolean {
  const major = openCodeMajorVersion(version);
  return major === null || major >= 2;
}

/**
 * `[major, minor, patch]` of a detected version, or null when it cannot be
 * read. The major must be followed by a dot or the end, so a digit run such
 * as `2beta` is not read as a version.
 */
function openCodeVersionParts(version: string | null | undefined): [number, number, number] | null {
  if (!version) return null;
  const match = /^v?(\d+)(?=\.|$)(?:\.(\d+))?(?:\.(\d+))?/i.exec(version.trim().replace(/^opencode\s+/i, ''));
  if (!match) return null;
  return [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)];
}

/**
 * Whether the TUI takes `--auto`, "auto-approve permissions that are not
 * explicitly denied". OpenCode 1 added it in 1.17.12 (PRs #33279 and #34641,
 * both first released in v1.17.12; listed by `opencode --help` on 1.18.31),
 * and OpenCode 2 keeps it on its TUI command (`packages/cli/src/commands/commands.ts`
 * at v2.2.5, `PermissionParams`). A version that cannot be read answers false
 * here. Its spawn is wired as OpenCode 2 and passes the flag for that reason
 * (`passesAutoApprove`).
 */
export function openCodeSupportsAutoApprove(version: string | null | undefined): boolean {
  const parts = openCodeVersionParts(version);
  if (!parts) return false;
  const [major, minor, patch] = parts;
  if (major !== 1) return major > 1;
  if (minor !== 17) return minor > 17;
  return patch >= 12;
}

/** Whether a detected OpenCode 2 version is `minor.patch` of 2 or later. False on OpenCode 1 and an unreadable version. */
function openCodeV2AtLeast(version: string | null | undefined, minor: number, patch: number): boolean {
  const parts = openCodeVersionParts(version);
  if (!parts || parts[0] < 2) return false;
  if (parts[0] > 2) return true;
  return parts[1] !== minor ? parts[1] > minor : parts[2] >= patch;
}

/**
 * Whether the V2 TUI creates a session under an id it is given: `--session
 * ses_<id>` for an id with no session opens a new one under it. Measured on
 * 2.4.5 (the session, its `session list` row and the plugin's events all carry
 * the given id); the root TUI took `--session` and `--prompt` from 2.2.5.
 */
export function openCodeTakesNewSessionId(version: string | null | undefined): boolean {
  return openCodeV2AtLeast(version, 2, 5);
}

/**
 * Whether the V2 root TUI takes `--server <url>`, to drive a session on a
 * running `opencode serve`, from 2.2.5. It reads the password from
 * `OPENCODE_PASSWORD` and sends `opencode` as the Basic auth user (measured on 2.4.5).
 */
export function openCodeHasServerFlag(version: string | null | undefined): boolean {
  return openCodeV2AtLeast(version, 2, 5);
}

/** Whether V2's `run` takes `--archived`, which archives the session it ran, from 2.2.6. */
export function openCodeHasArchivedRun(version: string | null | undefined): boolean {
  return openCodeV2AtLeast(version, 2, 6);
}

/**
 * The first sentence of the refusal a remote-mode spawn gives when the detected OpenCode version
 * cannot be read, so its major is unknown. What the probe saw follows it. OpenCode 1 attaches to
 * a server and OpenCode 2 drives one with `--server`, and neither is a safe guess. Any other
 * spawn is wired as OpenCode 2 instead (`openCodeSpawnWiresV2`).
 */
export const OPENCODE_VERSION_UNREADABLE = 'Kangentic could not read the OpenCode version, so it cannot tell OpenCode 1 from OpenCode 2.';

/** The message a remote-mode spawn or connection test gives on an OpenCode 2 older than 2.2.5. */
export const OPENCODE_REMOTE_NEEDS_SERVER_FLAG =
  'OpenCode remote mode needs OpenCode 1, or OpenCode 2.2.5 or later.';

/** The message a fresh OpenCode 2 remote spawn gives when the server did not create its session. */
export const OPENCODE_REMOTE_SESSION_NOT_CREATED =
  'The OpenCode server made no session for this task, so check its URL and password with Test connection.';
