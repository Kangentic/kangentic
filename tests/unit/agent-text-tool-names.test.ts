/**
 * Every MCP tool an agent is told to call exists.
 *
 * The design guide once named `kangentic_artifact_capture`, a tool that was never
 * registered. An agent that read it found nothing, and wrote its own page capture
 * script instead of calling `kangentic_artifact_original`. This reads the tool
 * names out of the text Kangentic writes for agents and fails on one the server
 * does not register, so a renamed tool fails here and not in an agent's turn.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_DESIGN_GUIDE } from '../../src/shared/artifacts/design-guide';
import { DESIGN_AGENT_PROMPT, DESIGN_AGENT_REMINDER } from '../../src/main/artifacts/design-agent-prompt';
import { DESIGN_SEND, designGuideDescription } from '../../src/main/artifacts/design-roles';
import { registeredDevtoolsToolNames, registeredMcpToolNames } from './helpers/mcp-registered-tools';

const REPO_ROOT = path.resolve(__dirname, '../..');

const registered = new Set([...registeredMcpToolNames(), ...registeredDevtoolsToolNames()]);

/**
 * The tool names a text uses that no tool answers to. A name that ends in an
 * underscore is a family ("the kangentic_browser_* tools"): some tool has to
 * start with it.
 */
function unregisteredToolNames(text: string, known: ReadonlySet<string>): string[] {
  const used = new Set(Array.from(text.matchAll(/\bkangentic_[a-z0-9_]+/g), (match) => match[0]));
  return [...used]
    .filter((name) => (name.endsWith('_') ? ![...known].some((tool) => tool.startsWith(name)) : !known.has(name)))
    .sort();
}

/** Every string in a parsed JSON value, joined. */
function stringsIn(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(stringsIn).join('\n');
  if (value !== null && typeof value === 'object') return Object.values(value).map(stringsIn).join('\n');
  return '';
}

const AGENT_TEXTS: Array<{ source: string; text: string }> = [
  { source: 'DEFAULT_DESIGN_GUIDE (src/shared/artifacts/design-guide.ts)', text: DEFAULT_DESIGN_GUIDE },
  { source: 'DESIGN_AGENT_PROMPT (src/main/artifacts/design-agent-prompt.ts)', text: DESIGN_AGENT_PROMPT },
  { source: 'DESIGN_AGENT_REMINDER (src/main/artifacts/design-agent-prompt.ts)', text: DESIGN_AGENT_REMINDER },
  {
    // Read as text: building the instructions needs a project resolver and the browser registry.
    source: 'the MCP server instructions (src/main/agent/mcp-http/server-instructions.ts)',
    text: fs.readFileSync(path.join(REPO_ROOT, 'src/main/agent/mcp-http/server-instructions.ts'), 'utf-8'),
  },
  {
    // Every line that says who draws a design: the descriptions, the answers, the instructions line.
    source: 'the design role text (src/main/artifacts/design-roles.ts)',
    text: fs.readFileSync(path.join(REPO_ROOT, 'src/main/artifacts/design-roles.ts'), 'utf-8'),
  },
  {
    source: 'the board file (kangentic.json)',
    text: stringsIn(JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'kangentic.json'), 'utf-8'))),
  },
];

describe('tool names in agent-facing text', () => {
  it('finds the registered tools', () => {
    expect(registered.has('kangentic_artifact_original')).toBe(true);
    expect(registered.has('kangentic_artifact_save')).toBe(true);
  });

  it('flags a name no tool answers to, and passes a real name and a real family', () => {
    const known = new Set(['kangentic_artifact_save', 'kangentic_browser_click']);
    expect(unregisteredToolNames('capture it with kangentic_artifact_capture.', known)).toEqual(['kangentic_artifact_capture']);
    expect(unregisteredToolNames('save with kangentic_artifact_save, drive kangentic_browser_* tools', known)).toEqual([]);
    expect(unregisteredToolNames('the kangentic_shell_* tools', known)).toEqual(['kangentic_shell_']);
  });

  it('keeps the design guide tool\'s description whole: Claude Code cuts one off at 2 KB', () => {
    expect(designGuideDescription('drawer', true).length).toBeLessThan(2048);
    expect(designGuideDescription('unset', false).length).toBeLessThan(2048);
  });

  it.each(AGENT_TEXTS)('$source names only registered tools', ({ source, text }) => {
    const unknown = unregisteredToolNames(text, registered);
    expect(
      unknown,
      `${source} names a tool the MCP server does not register. Fix the name, or register the tool:\n${unknown.join('\n')}`,
    ).toEqual([]);
  });

  it('the Design column message sends the design to the Design agent, with the call every tool text names', () => {
    const board = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'kangentic.json'), 'utf-8')) as {
      columns: Array<{ name: string; automations?: Record<string, Array<{ name: string; message?: string }>> }>;
    };
    const contract = board.columns
      .find((column) => column.name === 'Design')
      ?.automations?.onEnter?.find((row) => row.name === 'Design contract');
    // The task's agent asks and the Design agent draws (#1449). The guide rides the send, so a
    // copy in this message would hand it to the agent that must not draw.
    expect(contract?.message).toContain(DESIGN_SEND);
    expect(contract?.message).not.toContain('{{design_guide}}');
  });

  it('the design guide names the tool that saves the page in the Browser pane', () => {
    expect(DEFAULT_DESIGN_GUIDE).toContain('kangentic_artifact_original');
  });
});
