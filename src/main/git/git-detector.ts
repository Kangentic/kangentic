import path from 'node:path';
import which from 'which';
import { execFileAsync } from '../utility-process/off-main-exec';
import { isVersionAtLeast, parseGitVersion } from './git-version';
import { MINIMUM_GIT_VERSION } from '../../shared/git/git-minimum-version';

export interface GitInfo {
  found: boolean;
  path: string | null;
  version: string | null;
  meetsMinimum: boolean;
}

/**
 * What PATH offers as `git`, as one fixed word for a report: `missing` (no git on
 * PATH), `exe`, `script_shim` (a `.cmd` or `.bat`), or `other`. The extension
 * only, never the path.
 *
 * A git spawn runs `execFile('git')` by bare name, which starts only an `.exe`
 * or `.com` on Windows, while `which` honors PATHEXT. So a git reachable only
 * through a script shim reads as found here and fails every spawn with ENOENT
 * (measured on Windows 11 with a scratch PATH holding only a `git.cmd`).
 */
export type GitBinaryKind = 'missing' | 'exe' | 'script_shim' | 'other';

export function gitBinaryKindOf(gitPath: string | null, platform: NodeJS.Platform = process.platform): GitBinaryKind {
  if (!gitPath) return 'missing';
  const extension = path.extname(gitPath).toLowerCase();
  if (extension === '.cmd' || extension === '.bat') return 'script_shim';
  if (extension === '.exe' || extension === '.com' || (extension === '' && platform !== 'win32')) return 'exe';
  return 'other';
}

/**
 * Look `git` up on main's current PATH, the one a git spawn is sent with, fresh
 * each time: asked only after a spawn failed, so it costs nothing on the common
 * path. Never rejects.
 */
export async function gitBinaryOnPath(): Promise<GitBinaryKind> {
  try {
    return gitBinaryKindOf(await which('git', { nothrow: true }));
  } catch {
    // report-ok: a PATH that cannot be read finds no git, which is the answer.
    return 'missing';
  }
}

export class GitDetector {
  private cached: GitInfo | null = null;

  async detect(): Promise<GitInfo> {
    if (this.cached) return this.cached;

    try {
      const gitPath = await which('git');
      let version: string | null = null;
      let meetsMinimum = false;
      try {
        const { stdout } = await execFileAsync(gitPath, ['--version'], {
          timeout: 5000,
        });
        version = parseGitVersion(stdout);
        meetsMinimum = version ? isVersionAtLeast(version, MINIMUM_GIT_VERSION) : false;
      } catch {
        // report-ok: git is on PATH but did not answer --version within 5 s, so the version
        // reads as unknown and the Welcome screen shows its git version warning.
      }

      this.cached = { found: true, path: gitPath, version, meetsMinimum };
      return this.cached;
    } catch {
      // report-ok: `which` throws when git is not on PATH, which is the answer.
      this.cached = { found: false, path: null, version: null, meetsMinimum: false };
      return this.cached;
    }
  }

  invalidateCache(): void {
    this.cached = null;
  }
}
