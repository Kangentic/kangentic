/**
 * Paths into this app that stay valid after the running version is deleted.
 *
 * Some agents keep the path of a Kangentic script in a project's own hook file
 * between sessions. A Linux version in the home folder is deleted two updates
 * later, so those paths go through a link that follows the running version
 * (home-install.ts sets it). Apart from `node:path` it imports nothing, because
 * every agent adapter loads it.
 */
import path from 'node:path';

/** A link beside the versions, to the folder of the one running. */
export const CURRENT_LINK_NAME = 'current';

/** The version folder the link stands for, or null when paths need no rewriting. */
let linkedFolder: string | null = null;

export function setLinkedFolder(folder: string | null): void {
  linkedFolder = folder;
}

/** `filePath` through the link when it lies in the running home copy, else unchanged. */
export function stableInstallPath(filePath: string): string {
  if (linkedFolder === null || !filePath.startsWith(linkedFolder + path.sep)) return filePath;
  return path.join(path.dirname(linkedFolder), CURRENT_LINK_NAME, filePath.slice(linkedFolder.length + 1));
}
