import os from 'node:os';
import path from 'node:path';
import { AgentDetector } from '../../shared/agent-detector';
import { standardUnixFallbackPaths } from '../../shared/fallback-paths';

/**
 * Kilo CLI detector.
 *
 * Binary name: `kilo`, from `npm i -g @kilocode/cli` (which also publishes
 * `kilocode`, tried second), Homebrew, or the curl installer, which puts it at
 * `~/.kilo/bin/kilo`. On Windows npm's `kilo.cmd` shim runs `node bin/kilo`,
 * which runs the bundled `kilo.exe`.
 *
 * `kilo --version` prints the bare version (`7.8.40`). Only a version-shaped
 * answer is taken, so another program named `kilocode` cannot pass for it.
 *
 * No WSL distro: Kangentic runs the Kilo CLI on this computer only.
 */
export class KiloDetector extends AgentDetector {
  constructor() {
    super({
      binaryName: 'kilo',
      binaryAliases: ['kilocode'],
      fallbackPaths: kiloFallbackPaths(),
      parseVersion: (raw) => {
        const version = raw.replace(/^kilo(?:code)?\s+/i, '').trim();
        return /^v?\d+\.\d+/.test(version) ? version : null;
      },
      supportsWslCli: false,
    });
  }
}

/** The standard install folders, then the curl installer's own. */
function kiloFallbackPaths(): string[] {
  if (process.platform === 'win32') return [];
  return [...standardUnixFallbackPaths('kilo'), path.join(os.homedir(), '.kilo', 'bin', 'kilo')];
}
