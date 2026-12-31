import type { ProjectBoard } from '../../../src/shared/types';

/** The home board's id in a test whose lanes come from a fake repository. */
export const ONE_BOARD_ID = 'board-home';

const HOME: ProjectBoard = { id: ONE_BOARD_ID, name: null, position: 0, is_home: true, created_at: '2026-01-01T00:00:00.000Z' };

/**
 * A project with one board, for a test that fakes the database. The names match
 * the real module's, so a test hands the whole module to `vi.mock`:
 * `vi.mock('.../board-repository', () => import('./helpers/one-board-mock'))`.
 */
export class BoardRepository {
  list(): ProjectBoard[] { return [HOME]; }
  home(): ProjectBoard { return HOME; }
  getById(id: string): ProjectBoard | undefined { return id === ONE_BOARD_ID ? HOME : undefined; }
  idsNeedingWrite(): string[] { return []; }
  setNeedingWrite(): void { /* nothing to note with one board */ }
  unwrittenTeamSections(): never[] { return []; }
  noteWritten(): void { /* nothing to note with one board */ }
}

export function noteColumnEdited(): void { /* nothing to note with one board */ }
