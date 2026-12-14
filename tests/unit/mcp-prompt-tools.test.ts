/**
 * The saved prompt tools' handlers, over a context that keeps the two prompt
 * lists in memory as the board files would hold them. The rules run for real
 * (`applyBoardPromptChange`). What an agent loses if these go: a prompt saved
 * under a name that already exists, a prompt saved in the wrong file, a deleted
 * starter that cannot come back, an icon the menu cannot draw, or a refusal that
 * does not say how to recover.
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
  applyBoardPromptChange,
  DEFAULT_BOARD_PROMPT_ICON,
  PROMPT_STARTERS,
  resolveBoardPrompts,
  starterPromptId,
  type BoardPromptChange,
  type BoardPromptFiles,
} from '../../src/shared/board/board-prompts';
import { englishText } from '../../src/shared/i18n/english';
import { RefusalError } from '../../src/shared/error-reporting/refusal';

interface PromptStore {
  context: CommandContext;
  saved: () => BoardPromptFiles;
  prompts: () => ReturnType<typeof resolveBoardPrompts>;
  writes: () => number;
}

function promptStore(options: { initial?: BoardPromptFiles; throwOnWrite?: boolean } = {}): PromptStore {
  let files: BoardPromptFiles = options.initial ?? { team: [], local: [] };
  let writeCount = 0;
  const context = {
    getBoardPromptFiles: () => files,
    applyBoardPromptChange: (change: BoardPromptChange) => {
      const result = applyBoardPromptChange(files, change, englishText);
      if (!result.ok) return result;
      if (options.throwOnWrite) throw new RefusalError('kangentic.json was written by a newer Kangentic.');
      writeCount++;
      files = result.files;
      return result;
    },
  } as unknown as CommandContext;
  return { context, saved: () => files, prompts: () => resolveBoardPrompts(files, englishText), writes: () => writeCount };
}

async function run(response: CommandResponse | Promise<CommandResponse>): Promise<CommandResponse> {
  return response;
}

const STARTER_NAMES = PROMPT_STARTERS.map((starter) => englishText(starter.name));

describe('kangentic prompt tools', () => {
  it('saves a new prompt last, Team by default, with the default icon', async () => {
    const store = promptStore();
    const response = await run(handleCreatePrompt({ name: 'Review this PR', message: 'Review the open PR.\r\nList blockers.' }, store.context));
    expect(response.success).toBe(true);
    const prompts = store.prompts();
    expect(prompts.map((prompt) => prompt.name)).toEqual([...STARTER_NAMES, 'Review this PR']);
    expect(prompts[4]).toMatchObject({ icon: DEFAULT_BOARD_PROMPT_ICON, body: 'Review the open PR.\nList blockers.', tag: 'team', file: 'team' });
    expect(response.message).toContain('position 5 of 5');
    expect(response.message).toContain('team prompt');
    expect(store.saved().local).toEqual([]);
  });

  it('saves a personal prompt in the Personal file', async () => {
    const store = promptStore();
    const response = await run(handleCreatePrompt({ name: 'Mine', message: 'only me', scope: 'personal' }, store.context));
    expect(response.success).toBe(true);
    expect(store.saved().team).toEqual([]);
    expect(store.saved().local).toHaveLength(1);
    expect(store.prompts().at(-1)).toMatchObject({ name: 'Mine', tag: 'personal' });
    expect((response.data as { scope: string }).scope).toBe('personal');
  });

  it('refuses a scope that is neither team nor personal and saves nothing', async () => {
    const store = promptStore();
    const response = await run(handleCreatePrompt({ name: 'Mine', message: 'x', scope: 'everyone' }, store.context));
    expect(response.success).toBe(false);
    expect(response.error).toContain('"team"');
    expect(response.error).toContain('"personal"');
    expect(store.writes()).toBe(0);
  });

  it('places a prompt at a 1-based position', async () => {
    const store = promptStore();
    await run(handleCreatePrompt({ name: 'First', message: 'one', position: 1, icon: 'rocket' }, store.context));
    expect(store.prompts().map((prompt) => prompt.name)).toEqual(['First', ...STARTER_NAMES]);
  });

  it('refuses a duplicate name with the existing id, case-insensitively, a starter included', async () => {
    const store = promptStore();
    const created = await run(handleCreatePrompt({ name: 'Ship it', message: 'go' }, store.context));
    const id = (created.data as { id: string }).id;
    const clash = await run(handleCreatePrompt({ name: 'ship IT', message: 'again' }, store.context));
    expect(clash.success).toBe(false);
    expect(clash.error).toContain(id);
    expect(clash.error).toContain('kangentic_update_prompt');
    const starterClash = await run(handleCreatePrompt({ name: 'review MY board', message: 'again' }, store.context));
    expect(starterClash.success).toBe(false);
    expect(starterClash.error).toContain(starterPromptId('review-board'));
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

  it('changes a starter on update, writing only what differs, and the tool names the scope it is now', async () => {
    const store = promptStore();
    const updated = await run(handleUpdatePrompt({ prompt: 'review my board', icon: 'map' }, store.context));
    expect(updated.success).toBe(true);
    expect(store.saved().team).toEqual([{ starter: 'review-board', icon: 'map' }]);
    expect(store.prompts().find((prompt) => prompt.starterId === 'review-board')).toMatchObject({ icon: 'map', tag: 'team' });
    expect(updated.message).toContain('now team');
  });

  it('moves a prompt between files with scope on update', async () => {
    const store = promptStore();
    const created = await run(handleCreatePrompt({ name: 'Draft', message: 'old' }, store.context));
    const id = (created.data as { id: string }).id;
    const moved = await run(handleUpdatePrompt({ prompt: 'Draft', scope: 'personal' }, store.context));
    expect(moved.success).toBe(true);
    expect(store.saved().team).toEqual([]);
    expect(store.saved().local.map((entry) => ('id' in entry ? entry.id : null))).toEqual([id]);
    expect((moved.data as { scope: string }).scope).toBe('personal');
  });

  it('updates and deletes an own prompt by name, and names the list on a miss', async () => {
    const store = promptStore();
    await run(handleCreatePrompt({ name: 'Draft', message: 'old' }, store.context));
    expect((await run(handleUpdatePrompt({ prompt: 'draft', message: 'new', position: 1 }, store.context))).success).toBe(true);
    expect(store.prompts()[0]).toMatchObject({ name: 'Draft', body: 'new' });

    expect((await run(handleDeletePrompt({ prompt: 'Draft' }, store.context))).success).toBe(true);
    const miss = await run(handleDeletePrompt({ prompt: 'Draft' }, store.context));
    expect(miss.success).toBe(false);
    expect(miss.error).toContain('"Review my board"');
  });

  it('deletes a starter and says Settings > Prompts > Presets puts it back', async () => {
    const store = promptStore();
    const deleted = await run(handleDeletePrompt({ prompt: starterPromptId('right-size-models') }, store.context));
    expect(deleted.success).toBe(true);
    expect(deleted.message).toContain('Presets');
    expect(store.prompts().map((prompt) => prompt.name)).not.toContain('Right-size models');
    expect(store.saved().team).toEqual([{ starter: 'right-size-models', removed: true }]);

    // An own prompt's delete carries no such note.
    await run(handleCreatePrompt({ name: 'Draft', message: 'x' }, store.context));
    const own = await run(handleDeletePrompt({ prompt: 'Draft' }, store.context));
    expect(own.message).not.toContain('Presets');
  });

  it('refuses an update that changes nothing', async () => {
    const store = promptStore();
    const response = await run(handleUpdatePrompt({ prompt: 'Review my board' }, store.context));
    expect(response.success).toBe(false);
    expect(store.writes()).toBe(0);
  });

  it('reports a board file that cannot be written as a refusal with its reason', async () => {
    const store = promptStore({ throwOnWrite: true });
    const response = await run(handleCreatePrompt({ name: 'Lost', message: 'x' }, store.context));
    expect(response.success).toBe(false);
    expect(response.error).toContain('could not be saved');
    expect(response.error).toContain('newer Kangentic');
  });

  it('answers that prompts are unavailable from a caller with no prompt store', async () => {
    const response = await run(handleListPrompts({}, {} as CommandContext));
    expect(response.success).toBe(false);
    expect(response.error).toContain('cannot be read or changed');
  });

  it('lists every prompt in order with its scope and message', async () => {
    const store = promptStore();
    await run(handleCreatePrompt({ name: 'Second', message: 'two', scope: 'personal' }, store.context));
    const listed = await run(handleListPrompts({}, store.context));
    const rows = listed.data as Array<{ position: number; name: string; scope: string; message: string }>;
    expect(rows.map((row) => [row.position, row.name, row.scope])).toEqual([
      [1, STARTER_NAMES[0], 'built-in'],
      [2, STARTER_NAMES[1], 'built-in'],
      [3, STARTER_NAMES[2], 'built-in'],
      [4, STARTER_NAMES[3], 'built-in'],
      [5, 'Second', 'personal'],
    ]);
    expect(rows[4].message).toBe('two');
    expect(rows[0].message).toBe(englishText(PROMPT_STARTERS[0].message));
  });
});
