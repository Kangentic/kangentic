import type { CommandOptions } from '../agent-adapter';
import { BROWSER_POLICY_PROMPT } from './browser-policy-hook';

/**
 * Everything Kangentic adds to an agent CLI's system prompt, as the one line its one flag takes,
 * or null for nothing. Two flags would not do: a second replaces the first. One line, because
 * cmd.exe keeps only the first line of an argument through an npm `.cmd` shim (#353).
 */
export function appendedSystemPrompt(options: Pick<CommandOptions, 'systemPrompt' | 'browserAutomationEnabled'>): string | null {
  const parts: string[] = [];
  if (options.systemPrompt) parts.push(options.systemPrompt.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).join(' '));
  if (options.browserAutomationEnabled === true) parts.push(BROWSER_POLICY_PROMPT);
  return parts.length > 0 ? parts.join(' ') : null;
}
