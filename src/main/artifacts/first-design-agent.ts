/**
 * The Design agent a new install starts with (Settings > Artifacts): an installed agent that can
 * publish an artifact, so a first-time user's Artifacts view draws in the background and shows
 * Publish. With none installed it stays unset, and the task's own agent designs.
 *
 * Asked as the first project is added, not at launch, because an agent installed from the
 * Welcome screen counts too. The renderer reads the config again when that project opens.
 */
import type { AppConfig, Project } from '../../shared/types';

interface FirstDesignAgentDependencies {
  projectRepo: { list(): Project[] };
  configManager: { load(): AppConfig; save(partial: Partial<AppConfig>): boolean };
}

export async function chooseFirstDesignAgent({ projectRepo, configManager }: FirstDesignAgentDependencies): Promise<void> {
  if (projectRepo.list().length > 0) return;
  const config = configManager.load();
  // True from the first task a user ever creates: someone who removed every project is not new.
  if (config.hasCompletedFirstRun) return;
  // A stored null is a choice too: the user set it to none.
  if (config.artifacts?.designAgent !== undefined) return;

  const { agentRegistry } = await import('../agent/agent-registry');
  for (const agentName of agentRegistry.list()) {
    const adapter = agentRegistry.getOrThrow(agentName);
    if (adapter.artifactPublishing === undefined) continue;
    try {
      const { found } = await adapter.detect(config.agent.cliPaths[agentName] ?? null);
      if (!found) continue;
    } catch {
      // report-ok: an agent whose CLI cannot be detected (a corrupt binary, no permission) is not
      // one to start with, and Settings > Agent shows the detection's own error.
      continue;
    }
    // Asked again: the user may have picked one while the CLI was looked for.
    if (configManager.load().artifacts?.designAgent !== undefined) return;
    // Model, effort and permissions stay unset, so they follow the agent's own design defaults.
    configManager.save({ artifacts: { designAgent: { agent: agentName } } });
    return;
  }
}
