/**
 * The three reasons a column's first message keeps the Condition it has, as the
 * board config apply words them (`firstMessageConditionWarning`, private to
 * apply-config.ts, driven here through `applyBoardConfigToDb`).
 *
 * A teammate's hand-edited `kangentic.json` with a first-message filter this build
 * cannot read must keep the column's current Condition and say why: the banner
 * (UI language) and the MCP register reply (English) both carry the sentence. Each
 * problem kind has its own sentence, and unknown priorities are quoted and comma
 * joined so a user can find the typo.
 *
 * Real better-sqlite3 (the pattern of board-config-automations-roundtrip.test.ts).
 * Red-green: collapse two kinds onto one sentence, or drop the quoting or the
 * join, and a case below fails.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type DatabaseType from 'better-sqlite3';
import type { BoardConfig } from '../../src/shared/types';

const harness = vi.hoisted(() => ({ db: null as unknown }));
vi.mock('../../src/main/db/database', () => ({
  getProjectDb: () => harness.db,
}));

const { runProjectMigrations } = await import('../../src/main/db/migrations/project-schema');
const { buildBoardConfigFromDb } = await import('../../src/main/config/board-config/build-config');
const { applyBoardConfigToDb } = await import('../../src/main/config/board-config/apply-config');
const { importBoardColumns } = await import('../../src/main/config/board-config/import-columns');

import { openTestDatabase } from './helpers/test-database';
import { BOARD_FILTER_SHAPE } from '../../src/shared/automations/automation-filter';
import { translateText } from '../../src/main/i18n/main-i18n';
import { PSEUDO_MARKER, activatePseudoLocale, restoreEnglishLocale } from './helpers/pseudo-locale';

const KEPT = "Kept the column's current first message Condition.";

describe('first message Condition warnings from a config apply', () => {
  const openDatabases: DatabaseType.Database[] = [];

  afterEach(() => {
    harness.db = null;
    restoreEnglishLocale();
    for (const database of openDatabases.splice(0)) database.close();
  });

  /** The board's own export with the Executing column's first message replaced. */
  function configWithFirstMessage(firstMessage: unknown): BoardConfig {
    const database = openTestDatabase();
    openDatabases.push(database);
    database.exec('PRAGMA foreign_keys = ON');
    runProjectMigrations(database);
    harness.db = database;
    const config = buildBoardConfigFromDb({ projectId: 'p1', existingTeamConfig: null, fingerprint: 'test' });
    const executing = config.columns.find((column) => column.name === 'Executing');
    if (!executing) throw new Error('The seeded board has no Executing column');
    executing.automations = { ...(executing.automations ?? {}), firstMessage } as unknown as typeof executing.automations;
    return config;
  }

  function warningsFor(firstMessage: unknown, translate?: typeof translateText): string[] {
    const config = configWithFirstMessage(firstMessage);
    const result = translate ? applyBoardConfigToDb('p1', config, { translate }) : applyBoardConfigToDb('p1', config);
    return result.warnings.filter((warning) => warning.includes('its first message has'));
  }

  it('says a filter of the wrong shape is not the shape a file takes, and names the shape', () => {
    expect(warningsFor({ filter: 'urgent' })).toEqual([
      `In "Executing", its first message has a filter that is not ${BOARD_FILTER_SHAPE}. ${KEPT}`,
    ]);
  });

  it('quotes each unknown priority and joins them with commas', () => {
    expect(warningsFor({ filter: { priorities: ['Bogus', 'Nope'] } })).toEqual([
      `In "Executing", its first message has a filter priority "Bogus", "Nope" that is not one of this project's priority levels. ${KEPT}`,
    ]);
  });

  it('quotes a single unknown priority with no comma', () => {
    expect(warningsFor({ filter: { priorities: ['Bogus'] } })).toEqual([
      `In "Executing", its first message has a filter priority "Bogus" that is not one of this project's priority levels. ${KEPT}`,
    ]);
  });

  it('says a Condition that is not text is not text', () => {
    expect(warningsFor({ condition: 42 })).toEqual([
      `In "Executing", its first message has a condition that is not text. ${KEPT}`,
    ]);
  });

  it('starts a column new to the board with its message off, since no Condition holds it back', () => {
    const firstMessage = { filter: { priorities: ['Bogus'] } };
    const config = configWithFirstMessage(firstMessage);
    config.columns.splice(-1, 0, { id: 'ship', name: 'Ship', automations: { firstMessage } } as unknown as BoardConfig['columns'][number]);
    const database = harness.db as DatabaseType.Database;
    const enabledByName = () => Object.fromEntries((database.prepare("SELECT name, first_message_enabled FROM swimlanes WHERE name IN ('Executing', 'Ship')")
      .all() as Array<{ name: string; first_message_enabled: number }>).map((row) => [row.name, row.first_message_enabled]));
    applyBoardConfigToDb('p1', config);
    expect(enabledByName()).toEqual({ Executing: 1, Ship: 0 });

    const [{ id: boardId }] = database.prepare('SELECT id FROM boards').all() as Array<{ id: string }>;
    const notes = importBoardColumns('p1', boardId, [{ id: 'copied', name: 'Copied', automations: { firstMessage } } as unknown as BoardConfig['columns'][number]]);
    expect(notes).toEqual(['The first message of "Copied" is off on the copy, because this project cannot read its Condition.']);
    expect(database.prepare("SELECT first_message_enabled FROM swimlanes WHERE id = 'copied'").get()).toEqual({ first_message_enabled: 0 });
  });

  it('warns about nothing when the first message reads cleanly', () => {
    expect(warningsFor({ condition: 'The review is clean' })).toEqual([]);
  });

  it('words each warning in the translator the caller passes', async () => {
    await activatePseudoLocale();

    const warnings = warningsFor({ condition: 42 }, translateText);

    expect(warnings).toHaveLength(1);
    expect(warnings[0].startsWith(PSEUDO_MARKER)).toBe(true);
    expect(warnings[0]).toContain('its first message has a condition that is not text.');
  });
});
