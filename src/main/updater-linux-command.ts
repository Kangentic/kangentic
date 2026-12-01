/**
 * The terminal command that installs a downloaded Linux package by hand, for a
 * host where Restart to update cannot ask for the password (no pkexec or other
 * graphical prompt, DESKTOP-44). The Updates page shows it with a Copy button.
 *
 * Kept free of `electron` so the unit tier runs it. Reading which package
 * manager exists is a file check, never a started process
 * (`.claude/rules/main-starts-no-process.md`).
 */

import * as fs from 'fs';
import * as path from 'path';

const BIN_DIRECTORIES = ['/usr/bin', '/bin', '/usr/sbin', '/sbin', '/usr/local/bin'];

/** True when `name` is an executable in one of the usual system bin folders. */
function hasSystemCommand(name: string): boolean {
  return BIN_DIRECTORIES.some((directory) => {
    try {
      return fs.statSync(path.posix.join(directory, name)).isFile();
    } catch {
      // report-ok: a missing file is the expected answer for every manager but one
      return false;
    }
  });
}

/**
 * A path as one shell word: bare when it holds only safe characters, else
 * single-quoted. `~` is not safe: at a word's start the shell expands it.
 */
export function quoteShellPath(filePath: string): string {
  if (/^[A-Za-z0-9_./+-]+$/.test(filePath)) return filePath;
  return `'${filePath.replace(/'/g, `'\\''`)}'`;
}

/**
 * `sudo <manager> install <file>` for the package the updater downloaded, with
 * the manager this host has: apt (or dpkg) for a `.deb`, dnf, zypper or yum for
 * an `.rpm`. Null when the file is neither, or no manager for it exists.
 */
export function linuxInstallCommand(
  downloadedFile: string,
  hasCommand: (name: string) => boolean = hasSystemCommand,
): string | null {
  const file = quoteShellPath(downloadedFile);
  const extension = path.posix.extname(downloadedFile).toLowerCase();
  if (extension === '.deb') {
    if (hasCommand('apt')) return `sudo apt install ${file}`;
    if (hasCommand('dpkg')) return `sudo dpkg -i ${file}`;
    return null;
  }
  if (extension === '.rpm') {
    if (hasCommand('dnf')) return `sudo dnf install ${file}`;
    if (hasCommand('zypper')) return `sudo zypper install ${file}`;
    if (hasCommand('yum')) return `sudo yum install ${file}`;
    return null;
  }
  return null;
}
