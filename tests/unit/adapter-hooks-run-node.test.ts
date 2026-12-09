/**
 * Which adapters say their hooks start a bare `node` (`hooksRunNode`).
 *
 * If one is dropped, the DESKTOP-76 fix is silently off for that agent: its spawn no
 * longer waits for the login shell's node and its launch report loses `node_on_path`.
 * A wrong `true` waits and reports for an agent with no node hook. Checked over the
 * REAL registry, so an adapter added later fails here until it is classified.
 */
import { describe, it, expect } from 'vitest';
import { agentRegistry } from '../../src/main/agent/agent-registry';

const HOOKS_RUN_NODE = ['aider', 'antigravity', 'claude', 'codex', 'copilot', 'cursor', 'droid', 'gemini', 'goose', 'grok', 'qwen'];

describe('hooksRunNode over the registered adapters', () => {
  it.each(HOOKS_RUN_NODE)('is declared by %s', (name) => {
    expect(agentRegistry.get(name).hooksRunNode, name).toBe(true);
  });

  it('is declared by exactly those adapters, OpenCode (a plugin, no node hook) not among them', () => {
    const declared = agentRegistry.list().filter((name) => agentRegistry.get(name).hooksRunNode === true).sort();
    expect(declared).toEqual([...HOOKS_RUN_NODE].sort());
    expect(agentRegistry.get('opencode').hooksRunNode === true).toBe(false);
  });
});
