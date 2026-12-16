/**
 * The Design agent a new install starts with. An existing user's setup must never change: not
 * someone with a project, not someone who removed them all, and not someone who set it to none.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { AppConfig, ArtifactsConfig, Project } from '../../src/shared/types';

const registry = vi.hoisted(() => ({ adapters: new Map<string, unknown>() }));

vi.mock('../../src/main/agent/agent-registry', () => ({
  agentRegistry: {
    list: () => [...registry.adapters.keys()],
    getOrThrow: (name: string) => registry.adapters.get(name),
  },
}));

import { chooseFirstDesignAgent } from '../../src/main/artifacts/first-design-agent';

interface Install {
  projects?: number;
  hasCompletedFirstRun?: boolean;
  artifacts?: ArtifactsConfig;
  cliPaths?: Record<string, string>;
}

function makeInstall({ projects = 0, hasCompletedFirstRun = false, artifacts = { onDone: 'keep' }, cliPaths = {} }: Install = {}) {
  const config = { hasCompletedFirstRun, artifacts, agent: { cliPaths } } as unknown as AppConfig;
  const save = vi.fn((_partial: Partial<AppConfig>) => true);
  return {
    config,
    save,
    dependencies: {
      projectRepo: { list: () => Array.from({ length: projects }, () => ({}) as Project) },
      configManager: { load: () => config, save },
    },
  };
}

function addAgent(name: string, publishes: boolean, detect: () => Promise<{ found: boolean }>, remoteCliName?: string) {
  const detectSpy = vi.fn(detect);
  registry.adapters.set(name, { artifactPublishing: publishes ? {} : undefined, detect: detectSpy, remoteCliName });
  return detectSpy;
}

const installed = async () => ({ found: true });
const missing = async () => ({ found: false });

beforeEach(() => registry.adapters.clear());

describe('chooseFirstDesignAgent', () => {
  it('picks the installed agent that can publish, and leaves model, effort and permissions to its defaults', async () => {
    const plain = addAgent('plain', false, installed);
    const publisher = addAgent('publisher', true, installed);
    const { dependencies, save } = makeInstall({ cliPaths: { publisher: '/opt/publisher' } });

    await chooseFirstDesignAgent(dependencies);

    expect(save.mock.calls).toEqual([[{ artifacts: { designAgent: { agent: 'publisher' } } }]]);
    expect(publisher).toHaveBeenCalledWith('/opt/publisher');
    expect(plain).not.toHaveBeenCalled();
  });

  it('stays unset when no such agent is installed, or its CLI cannot be detected', async () => {
    addAgent('plain', false, installed);
    addAgent('absent', true, missing);
    addAgent('broken', true, async () => { throw new Error('EACCES'); });
    const { dependencies, save } = makeInstall();

    await chooseFirstDesignAgent(dependencies);

    expect(save).not.toHaveBeenCalled();
  });

  it.each<[string, Install]>([
    ['someone who has a project', { projects: 1 }],
    ['someone who removed every project', { hasCompletedFirstRun: true }],
    ['someone who set it to none', { artifacts: { designAgent: { agent: null } } }],
    ['someone who picked another agent', { artifacts: { designAgent: { agent: 'plain' } } }],
  ])('changes nothing for %s', async (_who, install) => {
    addAgent('publisher', true, installed);
    const { dependencies, save } = makeInstall(install);

    await chooseFirstDesignAgent(dependencies);

    expect(save).not.toHaveBeenCalled();
  });

  it('asks the host, never this computer, for a first project on a host', async () => {
    // Installed here and unable to run on a host, installed here and not there, then the reverse.
    const here = [
      addAgent('local-only', true, installed),
      addAgent('not-there', true, installed, 'not-there-cli'),
      addAgent('there', true, missing, 'there-cli'),
    ];
    const { dependencies, save } = makeInstall();
    const installedOnHost = vi.fn(async (cliName: string) => cliName === 'there-cli');

    await chooseFirstDesignAgent(dependencies, installedOnHost);

    expect(save.mock.calls).toEqual([[{ artifacts: { designAgent: { agent: 'there' } } }]]);
    expect(installedOnHost.mock.calls).toEqual([['not-there-cli'], ['there-cli']]);
    for (const detect of here) expect(detect).not.toHaveBeenCalled();
  });

  it('keeps a choice made while the CLI was looked for', async () => {
    const { config, dependencies, save } = makeInstall();
    addAgent('publisher', true, async () => {
      config.artifacts = { designAgent: { agent: null } };
      return { found: true };
    });

    await chooseFirstDesignAgent(dependencies);

    expect(save).not.toHaveBeenCalled();
  });
});
