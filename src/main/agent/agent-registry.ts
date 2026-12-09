import type { AgentAdapter } from './agent-adapter';
import { ClaudeAdapter } from './adapters/claude';
import { CodexAdapter } from './adapters/codex';
import { GeminiAdapter } from './adapters/gemini';
import { AiderAdapter } from './adapters/aider';
import { CursorAdapter } from './adapters/cursor';
import { WarpAdapter } from './adapters/warp';
import { CopilotAdapter } from './adapters/copilot';
import { OpenCodeAdapter } from './adapters/opencode';
import { QwenAdapter } from './adapters/qwen-code';
import { KimiAdapter } from './adapters/kimi';
import { DroidAdapter } from './adapters/droid';
import { OllamaAdapter } from './adapters/ollama';
import { GrokAdapter } from './adapters/grok';
import { AntigravityAdapter } from './adapters/antigravity';
import { GooseAdapter } from './adapters/goose';
import { KiloAdapter } from './adapters/kilo';
import { HermesAdapter } from './adapters/hermes';

class AgentRegistry {
  private adapters = new Map<string, AgentAdapter>();

  register(adapter: AgentAdapter): void {
    this.adapters.set(adapter.name, adapter);
  }

  get(name: string): AgentAdapter | undefined {
    return this.adapters.get(name);
  }

  getOrThrow(name: string): AgentAdapter {
    const adapter = this.adapters.get(name);
    if (!adapter) {
      throw new Error(`No agent adapter registered for "${name}"`);
    }
    return adapter;
  }

  /**
   * Look up an adapter by its session_type value (e.g. 'claude_agent').
   * Returns the adapter whose `sessionType` matches, or undefined.
   */
  getBySessionType(sessionType: string): AgentAdapter | undefined {
    for (const adapter of this.adapters.values()) {
      if (adapter.sessionType === sessionType) return adapter;
    }
    return undefined;
  }

  has(name: string): boolean {
    return this.adapters.has(name);
  }

  list(): string[] {
    return Array.from(this.adapters.keys());
  }

  /** Every registered adapter's `processNames`, once each, for the low-memory census. */
  agentProcessNames(): string[] {
    const names = new Set<string>();
    for (const adapter of this.adapters.values()) {
      for (const name of adapter.processNames ?? []) names.add(name);
    }
    return [...names];
  }
}

/** Singleton agent registry with built-in adapters pre-registered. */
export const agentRegistry = new AgentRegistry();
agentRegistry.register(new ClaudeAdapter());
agentRegistry.register(new CodexAdapter());
agentRegistry.register(new GeminiAdapter());
agentRegistry.register(new AiderAdapter());
agentRegistry.register(new CursorAdapter());
agentRegistry.register(new WarpAdapter());
agentRegistry.register(new CopilotAdapter());
agentRegistry.register(new OpenCodeAdapter());
agentRegistry.register(new QwenAdapter());
agentRegistry.register(new KimiAdapter());
agentRegistry.register(new DroidAdapter());
agentRegistry.register(new OllamaAdapter());
agentRegistry.register(new GrokAdapter());
agentRegistry.register(new AntigravityAdapter());
agentRegistry.register(new GooseAdapter());
agentRegistry.register(new KiloAdapter());
agentRegistry.register(new HermesAdapter());
