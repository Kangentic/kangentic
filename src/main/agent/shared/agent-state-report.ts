export type AgentStateFailureCode = 'agent_state_missing' | 'agent_state_read' | 'agent_state_layout';

export function isAgentStateFailureCode(code: string): code is AgentStateFailureCode {
  return code === 'agent_state_missing' || code === 'agent_state_read' || code === 'agent_state_layout';
}

type AgentStateReporter = (agent: string, code: AgentStateFailureCode, error?: unknown) => void;

let reporter: AgentStateReporter | undefined;

export function setAgentStateReporter(sink: AgentStateReporter | undefined): void {
  reporter = sink;
}

export function reportAgentStateFailure(agent: string, code: AgentStateFailureCode, error?: unknown): void {
  try {
    reporter?.(agent, code, error);
  } catch {
    // report-ok: the worker's message port can be closed while shutting down.
  }
}
