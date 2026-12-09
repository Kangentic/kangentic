import { AgentDetector } from '../../shared/agent-detector';
import { standardUnixFallbackPaths } from '../../shared/fallback-paths';

export function parseHermesVersion(output: string): string | null {
  return /^Hermes Agent v(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)(?=\s|$)/m.exec(output)?.[1] ?? null;
}

export class HermesDetector extends AgentDetector {
  constructor() {
    super({
      binaryName: 'hermes',
      fallbackPaths: standardUnixFallbackPaths('hermes'),
      parseVersion: parseHermesVersion,
    });
  }
}
