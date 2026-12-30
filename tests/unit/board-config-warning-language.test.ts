/**
 * The language a board config apply words its warnings in.
 *
 * The board's banner reads `applyConfig`'s warnings in the UI language, while the
 * MCP register-project reply and `applyConfigFromContent` (its host path) are read
 * by an agent and stay English. All of them share one method body, so a default
 * flipped to `englishText` would leave the banner English in every translated
 * session, and a default left on the UI translator would hand an agent a
 * translated sentence. Under a pseudo language (`helpers/pseudo-locale.ts`) the two
 * readers differ, so each is told apart here.
 *
 * Red-green: change `translate: TextTranslator = translateText` in `applyConfig`
 * to `englishText` and the banner tests fail; change the `englishText` passed in
 * `applyConfigFromContent` to `translateText` and the agent tests fail.
 *
 * The DB modules are mocked and `applyBoardConfigToDb` is stubbed (same pattern as
 * board-config-on-applied.test.ts), so no database runs.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { MessageDescriptor } from '@lingui/core';

const hoisted = vi.hoisted(() => ({
  applyBoardConfigToDb: vi.fn(),
}));

vi.mock('../../src/main/db/database', () => ({ getProjectDb: vi.fn() }));
vi.mock('../../src/main/db/repositories/swimlane-repository', () => ({
  SwimlaneRepository: class { listAll() { return []; } listHome() { return []; } },
}));
vi.mock('../../src/main/db/repositories/action-repository', () => ({
  ActionRepository: class { list() { return []; } listTransitions() { return []; } },
}));
vi.mock('../../src/main/db/repositories/automation-repository', () => ({
  AutomationRepository: class { listAll() { return []; } listForColumn() { return []; } },
}));
vi.mock('../../src/main/config/board-config/apply-config', () => ({
  applyBoardConfigToDb: (...args: unknown[]) => hoisted.applyBoardConfigToDb(...args),
}));

import { BoardConfigManager } from '../../src/main/config/board-config-manager';
import { LOCAL_FILE, TEAM_FILE } from '../../src/main/config/board-config/config-helpers';
import { AUTOMATIONS_DISABLED_REASON } from '../../src/shared/automations/automation-manifest';
import { englishText } from '../../src/shared/i18n/english';
import { translateText } from '../../src/main/i18n/main-i18n';
import { PSEUDO_MARKER, activatePseudoLocale, restoreEnglishLocale } from './helpers/pseudo-locale';

const validTeam = {
  version: 1,
  columns: [{ id: 'lane-1', name: 'To Do', role: 'todo' }],
};

const LOCAL_WARNING = 'kangentic.local.json could not be read, so its overrides were not applied.';

interface TranslateOption { translate?: (text: MessageDescriptor) => string }

let tempDir: string;

beforeEach(async () => {
  await activatePseudoLocale();
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'board-config-warning-language-'));
  fs.writeFileSync(path.join(tempDir, TEAM_FILE), JSON.stringify(validTeam));
  // A local file that is valid JSON but not an object is an unreadable local file.
  fs.writeFileSync(path.join(tempDir, LOCAL_FILE), '[]');
  hoisted.applyBoardConfigToDb.mockReset();
  hoisted.applyBoardConfigToDb.mockReturnValue({ warnings: [], applied: true });
});

afterEach(() => {
  restoreEnglishLocale();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function attachedManager(): BoardConfigManager {
  const manager = new BoardConfigManager({ ephemeral: false });
  const internals = manager as unknown as { activeProjectId: string | null; activeProjectPath: string | null };
  internals.activeProjectId = 'project-1';
  internals.activeProjectPath = tempDir;
  return manager;
}

function translatorGiven(): NonNullable<TranslateOption['translate']> {
  const options = hoisted.applyBoardConfigToDb.mock.calls[0][2] as TranslateOption;
  if (!options.translate) throw new Error('applyBoardConfigToDb was given no translate option');
  return options.translate;
}

describe('applyConfig (the board banner reads the UI language by default)', () => {
  it('words its own warning in the UI language', () => {
    const { warnings } = attachedManager().applyConfig('project-1', tempDir);

    expect(warnings).toHaveLength(1);
    expect(warnings[0].startsWith(PSEUDO_MARKER)).toBe(true);
    expect(warnings[0]).toContain(LOCAL_WARNING);
  });

  it('hands the UI translator on to the apply, so its warnings are in the UI language too', () => {
    attachedManager().applyConfig('project-1', tempDir);

    expect(translatorGiven()(AUTOMATIONS_DISABLED_REASON)).toBe(`${PSEUDO_MARKER}Automations are paused for this task.`);
  });

  it('words its warning in English, and hands English on, when a caller passes englishText', () => {
    const { warnings } = attachedManager().applyConfig('project-1', tempDir, englishText);

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).not.toContain(PSEUDO_MARKER);
    expect(warnings[0]).toContain(LOCAL_WARNING);
    expect(translatorGiven()(AUTOMATIONS_DISABLED_REASON)).toBe('Automations are paused for this task.');
  });

  it('proves the catalog was live for the UI translator', () => {
    expect(translateText(AUTOMATIONS_DISABLED_REASON)).toBe(`${PSEUDO_MARKER}Automations are paused for this task.`);
  });
});

describe('applyConfigFromContent (a remote project, read by an agent)', () => {
  it('words an unreadable team file in English', () => {
    const outcome = attachedManager().applyConfigFromContent('project-1', '[1,');

    expect(outcome.applied).toBe(false);
    expect(outcome.warnings).toHaveLength(1);
    expect(outcome.warnings[0]).not.toContain(PSEUDO_MARKER);
    expect(outcome.warnings[0]).toContain('kangentic.json could not be read, so the default columns were kept.');
  });

  it('hands English on to the apply', () => {
    attachedManager().applyConfigFromContent('project-1', JSON.stringify(validTeam));

    expect(translatorGiven()(AUTOMATIONS_DISABLED_REASON)).toBe('Automations are paused for this task.');
  });
});
