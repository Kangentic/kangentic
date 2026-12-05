/**
 * The Kilo CLI's own version gates.
 *
 * Kilo's version numbers do not follow OpenCode's: Kilo CLI 7.8.40 is built on
 * OpenCode 1.18.26 (`.opencode-version` at tag v7.8.40). OpenCode's helpers
 * (`opencode/version.ts`) read a major of 2 or more as OpenCode 2, which would
 * send a Kilo launch OpenCode 2's command line. So no Kilo version is ever
 * passed to them, and Kilo's gates live here.
 *
 * `kilo --version` prints the bare version (`7.8.40`).
 */

/** `[major, minor, patch]` of a detected version, or null when it cannot be read. */
export function kiloVersionParts(version: string | null | undefined): [number, number, number] | null {
  if (!version) return null;
  const match = /^v?(\d+)(?=\.|$)(?:\.(\d+))?(?:\.(\d+))?/i.exec(version.trim().replace(/^kilo\s+/i, ''));
  if (!match) return null;
  return [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)];
}

/** The release every Kilo behavior Kangentic relies on was measured against. */
export const KILO_MEASURED_VERSION = '7.8.40';

/**
 * The first release known to take `--auto`: the one it was measured on. Kept
 * apart from `KILO_MEASURED_VERSION`, so measuring a newer release does not
 * raise it and take the flag from a release that has it.
 */
export const KILO_AUTO_APPROVE_FLOOR = '7.8.40';

/**
 * Whether the TUI takes `--auto`, "auto-approve permissions that are not
 * explicitly denied", which Kilo inherits from OpenCode 1.17.12. Measured on
 * 7.8.40. No changelog names the first Kilo release to carry it, so the floor
 * is the measured release: an older or unreadable version gets Code alone,
 * since a TUI that lacks the flag would refuse to start.
 */
export function kiloSupportsAutoApprove(version: string | null | undefined): boolean {
  const parts = kiloVersionParts(version);
  const floor = kiloVersionParts(KILO_AUTO_APPROVE_FLOOR);
  if (!parts || !floor) return false;
  for (let index = 0; index < 3; index += 1) {
    if (parts[index] !== floor[index]) return parts[index] > floor[index];
  }
  return true;
}
