/**
 * Main-process wrapper around the shared profile-reference pruner.
 *
 * The pure function lives in `src/shared/board/board-profile-references.ts` because
 * the renderer's Column Manager needs it too (it holds its own in-memory
 * `profileDrafts`, which follow the store until the user edits them). This file
 * only adds the read-modify-write against whichever profile accessors the
 * caller has.
 */
import { pruneProfileReferencesForColumn, type DeletedColumnReference } from '../../../shared/board/board-profile-references';
import type { BoardProfile } from '../../../shared/types';
import { createChokepointReporter } from '../../analytics/handled-report';
import { BoardConfigUnreadableError } from './config-helpers';

const pruneReporter = createChokepointReporter('board_config');

/**
 * Read the board's profiles, prune a deleted column out of them, and write them
 * back only if something actually changed.
 *
 * Shared by the two main-process delete paths (the SWIMLANE_DELETE IPC handler
 * and the MCP `delete_column` handler), which reach profiles through different
 * accessors but need identical behavior.
 *
 * CALL THIS BEFORE THE kangentic.json WRITE-BACK. `buildBoardConfigFromDb`
 * carries `profiles` across from whatever is on disk, so a write-back that runs
 * first would re-serialize the stale entries this just removed.
 */
export function pruneDeletedColumnFromProfiles(
  accessors: {
    getBoardProfiles: () => BoardProfile[];
    setBoardProfiles: (profiles: BoardProfile[]) => void;
  },
  column: DeletedColumnReference & { boardColumnIds: ReadonlySet<string> },
): { removedEntries: number; clearedPlanExitTargets: number } {
  return pruneDeletedColumnsFromProfiles(accessors, [column]);
}

/** `pruneDeletedColumnFromProfiles` for every column of a deleted board, in one write. */
export function pruneDeletedColumnsFromProfiles(
  accessors: {
    getBoardProfiles: () => BoardProfile[];
    setBoardProfiles: (profiles: BoardProfile[]) => void;
  },
  columns: ReadonlyArray<DeletedColumnReference & { boardColumnIds: ReadonlySet<string> }>,
): { removedEntries: number; clearedPlanExitTargets: number } {
  let pruned = accessors.getBoardProfiles();
  let removedEntries = 0;
  let clearedPlanExitTargets = 0;
  for (const column of pruned.length === 0 ? [] : columns) {
    const result = pruneProfileReferencesForColumn(pruned, column);
    pruned = result.profiles;
    removedEntries += result.removedEntries;
    clearedPlanExitTargets += result.clearedPlanExitTargets;
  }
  if (removedEntries === 0 && clearedPlanExitTargets === 0) {
    return { removedEntries: 0, clearedPlanExitTargets: 0 };
  }

  try {
    accessors.setBoardProfiles(pruned);
  } catch (error) {
    // The column is already gone from the database, so a write that did not
    // land must not fail the delete. The profiles keep a reference to a column
    // that no longer exists, which resolves to nothing, until a later write.
    // report-warning: the delete itself succeeded and the user saw nothing fail.
    if (!(error instanceof BoardConfigUnreadableError)) pruneReporter.report(error, { tags: { stage: 'profile_prune' }, level: 'warning' });
    console.warn('[BOARD_CONFIG] Deleted column left in Board Profiles:', error instanceof Error ? error.message : error);
    return { removedEntries: 0, clearedPlanExitTargets: 0 };
  }
  return { removedEntries, clearedPlanExitTargets };
}
