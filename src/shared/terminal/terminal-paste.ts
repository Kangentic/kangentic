/**
 * The text a file drop pastes into a terminal, shared by the renderer's drop
 * (`useTerminalFileDrop`) and main's paste of a phone's upload
 * (`mobile-bridge/uploads/paste-uploads.ts`), so a phone's file reaches the
 * agent exactly as a dropped one does. Pure string work with no Node or DOM
 * import, so both bundles can take it.
 *
 * The shell predicates and the double-quote escaper come from
 * `src/shared/utils/shell-quote.ts`, which is the same code `quoteArg` runs. It is
 * split out of `src/main/shared/paths.ts` precisely so the renderer can share it:
 * that module imports `node:path` and cannot enter the renderer bundle.
 */
import {
  escapeForDoubleQuotedShell,
  isBareShellToken,
  isCmdShell,
  isFishShell,
  isNushellShell,
  isUnixLikeShell,
  quoteForFish,
  quoteForNushell,
} from '../utils/shell-quote';
import type { PastedImageCapability } from '../types';

/**
 * Convert a Windows path to the format expected by the target shell, on the
 * computer the terminal runs on (`platform`).
 *
 * - WSL shells:        C:\Users\dev → /mnt/c/Users/dev
 * - Git Bash and other Unix-like: C:\Users\dev → /c/Users/dev
 * - cmd / PowerShell:  no conversion (native paths work)
 * - nushell:           no conversion (nushell on Windows reads native paths,
 *                      and `adaptCommandForShell` leaves its command head alone)
 * - Non-Windows:       no conversion
 */
export function convertPathForShell(filePath: string, shellName: string, platform: string): string {
  if (platform !== 'win32') return filePath;
  if (!isUnixLikeShell(shellName) || isNushellShell(shellName)) return filePath;

  const lower = shellName.toLowerCase();
  const prefix = lower.startsWith('wsl') ? '/mnt/' : '/';

  return filePath.replace(
    /^([A-Za-z]):(.*)/,
    (_match, drive: string, rest: string) =>
      `${prefix}${drive.toLowerCase()}${rest.replace(/\\/g, '/')}`,
  );
}

/**
 * Quote a file path for insertion into a terminal PTY.
 *
 * - POSIX shells: single-quotes (no variable expansion)
 * - nushell and fish: `quoteForNushell` / `quoteForFish`
 * - cmd / PowerShell: double-quotes, escaped by `escapeForDoubleQuotedShell`
 * - No shell provided: simple space-only double-quoting (fallback)
 *
 * Shares the escaping with `quoteArg` (`src/main/shared/paths.ts`) but deliberately
 * does not call it. `quoteArg` runs `sanitizeForPty`, which collapses runs of
 * whitespace, and that would silently rewrite a legal path under a folder named
 * `My  Docs`. It also reads `process.platform` when no shell is given, which the
 * renderer has no access to, hence the local fallback below.
 */
export function quoteForShell(filePath: string, shellName?: string): string {
  // Simple paths need no quoting. The same test quoteArg uses.
  if (isBareShellToken(filePath)) return filePath;

  if (!shellName) {
    // Fallback: quote if spaces present (best-effort without shell context)
    return filePath.includes(' ') ? `"${filePath}"` : filePath;
  }

  // nushell and fish are unix-like but do not quote like POSIX sh; see the
  // two escapers in `src/shared/utils/shell-quote.ts`.
  if (isNushellShell(shellName)) return quoteForNushell(filePath);
  if (isFishShell(shellName)) return quoteForFish(filePath);

  if (isUnixLikeShell(shellName)) {
    // Single-quotes, escape embedded single-quotes: ' → '\''
    return `'${filePath.replace(/'/g, "'\\''")}'`;
  }

  return `"${escapeForDoubleQuotedShell(filePath, isCmdShell(shellName))}"`;
}

/**
 * Format the fallback text for a captured (pasted or dropped) image file the
 * agent CLI cannot attach from a bare path. With no template, this is just the
 * bare shell-quoted path (adapters that have not declared
 * `pastedImageReferenceTemplate`). With a template, `{path}` is replaced by
 * the quoted path; a template lacking `{path}` has the quoted path appended.
 */
export function formatImageReference(quotedPath: string, template?: string): string {
  if (!template) return quotedPath;
  return template.includes('{path}')
    ? template.split('{path}').join(quotedPath)
    : `${template} ${quotedPath}`;
}

/** The extension of `filePath` (lowercase, no dot), or '' when it has none. */
function fileExtension(filePath: string): string {
  const base = filePath.slice(Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\')) + 1);
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

/**
 * The text to paste for a captured image at `filePath` (`quotedPath` is the
 * same path already shell-quoted). An extension the adapter attaches natively
 * (`pastedImageNativeExtensions`) gets the bare quoted path: delivered as a
 * bracketed paste, the CLI's own path scan attaches it. Every other image
 * takes `formatImageReference` with the adapter's fallback template, which is
 * also what an adapter declaring no native set gets for every image.
 */
export function resolveImagePasteText(
  quotedPath: string,
  filePath: string,
  capability?: PastedImageCapability,
): string {
  const nativeExtensions = capability?.pastedImageNativeExtensions;
  if (nativeExtensions && nativeExtensions.includes(fileExtension(filePath))) return quotedPath;
  return formatImageReference(quotedPath, capability?.pastedImageReferenceTemplate);
}

/**
 * Whether a dropped image at `filePath` should be re-encoded as PNG before it
 * is pasted: the adapter attaches PNG natively from a pasted path but not this
 * file's format. Chromium can decode more than any CLI attaches (a bmp, an
 * ico), so handing the agent a PNG copy turns a fallback-text drop into a
 * native attach. False when the format is already native (nothing to gain) or
 * when the adapter declares no native set at all (a PNG copy would be inert
 * text there too, so the original path and template are the better delivery).
 *
 * Only the drop path asks. The Ctrl+V path never needs to: `clipboard:readImage`
 * saves every clipboard capture as PNG, which is in every declared native set.
 */
export function needsImageNormalization(filePath: string, capability?: PastedImageCapability): boolean {
  const nativeExtensions = capability?.pastedImageNativeExtensions;
  if (!nativeExtensions || !nativeExtensions.includes('png')) return false;
  return !nativeExtensions.includes(fileExtension(filePath));
}

/**
 * A drop's items as the packets to paste, one each: every item but the last
 * carries a trailing space. Under bracketed-paste mode each path is then its
 * own packet and the TUI's path scan sees one token per packet. A single
 * space-joined paste would hand the scan `"a.png" "b.png"` as ONE token (its
 * splitter looks ahead for a drive letter or `/`, never a quote) and attach
 * neither. The separator rides inside the preceding packet, so a shell prompt
 * still reads `"a.png" "b.png"`. Verified against Claude Code 2.1.276: two
 * packets in one write attach as [Image #1] [Image #2].
 */
export function dropPastePackets(items: readonly string[]): string[] {
  return items.map((item, index) => (index < items.length - 1 ? `${item} ` : item));
}
