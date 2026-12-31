/**
 * The registered `kangentic_artifact_original` tool hands `artifactId` to its command (#1448).
 * The command's own cases are in `artifact-commands.test.ts`, which calls it directly. Lose the
 * argument between the two and an agent asking for one more board gets a new artifact instead.
 *
 * The same registration words each artifact tool for the caller's role (#1449), and hands the
 * role to the command, which words the answer. Lose either and a task's own agent is told to
 * draw the design its Design agent draws.
 *
 * `kangentic_artifact_picture` answers with the picture beside its words. Lose it on the way out
 * and the agent reads "It is shown below." with nothing below.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const artifactOriginal = vi.hoisted(() => vi.fn(async (_params: unknown, _context: unknown) => ({ success: true, message: 'saved' })));
const artifactSave = vi.hoisted(() => vi.fn(async (_params: unknown, _context: unknown) => ({ success: true, message: 'saved' })));
const captured = vi.hoisted(() => ({ name: 'Checkout', files: [] }));
const artifactPicture = vi.hoisted(() => vi.fn(async (_params: unknown, _context: unknown): Promise<{ success: boolean; message: string; picture?: { base64: string; mimeType: string } }> => (
  { success: true, message: 'Saved the picture.' }
)));
const artifactKit = vi.hoisted(() => vi.fn(async (_params: unknown, _context: unknown) => ({ success: true, message: 'captured' })));
const artifactNotes = vi.hoisted(() => vi.fn(async (_params: unknown, _context: unknown) => ({ success: true, message: 'relayed' })));
const kitFromPane = vi.hoisted(() => vi.fn(async (_request: unknown, _selectors: readonly string[]) => (
  { ok: true, data: { url: 'http://localhost:3000/', kit: { sheets: [], page: '', fragments: [], assets: new Map() } } }
)));
const originalFromPane = vi.hoisted(() => vi.fn(async (_request: unknown) => ({ ok: true, data: captured })));
const designGuide = vi.hoisted(() => vi.fn(async (_params: unknown, _context: unknown) => ({ success: true, message: 'changed' })));
vi.mock('../../src/main/agent/commands', () => ({ commandHandlers: { artifact_original: artifactOriginal, artifact_save: artifactSave, artifact_picture: artifactPicture, artifact_kit: artifactKit, artifact_notes: artifactNotes, design_guide: designGuide } }));
vi.mock('../../src/main/artifacts/local/pane-original', () => ({ originalFromPane, kitFromPane }));

import { registerArtifactTools } from '../../src/main/agent/mcp-http/artifact-tools';
import type { RequestResolver } from '../../src/main/agent/mcp-http/project-resolver';
import { DESIGN_SEND, type DesignRole } from '../../src/main/artifacts/design-roles';
import { MAX_KIT_FRAGMENTS } from '../../src/main/artifacts/local/page-serializer';

interface RegisteredTool {
  description: string;
  /** The SDK parses a call's arguments with this, which drops any it does not name. */
  inputSchema: { parse: (args: unknown) => unknown };
  callback: (args: unknown) => Promise<unknown>;
  _meta?: Record<string, unknown>;
}

/** The artifact tools as one caller's connection registers them. */
function registeredFor(designRole?: DesignRole): Map<string, RegisteredTool> {
  const tools = new Map<string, RegisteredTool>();
  const server = {
    registerTool: (name: string, config: Pick<RegisteredTool, 'inputSchema' | 'description' | '_meta'>, callback: RegisteredTool['callback']) => {
      tools.set(name, { description: config.description, inputSchema: config.inputSchema, callback, _meta: config._meta });
    },
  };
  const resolver = {
    resolveProject: () => ({ context: {}, projectId: 'project-1', projectName: 'Demo', isDefault: true }),
  } as unknown as RequestResolver;
  const pane = { projectId: 'project-1', browserOwner: 'task-1', getAutomationConfig: () => ({}) as never };
  if (designRole) registerArtifactTools(server as never, resolver, 'task-1', 'session-1', pane, designRole);
  else registerArtifactTools(server as never, resolver, 'task-1', 'session-1', pane);
  return tools;
}

function toolOf(tools: Map<string, RegisteredTool>, name: string): RegisteredTool {
  const tool = tools.get(name);
  if (!tool) throw new Error(`${name} was not registered`);
  return tool;
}

beforeEach(() => {
  artifactOriginal.mockClear();
  artifactSave.mockClear();
  artifactKit.mockClear();
  kitFromPane.mockClear();
});

describe('the kangentic_artifact_kit tool', () => {
  const callWith = async (fragments: Record<string, string>) => {
    const tool = toolOf(registeredFor('drawer'), 'kangentic_artifact_kit');
    return tool.callback(tool.inputSchema.parse({ fragments }));
  };

  it('reads the pane with the picks in order and hands the capture to the command', async () => {
    await callWith({ 'task-card': '.card', 'column-header': '.column header' });

    expect(kitFromPane).toHaveBeenCalledTimes(1);
    expect(kitFromPane.mock.calls[0][1]).toEqual(['.card', '.column header']);
    const [params, context] = artifactKit.mock.calls[0];
    expect(params).toMatchObject({ picks: [{ name: 'task-card', selector: '.card' }, { name: 'column-header', selector: '.column header' }] });
    expect(context).toMatchObject({ callerTaskId: 'task-1', capturedKit: { ok: true, url: 'http://localhost:3000/' } });
  });

  it.each([
    ['a path', { '../x': 'a' }],
    ['a space and a capital', { 'A b': 'a' }],
    ['a Windows device name', { con: 'a' }],
  ])('refuses a fragment named with %s before it reads the pane', async (_label, fragments) => {
    const answer = await callWith(fragments) as { isError?: boolean; content: Array<{ text: string }> };

    expect(answer.isError).toBe(true);
    expect(answer.content[0].text).toContain('is not a fragment name');
    expect(kitFromPane).not.toHaveBeenCalled();
    expect(artifactKit).not.toHaveBeenCalled();
  });

  it('refuses more fragments than a capture may take, before it reads the pane', async () => {
    const answer = await callWith(Object.fromEntries(Array.from({ length: MAX_KIT_FRAGMENTS + 1 }, (_unused, index) => [`part-${index}`, '.x']))) as { isError?: boolean; content: Array<{ text: string }> };

    expect(answer.isError).toBe(true);
    expect(answer.content[0].text).toContain(`Name at most ${MAX_KIT_FRAGMENTS} fragments`);
    expect(kitFromPane).not.toHaveBeenCalled();
    expect(artifactKit).not.toHaveBeenCalled();
  });

  it('hands the command the pane\'s own refusal when the page cannot be read', async () => {
    kitFromPane.mockResolvedValueOnce({ ok: false, error: { detail: 'The Browser pane shows no web page.' } } as never);
    await callWith({});
    expect(artifactKit.mock.calls[0][1]).toMatchObject({ capturedKit: { ok: false, detail: 'The Browser pane shows no web page.' } });
  });
});

describe('the kangentic_artifact_original tool', () => {
  it('passes artifactId to the command, with the page it read from the Browser pane', async () => {
    const tool = toolOf(registeredFor(), 'kangentic_artifact_original');

    await tool.callback(tool.inputSchema.parse({ artifactId: 'abcdefghijkl', name: 'Checkout page' }));

    expect(artifactOriginal).toHaveBeenCalledTimes(1);
    const [params, context] = artifactOriginal.mock.calls[0];
    expect(params).toMatchObject({ artifactId: 'abcdefghijkl', name: 'Checkout page' });
    expect(context).toMatchObject({ callerTaskId: 'task-1', capturedOriginal: captured });
  });
});

// #1517: a capture that opened the hidden page says so to the agent. The note is about this answer only.
describe('the note of a capture that opened the page itself', () => {
  const NOTE = 'No page was open, so this tool opened one.';

  interface ToolAnswer {
    isError?: boolean;
    content: Array<{ type: string; text: string }>;
  }

  const CAPTURE_TOOLS = [
    {
      toolName: 'kangentic_artifact_original',
      args: { name: 'Checkout page' },
      command: artifactOriginal,
      contextKey: 'capturedOriginal',
      captureOnce: () => originalFromPane.mockResolvedValueOnce({ ok: true, data: { ...captured, captureNote: NOTE } }),
    },
    {
      toolName: 'kangentic_artifact_kit',
      args: { fragments: {} },
      command: artifactKit,
      contextKey: 'capturedKit',
      captureOnce: () => kitFromPane.mockResolvedValueOnce({ ok: true, data: { url: 'http://localhost:3000/', kit: { sheets: [], page: '', fragments: [], assets: new Map() }, captureNote: NOTE } } as never),
    },
  ];

  const call = async (toolName: string, args: unknown): Promise<ToolAnswer> => {
    const tool = toolOf(registeredFor('drawer'), toolName);
    return await tool.callback(tool.inputSchema.parse(args)) as ToolAnswer;
  };

  it.each(CAPTURE_TOOLS)('is added to what $toolName answers, and never reaches the command', async ({ toolName, args, command, contextKey, captureOnce }) => {
    captureOnce();

    const answer = await call(toolName, args);

    expect(answer.content[0].text).toContain(NOTE);
    const context = command.mock.calls[0][1] as Record<string, object>;
    expect(context[contextKey]).toBeDefined();
    expect(context[contextKey]).not.toHaveProperty('captureNote');
  });

  it.each(CAPTURE_TOOLS)('is left off a refusal from $toolName, whose capture kept nothing', async ({ toolName, args, command, captureOnce }) => {
    captureOnce();
    command.mockResolvedValueOnce({ success: false, error: 'No such artifact.' } as never);

    const answer = await call(toolName, args);

    expect(answer.isError).toBe(true);
    expect(answer.content).toEqual([{ type: 'text', text: 'No such artifact.' }]);
  });
});

// #1495: the task's agent relays the owner's notes on a version; lose an argument and the Design agent hears the wrong version or nothing.
describe('the kangentic_artifact_notes tool', () => {
  it('hands the artifact, version, notes and task to the command, with the caller and its role', async () => {
    artifactNotes.mockClear();
    const tool = toolOf(registeredFor('task_agent'), 'kangentic_artifact_notes');

    await tool.callback(tool.inputSchema.parse({ artifactId: 'abcdefghijkl', version: 2, notes: 'Option B, with larger type', taskId: 'task-9' }));

    expect(artifactNotes).toHaveBeenCalledTimes(1);
    const [params, context] = artifactNotes.mock.calls[0];
    expect(params).toMatchObject({ artifactId: 'abcdefghijkl', version: 2, notes: 'Option B, with larger type', taskId: 'task-9' });
    expect(context).toMatchObject({ designRole: 'task_agent', callerTaskId: 'task-1', callerSessionId: 'session-1' });
  });
});

// #1510: lose guideVersion on the way in and every change to the guide is refused as made from an old copy.
describe('the kangentic_design_guide tool', () => {
  it('hands the command the note and the guide version with the change, and the caller\'s role', async () => {
    const tool = toolOf(registeredFor('drawer'), 'kangentic_design_guide');
    const change = { action: 'replace', rule: 'Put the recommended option first.', target: 'Recommended goes', summary: 'Recommended first', noteId: '1a2b3c4d', guideVersion: '9f8e7d6c' };

    await tool.callback(tool.inputSchema.parse(change));

    expect(designGuide).toHaveBeenCalledTimes(1);
    const [params, context] = designGuide.mock.calls[0];
    expect(params).toEqual(change);
    expect(context).toMatchObject({ designRole: 'drawer', callerTaskId: 'task-1', callerSessionId: 'session-1' });
  });
});

describe('the kangentic_artifact_picture tool', () => {
  const picture = () => {
    const tool = toolOf(registeredFor('drawer'), 'kangentic_artifact_picture');
    return tool.callback(tool.inputSchema.parse({ artifactId: 'abcdefghijkl' }));
  };

  it('shows the picture after the words, when the command drew one to show', async () => {
    artifactPicture.mockResolvedValueOnce({ success: true, message: 'Saved the picture. It is shown below.', picture: { base64: 'aGVsbG8=', mimeType: 'image/png' } });

    expect(await picture()).toEqual({
      content: [
        { type: 'text', text: 'Saved the picture. It is shown below.' },
        { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
      ],
    });
  });

  it('answers in words alone when there is none to show', async () => {
    expect(await picture()).toEqual({ content: [{ type: 'text', text: 'Saved the picture.' }] });
  });

  // #1508: drop `steps` on the way in and a motion check silently answers with one plain picture.
  it('passes steps to the command, a malformed one too, so the command names it by its number', async () => {
    artifactPicture.mockClear();
    const tool = toolOf(registeredFor('drawer'), 'kangentic_artifact_picture');
    const steps = [{ picture: 'rest' }, 'click'];

    await tool.callback(tool.inputSchema.parse({ artifactId: 'abcdefghijkl', steps }));

    expect(artifactPicture).toHaveBeenCalledTimes(1);
    expect(artifactPicture.mock.calls[0][0]).toMatchObject({ artifactId: 'abcdefghijkl', steps });
  });
});

describe('the tools a Design agent has from the start', () => {
  const loadedFor = (role?: DesignRole) => [...registeredFor(role)].filter(([, tool]) => tool._meta?.['anthropic/alwaysLoad'] === true).map(([name]) => name);

  it('are the ones it draws with, and no other agent pays their context', () => {
    expect(loadedFor('drawer')).toEqual(['kangentic_artifact_save', 'kangentic_artifact_kit', 'kangentic_artifact_read', 'kangentic_artifact_picture', 'kangentic_design_guide']);
    expect(loadedFor('task_agent')).toEqual([]);
    expect(loadedFor()).toEqual([]);
  });

  it('are described within the 4,096 characters Claude Code keeps of one it loads up front', () => {
    const tools = registeredFor('drawer');
    for (const name of loadedFor('drawer')) expect(tools.get(name)?.description.length, name).toBeLessThan(4096);
  });
});

describe('the artifact tools, worded for who draws a design', () => {
  /** The four a design is made or changed with. The rest read the same to every caller. */
  const DRAWING_TOOLS = ['kangentic_artifact_save', 'kangentic_artifact_original', 'kangentic_artifact_list', 'kangentic_artifact_read'];

  it('send a task\'s own agent to its Design agent, on each tool a design is made or changed with', () => {
    const tools = registeredFor('task_agent');
    for (const name of DRAWING_TOOLS) expect(toolOf(tools, name).description, name).toContain(DESIGN_SEND);
    // It is told what the save is for in its hands before what it is not for.
    const save = toolOf(tools, 'kangentic_artifact_save').description;
    expect(save.indexOf('Save your own work')).toBe(0);
    expect(save).not.toContain('canvas.json');
    // A read never tells it to copy a canvas and save the copy.
    expect(toolOf(tools, 'kangentic_artifact_read').description).not.toContain('copy them to change them');
  });

  // #1501: a Command Terminal reads the task's own agent as the way to a design, never the Design agent.
  it('send a session outside the task to the task\'s own agent, on each tool a design is made or changed with', () => {
    const tools = registeredFor('outside');
    for (const name of DRAWING_TOOLS) {
      expect(toolOf(tools, name).description, name).toContain('agent: "task"');
      expect(toolOf(tools, name).description, name).not.toContain(DESIGN_SEND);
    }
    expect(toolOf(tools, 'kangentic_artifact_save').description.indexOf('Save your own work')).toBe(0);
    expect(toolOf(tools, 'kangentic_artifact_read').description).not.toContain('copy them to change them');
  });

  it.each(['drawer', 'unset'] as const)('leave a %s caller the tools it draws with, as they read before', (designRole) => {
    const forRole = registeredFor(designRole);
    const asBefore = registeredFor();
    expect(forRole.size).toBe(asBefore.size);
    for (const [name, tool] of forRole) {
      expect(tool.description, name).toBe(toolOf(asBefore, name).description);
      expect(tool.description, name).not.toContain('Design agent');
    }
    expect(toolOf(forRole, 'kangentic_artifact_save').description).toContain('canvas.json');
  });

  it('register the same tools for every role, since none is refused to a task\'s own agent', () => {
    expect([...registeredFor('task_agent').keys()]).toEqual([...registeredFor('drawer').keys()]);
  });

  it('hand the role to the command, which words the answer', async () => {
    const save = toolOf(registeredFor('task_agent'), 'kangentic_artifact_save');
    await save.callback(save.inputSchema.parse({ path: '/mock/report.html', name: 'Test run' }));
    expect(artifactSave.mock.calls[0][1]).toMatchObject({ designRole: 'task_agent', callerTaskId: 'task-1' });

    const original = toolOf(registeredFor('drawer'), 'kangentic_artifact_original');
    await original.callback(original.inputSchema.parse({ name: 'Checkout page' }));
    expect(artifactOriginal.mock.calls[0][1]).toMatchObject({ designRole: 'drawer' });
  });
});
