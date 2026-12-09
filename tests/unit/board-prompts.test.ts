import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyBoardPromptChange, BOARD_PROMPT_MESSAGE_MAX_CHARS, BOARD_PROMPT_NAME_MAX_CHARS, BUILT_IN_BOARD_PROMPT_ID, DEFAULT_BOARD_PROMPT_ICON,
  isBuiltInBoardPromptCustomized, normalizeBoardPromptLibrary, resolveBoardPrompts,
  type BoardPrompt, type BoardPromptChange, type BoardPromptChangeResult, type BoardPromptLibrary,
} from '../../src/shared/board/board-prompts';
import { MOVE_MESSAGE_MAX_CHARS } from '../../src/main/agent/commands/move-message-limit';
import { DEFAULT_CONFIG, type AppConfig, type DeepPartial } from '../../src/shared/types';
import { useConfigStore } from '../../src/renderer/stores/config-store';

function example(id: string, body: string, name = `Prompt ${id}`): BoardPrompt {
  return { id, name, body, icon: DEFAULT_BOARD_PROMPT_ICON };
}

function libraryOf(result: BoardPromptChangeResult): BoardPromptLibrary {
  if (!result.ok) throw new Error(`refused: ${result.reason}`);
  return result.library;
}

describe('Prompts', () => {
  it('caps a message at the held message cap, so any prompt sent to an idle task can be held', () => {
    expect(BOARD_PROMPT_MESSAGE_MAX_CHARS).toBe(MOVE_MESSAGE_MAX_CHARS);
  });

  it('customizes the built-in in place, resets it, and never deletes it', () => {
    const [builtIn] = resolveBoardPrompts(undefined);
    expect(builtIn).toMatchObject({ id: BUILT_IN_BOARD_PROMPT_ID, name: 'Plan a workflow', icon: 'workflow' });
    expect(builtIn.body).toContain('wait for my approval before saving it');

    const edited = libraryOf(applyBoardPromptChange({}, {
      kind: 'update', prompt: { ...builtIn, name: 'Plan work', body: 'My own plan', icon: 'map' },
    }));
    expect(edited).toEqual({ custom: [], builtIn: { name: 'Plan work', body: 'My own plan', icon: 'map' } });
    expect(isBuiltInBoardPromptCustomized(edited)).toBe(true);
    expect(resolveBoardPrompts(edited)).toEqual([{ ...builtIn, name: 'Plan work', body: 'My own plan', icon: 'map' }]);

    expect(libraryOf(applyBoardPromptChange(edited, { kind: 'reset-built-in' }))).toEqual({ custom: [] });
    expect(applyBoardPromptChange(edited, { kind: 'delete', id: BUILT_IN_BOARD_PROMPT_ID })).toEqual({ ok: false, reason: 'built-in' });
  });

  it('keeps exact multiline text and drops invalid ids, duplicate ids, invalid text and a legacy pin', () => {
    const body = '  Keep "quotes" and $variables.\n\nこんにちは 🌻\t\n';
    const prompt = { id: 'abc', name: '  Open the report  ', body, icon: '@invalid', pin: 'label' };
    expect(normalizeBoardPromptLibrary({ custom: [
      prompt,
      { ...prompt, body: 'other' },
      { ...prompt, id: '' },
      { ...prompt, id: 'blank-name', name: '    ' },
      { ...prompt, id: 'blank-body', body: '\n \t' },
      { ...prompt, id: 'unsafe-body', body: '\u001b[201~' },
      { ...prompt, id: BUILT_IN_BOARD_PROMPT_ID },
    ] })).toEqual({ custom: [example('abc', body, 'Open the report')] });
    expect(applyBoardPromptChange({}, { kind: 'create', prompt: example('abc', '   ') })).toEqual({ ok: false, reason: 'invalid' });
  });

  it('refuses a name another prompt holds, case-insensitively, naming that prompt', () => {
    const saved = libraryOf(applyBoardPromptChange({}, { kind: 'create', prompt: example('one', 'Alpha', 'Ship it') }));
    expect(applyBoardPromptChange(saved, { kind: 'create', prompt: example('two', 'Beta', ' ship IT ') }))
      .toEqual({ ok: false, reason: 'duplicate-name', existingId: 'one' });
    expect(applyBoardPromptChange(saved, { kind: 'create', prompt: example('two', 'Beta', 'plan a workflow') }))
      .toEqual({ ok: false, reason: 'duplicate-name', existingId: BUILT_IN_BOARD_PROMPT_ID });
  });

  it('never reinstates a custom prompt if another edit deleted it', () => {
    const first = example('one', 'First');
    const second = example('two', 'Second');
    const remaining = libraryOf(applyBoardPromptChange({ custom: [first, second] }, { kind: 'delete', id: first.id }));
    expect(remaining).toEqual({ custom: [second] });
    expect(applyBoardPromptChange(remaining, { kind: 'update', prompt: { ...first, body: 'Again' } })).toEqual({ ok: false, reason: 'stale' });
  });

  it('places by 1-based position, reorders only the same set, and keeps the order through a delete', () => {
    let library = libraryOf(applyBoardPromptChange({}, { kind: 'create', prompt: example('one', 'A') }));
    library = libraryOf(applyBoardPromptChange(library, { kind: 'create', prompt: example('two', 'B'), position: 1 }));
    expect(resolveBoardPrompts(library).map(({ id }) => id)).toEqual(['two', BUILT_IN_BOARD_PROMPT_ID, 'one']);

    expect(applyBoardPromptChange(library, { kind: 'reorder', ids: ['one', 'two'] })).toEqual({ ok: false, reason: 'stale' });
    library = libraryOf(applyBoardPromptChange(library, { kind: 'reorder', ids: ['one', BUILT_IN_BOARD_PROMPT_ID, 'two'] }));
    library = libraryOf(applyBoardPromptChange(library, { kind: 'delete', id: 'one' }));
    expect(resolveBoardPrompts(library).map(({ id }) => id)).toEqual([BUILT_IN_BOARD_PROMPT_ID, 'two']);
  });
});

describe('Prompts edge cases', () => {
  it('refuses a reset while a custom prompt holds the default name, ignoring case and space, and names it', () => {
    const library = { custom: [example('taken', 'Body', '  PLAN a Workflow ')], builtIn: { name: 'Plan work' } };
    expect(applyBoardPromptChange(library, { kind: 'reset-built-in' }))
      .toEqual({ ok: false, reason: 'duplicate-name', existingId: 'taken' });
    // With the name free the same reset goes through.
    expect(libraryOf(applyBoardPromptChange({ custom: [example('free', 'Body')], builtIn: { name: 'Plan work' } }, { kind: 'reset-built-in' })))
      .toEqual({ custom: [example('free', 'Body')] });
  });

  it('puts a create last when its position is NaN or Infinity', () => {
    for (const position of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const library = libraryOf(applyBoardPromptChange({ custom: [example('one', 'A')] }, { kind: 'create', prompt: example('two', 'B'), position }));
      expect(library.order).toEqual([BUILT_IN_BOARD_PROMPT_ID, 'one', 'two']);
      expect(resolveBoardPrompts(library).map(({ id }) => id)).toEqual([BUILT_IN_BOARD_PROMPT_ID, 'one', 'two']);
    }
  });

  it('accepts a name of 80 characters and a message of 20000, and refuses one more', () => {
    const create = (name: string, body: string) => applyBoardPromptChange({}, { kind: 'create', prompt: example('edge', body, name) });
    expect(create('n'.repeat(BOARD_PROMPT_NAME_MAX_CHARS), 'Body').ok).toBe(true);
    expect(create('n'.repeat(BOARD_PROMPT_NAME_MAX_CHARS + 1), 'Body')).toEqual({ ok: false, reason: 'invalid' });
    expect(create('Name', 'b'.repeat(BOARD_PROMPT_MESSAGE_MAX_CHARS)).ok).toBe(true);
    expect(create('Name', 'b'.repeat(BOARD_PROMPT_MESSAGE_MAX_CHARS + 1))).toEqual({ ok: false, reason: 'invalid' });
    expect(BOARD_PROMPT_NAME_MAX_CHARS).toBe(80);
    expect(BOARD_PROMPT_MESSAGE_MAX_CHARS).toBe(20_000);
  });

  it('drops unknown, duplicate and non-string ids from the saved order, and omits an order left empty', () => {
    const custom = [example('a', 'A'), example('b', 'B')];
    const cleaned = normalizeBoardPromptLibrary({
      custom: [...custom, { ...example('invalid', 'Body'), name: '   ' }],
      order: ['ghost', 'a', 'a', 5, null, 'invalid', 'a', BUILT_IN_BOARD_PROMPT_ID, 'b'],
    });
    expect(cleaned.order).toEqual(['a', BUILT_IN_BOARD_PROMPT_ID, 'b']);

    const emptied = normalizeBoardPromptLibrary({ custom, order: ['ghost', 7, 'invalid'] });
    expect(emptied).not.toHaveProperty('order');
    expect(normalizeBoardPromptLibrary({ custom, order: [] })).not.toHaveProperty('order');
  });

  it('sorts a prompt the saved order does not name after the ones it does, in library order', () => {
    const custom = [example('a', 'A'), example('b', 'B')];
    // The built-in and 'a' are unnamed: they follow 'b', the built-in first as it comes first in the library.
    expect(resolveBoardPrompts({ custom, order: ['b'] }).map(({ id }) => id)).toEqual(['b', BUILT_IN_BOARD_PROMPT_ID, 'a']);
    expect(resolveBoardPrompts({ custom, order: ['b', 'a'] }).map(({ id }) => id)).toEqual(['b', 'a', BUILT_IN_BOARD_PROMPT_ID]);
    expect(resolveBoardPrompts({ custom, order: ['a'] }).map(({ id }) => id)).toEqual(['a', BUILT_IN_BOARD_PROMPT_ID, 'b']);
  });

  it('clamps a created prompt position of zero or less to first and past the end to last', () => {
    const base = { custom: [example('one', 'A'), example('two', 'B')] };
    const orderAfter = (position: number) => libraryOf(applyBoardPromptChange(base, {
      kind: 'create', prompt: example('three', 'C'), position,
    })).order;
    expect(orderAfter(0)).toEqual(['three', BUILT_IN_BOARD_PROMPT_ID, 'one', 'two']);
    expect(orderAfter(-5)).toEqual(['three', BUILT_IN_BOARD_PROMPT_ID, 'one', 'two']);
    expect(orderAfter(1.9)).toEqual(['three', BUILT_IN_BOARD_PROMPT_ID, 'one', 'two']);
    expect(orderAfter(4)).toEqual([BUILT_IN_BOARD_PROMPT_ID, 'one', 'two', 'three']);
    expect(orderAfter(99)).toEqual([BUILT_IN_BOARD_PROMPT_ID, 'one', 'two', 'three']);
  });

  it('clamps a custom update position the same way', () => {
    const base = { custom: [example('one', 'A'), example('two', 'B')] };
    const orderAfter = (position: number) => libraryOf(applyBoardPromptChange(base, {
      kind: 'update', prompt: example('one', 'A2'), position,
    })).order;
    expect(orderAfter(0)).toEqual(['one', BUILT_IN_BOARD_PROMPT_ID, 'two']);
    expect(orderAfter(-1)).toEqual(['one', BUILT_IN_BOARD_PROMPT_ID, 'two']);
    expect(orderAfter(3)).toEqual([BUILT_IN_BOARD_PROMPT_ID, 'two', 'one']);
    expect(orderAfter(99)).toEqual([BUILT_IN_BOARD_PROMPT_ID, 'two', 'one']);
  });

  it('clamps a built-in update position the same way, keeping its customization', () => {
    const [builtIn] = resolveBoardPrompts(undefined);
    const base = { custom: [example('one', 'A'), example('two', 'B')], order: ['one', 'two', BUILT_IN_BOARD_PROMPT_ID] };
    const update = (position: number) => libraryOf(applyBoardPromptChange(base, {
      kind: 'update', prompt: { ...builtIn, name: 'Plan work' }, position,
    }));
    expect(update(0).order).toEqual([BUILT_IN_BOARD_PROMPT_ID, 'one', 'two']);
    expect(update(-3).order).toEqual([BUILT_IN_BOARD_PROMPT_ID, 'one', 'two']);
    expect(update(99).order).toEqual(['one', 'two', BUILT_IN_BOARD_PROMPT_ID]);
    expect(update(0).builtIn).toEqual({ name: 'Plan work' });
  });

  it('prunes the built-in customization to what differs from the default and is valid', () => {
    const [builtIn] = resolveBoardPrompts(undefined);
    // Every field equals the default: nothing is kept, so the built-in is not customized.
    const atDefault = normalizeBoardPromptLibrary({ builtIn: { icon: builtIn.icon, name: ` ${builtIn.name} `, body: builtIn.body } });
    expect(atDefault).toEqual({ custom: [] });
    expect(isBuiltInBoardPromptCustomized({ builtIn: { icon: builtIn.icon, name: builtIn.name } })).toBe(false);
    // Every field invalid: dropped.
    expect(normalizeBoardPromptLibrary({ builtIn: { icon: '@bad', name: '   ', body: '\u001b[201~' } })).toEqual({ custom: [] });
    // A mix keeps only the valid, changed field.
    expect(normalizeBoardPromptLibrary({ builtIn: { icon: 'map', name: builtIn.name, body: '\u001b[x' } }))
      .toEqual({ custom: [], builtIn: { icon: 'map' } });
    // An update that sets the built-in back to its default leaves no customization.
    const edited = libraryOf(applyBoardPromptChange({}, { kind: 'update', prompt: { ...builtIn, name: 'Plan work' } }));
    expect(libraryOf(applyBoardPromptChange(edited, { kind: 'update', prompt: builtIn }))).toEqual({ custom: [] });
  });
});

describe('project override writes', () => {
  afterEach(() => {
    useConfigStore.setState({ projectSettingsPath: null, projectOverrides: null });
    vi.unstubAllGlobals();
  });

  it('serializes per-item changes over the latest target overrides and only publishes persisted saves', async () => {
    const firstPath = '/project-a';
    const secondPath = '/project-b';
    const first = example('one', 'Alpha');
    const second = example('two', 'Beta');
    const overrides = new Map<string, DeepPartial<AppConfig>>([[firstPath, { git: { prAutoRefresh: false } }]]);
    let persisted = true;
    const setProjectOverridesByPath = vi.fn(async (path: string, values: DeepPartial<AppConfig>) => {
      if (persisted) overrides.set(path, values);
      return { persisted };
    });
    vi.stubGlobal('window', { electronAPI: { config: {
      getProjectOverridesByPath: async (path: string) => overrides.get(path) ?? null,
      setProjectOverridesByPath,
    } } });
    useConfigStore.setState({ config: DEFAULT_CONFIG, projectSettingsPath: firstPath, projectOverrides: {} });
    const write = (projectPath: string, change: BoardPromptChange) => useConfigStore.getState().updateProjectOverride((current) => {
      return { boardPrompts: libraryOf(applyBoardPromptChange(current.boardPrompts, change)) };
    }, projectPath);

    // The panel moves to B before either of A's callbacks runs.
    const firstSave = write(firstPath, { kind: 'create', prompt: first });
    const secondSave = write(firstPath, { kind: 'create', prompt: second });
    useConfigStore.setState({ projectSettingsPath: secondPath, projectOverrides: null });
    expect(await Promise.all([firstSave, secondSave])).toEqual([{ persisted: true }, { persisted: true }]);
    expect(overrides.get(firstPath)).toEqual({ git: { prAutoRefresh: false }, boardPrompts: { custom: [first, second] } });
    expect(useConfigStore.getState().projectOverrides).toBeNull();
    expect(overrides.has(secondPath)).toBe(false);

    persisted = false;
    expect(await write(secondPath, { kind: 'create', prompt: example('three', 'Failed') })).toEqual({ persisted: false });
    expect(useConfigStore.getState().projectOverrides).toBeNull();
    expect(useConfigStore.getState().config.boardPrompts.custom).toEqual([]);
    expect(overrides.has(secondPath)).toBe(false);
  });
});
