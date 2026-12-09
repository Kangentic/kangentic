/**
 * The workflow agent's first message: the variables its builder fills are
 * exactly the ones the Settings field offers (`templateVarsFor('workflow')`), so
 * a variable added to the catalog for that context cannot be offered and then
 * dropped as unknown, and the default template uses nothing else.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', isPackaged: false } }));

const { WORKFLOW_AGENT_VARIABLE_NAMES } = await import('../../src/main/workflows/workflow-agent-prompt');
const { templateVarsFor, TEMPLATE_VARIABLE_PATTERN } = await import('../../src/shared/templates/task-template-vars');
const { DEFAULT_WORKFLOW_AGENT_PROMPT, workflowAgentPromptTemplate } = await import('../../src/shared/workflows/workflow-agent-prompt');
const { WORKFLOW_ROUTE_RULE } = await import('../../src/shared/workflows/workflow-route-rule');
const { registerWorkflowTools } = await import('../../src/main/agent/mcp-http/workflow-tools');

import type { z } from 'zod/v4';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { RequestResolver } from '../../src/main/agent/mcp-http/project-resolver';

describe('workflow agent first message', () => {
  it('fills every variable the workflow context offers, and only those', () => {
    const offered = templateVarsFor('workflow').map((info) => info.name).sort();
    expect([...WORKFLOW_AGENT_VARIABLE_NAMES].sort()).toEqual(offered);
  });

  it('uses only variables the workflow context offers in its default text', () => {
    const offered = new Set(templateVarsFor('workflow').map((info) => info.name as string));
    const used = [...DEFAULT_WORKFLOW_AGENT_PROMPT.matchAll(TEMPLATE_VARIABLE_PATTERN)].map((match) => match[1]);
    expect(used.length).toBeGreaterThan(0);
    for (const name of used) expect(offered).toContain(name);
  });

  // The planner routes by what each column is for. If these instructions go,
  // the agent stops skipping Planning/Design for tasks that do not need them
  // and stops sending a person's gate to tasks with no sign-off.
  it('routes by column purpose and treats a person-only column as a stop', () => {
    const text = DEFAULT_WORKFLOW_AGENT_PROMPT.replace(/\s+/g, ' ');
    expect(text).toContain("Choose each route from the columns' purposes");
    expect(text).toMatch(/only a person moves a card out of stops the task there until the user moves it/);
  });

  // #1375: a task's own agent that plans over MCP never gets this prompt, only
  // the tools' field text. If the two drift, that agent routes by the old
  // "never skip without asking" text and sends work through a column its
  // purpose says is not for it.
  it('gives the MCP skip fields the routing rule the planner reads', () => {
    expect(DEFAULT_WORKFLOW_AGENT_PROMPT).toContain(WORKFLOW_ROUTE_RULE);
    const schemas = new Map<string, z.ZodObject>();
    const server = {
      registerTool: (name: string, config: { inputSchema: z.ZodObject }) => { schemas.set(name, config.inputSchema); },
    } as unknown as McpServer;
    registerWorkflowTools(server, {} as RequestResolver);

    const saveTasks = schemas.get('kangentic_save_workflow')!.shape.tasks as z.ZodArray<z.ZodObject>;
    const skipDescriptions = [
      saveTasks.element.shape.skip.description,
      schemas.get('kangentic_add_workflow_task')!.shape.skip.description,
    ];
    for (const description of skipDescriptions) {
      expect(description).toContain(WORKFLOW_ROUTE_RULE);
      expect(description).toContain('kangentic_list_columns');
      expect(description).not.toContain('without asking');
    }
  });

  // Read-only launch is an enhancement an adapter adds where it can enforce it
  // (`supportsReadOnlyLaunch`). Every agent launched without those tools is
  // held to the plan only by this paragraph, and it runs in the user's own
  // checkout, so dropping it from the default leaves those agents free to edit
  // files while they plan.
  it('asks the agent to leave files and the repository as they are', () => {
    expect(DEFAULT_WORKFLOW_AGENT_PROMPT).toContain('leave every file and the repository as they are');
    expect(DEFAULT_WORKFLOW_AGENT_PROMPT).toContain('This is the user\'s own checkout');
  });

  it('falls back to the default for an unset or blank setting', () => {
    expect(workflowAgentPromptTemplate(undefined)).toBe(DEFAULT_WORKFLOW_AGENT_PROMPT);
    expect(workflowAgentPromptTemplate('   ')).toBe(DEFAULT_WORKFLOW_AGENT_PROMPT);
    expect(workflowAgentPromptTemplate('Plan {{projectName}}.')).toBe('Plan {{projectName}}.');
  });
});
