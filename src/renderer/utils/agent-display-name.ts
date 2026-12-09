/**
 * Maps agent identifiers (e.g. 'claude') to human-readable display names.
 * Modeled after shell-display-name.ts. Agent names stay as written; only the
 * generic "Agent" fallback translates.
 */

import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/runtime-macro';

interface AgentMeta {
  /** Full product name, e.g. "Claude Code". */
  display: string;
  /** Short name for model/context fallbacks, e.g. "Claude". */
  short: string;
  /** URL to install documentation. */
  installUrl: string;
  /**
   * Shell command users run to authenticate the CLI, when the adapter
   * exposes an `authenticated` field on `AgentDetectionInfo`. The welcome
   * screen copies it from a control beside "Not signed in": a button that
   * shows the command when no agent is ready, otherwise a "Copy login" link.
   * Omit for agents with no in-app auth UX.
   */
  loginCommand?: string;
}

const AGENT_META: Record<string, AgentMeta> = {
  claude: {
    display: 'Claude Code',
    short: 'Claude',
    installUrl: 'https://docs.anthropic.com/en/docs/claude-code/overview',
  },
  codex: {
    display: 'Codex CLI',
    short: 'Codex',
    installUrl: 'https://github.com/openai/codex',
  },
  gemini: {
    display: 'Gemini CLI',
    short: 'Gemini',
    installUrl: 'https://github.com/google-gemini/gemini-cli',
  },
  aider: {
    display: 'Aider',
    short: 'Aider',
    installUrl: 'https://aider.chat',
  },
  warp: {
    display: 'Oz CLI',
    short: 'Oz',
    installUrl: 'https://docs.warp.dev/reference/cli/cli',
  },
  copilot: {
    display: 'GitHub Copilot CLI',
    short: 'Copilot',
    installUrl: 'https://docs.github.com/en/copilot/how-tos/copilot-cli/cli-getting-started',
  },
  opencode: {
    display: 'OpenCode',
    short: 'OpenCode',
    installUrl: 'https://opencode.ai/docs',
    loginCommand: 'opencode auth login',
  },
  qwen: {
    display: 'Qwen Code',
    short: 'Qwen',
    installUrl: 'https://github.com/QwenLM/qwen-code',
  },
  kimi: {
    display: 'Kimi Code',
    short: 'Kimi',
    installUrl: 'https://github.com/MoonshotAI/kimi-code',
    loginCommand: 'kimi login',
  },
  droid: {
    display: 'Droid',
    short: 'Droid',
    installUrl: 'https://docs.factory.ai/cli/getting-started/overview',
  },
  ollama: {
    display: 'Ollama',
    short: 'Ollama',
    installUrl: 'https://ollama.com/download',
  },
  cursor: {
    display: 'Cursor CLI',
    short: 'Cursor',
    installUrl: 'https://cursor.com/cli',
  },
  grok: {
    display: 'Grok Build',
    short: 'Grok',
    installUrl: 'https://github.com/xai-org/grok-build',
    loginCommand: 'grok login',
  },
  antigravity: {
    display: 'Antigravity CLI',
    short: 'Antigravity',
    installUrl: 'https://antigravity.google/docs/cli/getting-started',
  },
  goose: {
    display: 'Goose CLI',
    short: 'Goose',
    installUrl: 'https://github.com/aaif-goose/goose',
  },
  kilo: {
    display: 'Kilo CLI',
    short: 'Kilo',
    installUrl: 'https://kilo.ai/docs/cli',
    loginCommand: 'kilo auth login',
  },
  hermes: {
    display: 'Hermes Agent',
    short: 'Hermes',
    installUrl: 'https://hermes-agent.nousresearch.com/docs/getting-started/quickstart',
    loginCommand: 'hermes setup',
  },
};

/**
 * Agents to show first in a curated, space-limited list (e.g. the welcome
 * screen's collapsed setup panel). Display metadata only - not a behavioral
 * branch, so it does not fall under the agent-adapters-boundary rule.
 */
export const RECOMMENDED_AGENT_ORDER = ['claude', 'codex', 'gemini'];

/** Full product name for an agent identifier (e.g. 'claude' -> 'Claude Code'). */
export function agentDisplayName(agentId: string | null | undefined): string {
  if (!agentId) return i18n._(msg`Agent`);
  return AGENT_META[agentId]?.display ?? agentId.charAt(0).toUpperCase() + agentId.slice(1);
}

/** Short name for model/context fallbacks (e.g. 'claude' -> 'Claude'). */
export function agentShortName(agentId: string | null | undefined): string {
  if (!agentId) return i18n._(msg`Agent`);
  return AGENT_META[agentId]?.short ?? agentId.charAt(0).toUpperCase() + agentId.slice(1);
}

/** Install URL for an agent CLI. Returns null if unknown. */
export function agentInstallUrl(agentId: string | null | undefined): string | null {
  if (!agentId) return null;
  return AGENT_META[agentId]?.installUrl ?? null;
}

/**
 * Shell command that authenticates the agent CLI (e.g. 'kimi login').
 * Returns undefined for agents with no in-app auth UX.
 */
export function agentLoginCommand(agentId: string | null | undefined): string | undefined {
  if (!agentId) return undefined;
  return AGENT_META[agentId]?.loginCommand;
}
