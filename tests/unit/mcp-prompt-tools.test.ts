/**
 * The saved prompt tools' handlers, over a context that stores the library in
 * memory as `.kangentic/config.json` would. What an agent loses if these go: a
 * prompt saved under a name that already exists, a deleted built-in, an icon
 * the menu cannot draw, or a refusal that does not say how to recover.
 */
import { describe, expect, it } from 'vitest';
import {
  handleCreatePrompt,
  handleDeletePrompt,
  handleListPrompts,
  handleUpdatePrompt,
} from '../../src/main/agent/commands/prompt-commands';
import type { CommandContext, CommandResponse } from '../../src/main/agent/commands/types';
import {
  BUILT_IN_BOARD_PROMPT_ID,
  DEFAULT_BOARD_PROMPT_ICON,
  resolveBoardPrompts,
  type BoardPromptLibrary,
} from '../../src/shared/board/board-prompts';

interface PromptStore {
  context: CommandContext;
  saved: () => unknown;
  writes: () => number;
}

function promptStore(initial?: BoardPromptLibrary, persists = true): PromptStore {
  let library: unknown = initial;
  let writeCount = 0;
  const context = {
    getBoardPromptLibrary: () => library,
    setBoardPromptLibrary: (next: BoardPromptLibrary) => {
      writeCount++;
      if (persists) library = next;
      return persists;
    },
  } as unknown as CommandContext;
  return { context, saved: () => library, writes: () => writeCount };
}

async function run(response: CommandResponse | Promise<CommandResponse>): Promise<CommandResponse> {
  return response;
}

describe('kangentic prompt tools', () => {
  it('saves a new prompt last with the default icon', async () => {
    const store = promptStore();
    const response = await run(handleCreatePrompt({ name: 'Review this PR', message: 'Review the open PR.\r\nList blockers.' }, store.context));
    expect(response.success).toBe(true);
    const prompts = resolveBoardPrompts(store.saved());
    expect(prompts.map((prompt) => prompt.name)).toEqual(['Plan a workflow', 'Review this PR']);
    expect(prompts[1].icon).toBe(DEFAULT_BOARD_PROMPT_ICON);
    expect(prompts[1].body).toBe('Review the open PR.\nList blockers.');
    expect(response.message).toContain('position 2 of 2');
  });

  it('places a prompt at a 1-based position', async () => {
    const store = promptStore();
    await run(handleCreatePrompt({ name: 'First', message: 'one', position: 1, icon: 'rocket' }, store.context));
    expect(resolveBoardPrompts(store.saved()).map((prompt) => prompt.name)).toEqual(['First', 'Plan a workflow']);
  });

  it('refuses a duplicate name with the existing id, case-insensitively', async () => {
    const store = promptStore();
    const created = await run(handleCreatePrompt({ name: 'Ship it', message: 'go' }, store.context));
    const id = (created.data as { id: string }).id;
    const clash = await run(handleCreatePrompt({ name: 'ship IT', message: 'again' }, store.context));
    expect(clash.success).toBe(false);
    expect(clash.error).toContain(id);
    expect(clash.error).toContain('kangentic_update_prompt');
  });

  it('refuses an unknown icon with the closest names and saves nothing', async () => {
    const store = promptStore();
    const response = await run(handleCreatePrompt({ name: 'Launch', message: 'go', icon: 'rocketship' }, store.context));
    expect(response.success).toBe(false);
    expect(response.error).toContain('"rocket"');
    expect(store.writes()).toBe(0);
  });

  it('refuses an overlong icon name without searching for the closest names', async () => {
    const store = promptStore();
    const response = await run(handleCreatePrompt({ name: 'Launch', message: 'go', icon: 'rocket'.repeat(20000) }, store.context));
    expect(response.success).toBe(false);
    expect(response.error).toContain('at most 64 characters');
    expect(response.error).not.toContain('Closest names');
    expect(store.writes()).toBe(0);
  });

  it('customizes the built-in on update and refuses its delete', async () => {
    const store = promptStore();
    const updated = await run(handleUpdatePrompt({ prompt: 'plan a workflow', icon: 'map' }, store.context));
    expect(updated.success).toBe(true);
    const builtIn = resolveBoardPrompts(store.saved()).find((prompt) => prompt.id === BUILT_IN_BOARD_PROMPT_ID);
    expect(builtIn?.icon).toBe('map');

    const deleted = await run(handleDeletePrompt({ prompt: BUILT_IN_BOARD_PROMPT_ID }, store.context));
    expect(deleted.success).toBe(false);
    expect(deleted.error).toContain('kangentic_update_prompt');
  });

  it('updates and deletes a custom prompt by name, and names the list on a miss', async () => {
    const store = promptStore();
    await run(handleCreatePrompt({ name: 'Draft', message: 'old' }, store.context));
    expect((await run(handleUpdatePrompt({ prompt: 'draft', message: 'new', position: 1 }, store.context))).success).toBe(true);
    const prompts = resolveBoardPrompts(store.saved());
    expect(prompts[0]).toMatchObject({ name: 'Draft', body: 'new' });

    expect((await run(handleDeletePrompt({ prompt: 'Draft' }, store.context))).success).toBe(true);
    const miss = await run(handleDeletePrompt({ prompt: 'Draft' }, store.context));
    expect(miss.success).toBe(false);
    expect(miss.error).toContain('"Plan a workflow"');
  });

  it('refuses an update that changes nothing', async () => {
    const store = promptStore();
    const response = await run(handleUpdatePrompt({ prompt: 'Plan a workflow' }, store.context));
    expect(response.success).toBe(false);
    expect(store.writes()).toBe(0);
  });

  it('reports a write that did not reach disk', async () => {
    const store = promptStore(undefined, false);
    const response = await run(handleCreatePrompt({ name: 'Lost', message: 'x' }, store.context));
    expect(response.success).toBe(false);
    expect(response.error).toContain('could not be saved');
  });

  it('lists every prompt in order with its message', async () => {
    const store = promptStore();
    await run(handleCreatePrompt({ name: 'Second', message: 'two' }, store.context));
    const listed = await run(handleListPrompts({}, store.context));
    const rows = listed.data as Array<{ position: number; name: string; builtIn: boolean; message: string }>;
    expect(rows.map((row) => [row.position, row.name, row.builtIn])).toEqual([[1, 'Plan a workflow', true], [2, 'Second', false]]);
    expect(rows[1].message).toBe('two');
  });
});
