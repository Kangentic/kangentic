import path from 'node:path';

/**
 * Whether one path lies inside another, compared as written. No app imports, because code in the
 * pty host and the SSH host program's bundles asks this too, and neither may reach main-only modules.
 */

/** A path as compared: resolved, and without case on Windows. */
export function comparable(filePath: string, platform: NodeJS.Platform): string {
  const resolved = path.resolve(filePath);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * True when a `path.relative` result stays inside its base. `..` alone or as the first part leads
 * out; a name that only starts with two dots is inside. Another drive or root reads as absolute.
 */
export function relativeStaysInside(relative: string): boolean {
  const leadsOut = relative === '..' || relative.startsWith(`..${path.sep}`);
  return !leadsOut && !path.isAbsolute(relative);
}

/**
 * True when `child` is `parent` or inside it, by the paths as written, case-insensitive on
 * Windows. Links are not followed: a link's own path says where Kangentic made it point.
 */
export function isLexicallyInside(child: string, parent: string, platform: NodeJS.Platform = process.platform): boolean {
  const relative = path.relative(comparable(parent, platform), comparable(child, platform));
  return relative === '' || relativeStaysInside(relative);
}
