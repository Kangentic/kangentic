import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyBoardPromptChange, BUILT_IN_BOARD_PROMPT_ID, DEFAULT_BOARD_PROMPT_ICON,
  normalizeBoardPromptLibrary, resolveBoardPrompts, type BoardPrompt, type BoardPromptChange,
} from '../../src/shared/board-prompts';
import { DEFAULT_CONFIG, type AppConfig, type DeepPartial } from '../../src/shared/types';
import { useConfigStore } from '../../src/renderer/stores/config-store';

function example(id: string, body: string): BoardPrompt {
  return { id, name: 'Open the report', body, icon: DEFAULT_BOARD_PROMPT_ICON, pin: 'off' };
}

describe('Board Prompts', () => {
  it('resolves the canonical built-in in legacy projects and stores only its presentation', () => {
    const [builtIn] = resolveBoardPrompts(undefined);
    expect(builtIn).toMatchObject({ id: BUILT_IN_BOARD_PROMPT_ID, name: 'Plan a workflow', pin: 'off' });
    expect(builtIn.body).toContain('wait for my approval before saving it');
    expect(builtIn.body).toContain('Leave starting the workflow to me');

    const edited = applyBoardPromptChange({}, {
      kind: 'update', prompt: { ...builtIn, name: 'forged name', body: 'forged body', icon: 'layers', pin: 'label' },
    });
    expect(edited).toEqual({ custom: [], builtIn: { icon: 'layers', pin: 'label' } });
    expect(resolveBoardPrompts(edited)).toEqual([{ ...builtIn, icon: 'layers', pin: 'label' }]);
    expect(applyBoardPromptChange(edited, { kind: 'delete', id: builtIn.id })).toBeNull();
  });

  it('preserves exact nonblank multiline text and rejects invalid IDs, duplicate IDs and invalid text', () => {
    const body = '  Keep "quotes" and $variables.\n\nこんにちは 🌻\t\n';
    const prompt = { id: 'abc', name: '  Open the report  ', body, icon: '@invalid', pin: 'unknown' };
    expect(normalizeBoardPromptLibrary({ custom: [
      prompt,
      { ...prompt, body: 'other' },
      { ...prompt, id: '' },
      { ...prompt, id: 'blank-name', name: '    ' },
      { ...prompt, id: 'blank-body', body: '\n \t' },
      { ...prompt, id: 'unsafe-body', body: '\u001b[201~' },
      { ...prompt, id: BUILT_IN_BOARD_PROMPT_ID },
    ] })).toEqual({ custom: [example('abc', body)] });
    expect(applyBoardPromptChange({}, { kind: 'create', prompt: example('abc', '   ') })).toBeNull();
  });

  it('never reinstates a custom prompt if another edit deleted it', () => {
    const first = example('one', 'First');
    const second = example('two', 'Second');
    const remaining = applyBoardPromptChange({ custom: [first, second] }, { kind: 'delete', id: first.id });
    expect(remaining).toEqual({ custom: [second] });
    expect(applyBoardPromptChange(remaining, { kind: 'update', prompt: { ...first, pin: 'icon' } })).toBeNull();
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
      const boardPrompts = applyBoardPromptChange(current.boardPrompts, change);
      if (!boardPrompts) throw new Error('invalid test edit');
      return { boardPrompts };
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
