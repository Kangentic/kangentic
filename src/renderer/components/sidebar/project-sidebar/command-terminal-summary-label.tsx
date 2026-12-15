import { plural } from '@lingui/core/macro';
import type { CommandTerminalTone } from '../../../stores/session-store/transient-session-slice';

/**
 * One sentence for a project's running Command Terminals: how many, and what
 * the most urgent one is doing. The project sidebar's indicator, the toolbar's
 * Command Terminal button and the app rail's Terminal item all say it, so they
 * cannot disagree.
 *
 * Call it while rendering, never at module load: `plural` reads the active
 * catalog when it runs.
 */
export function commandTerminalSummaryLabel(count: number, tone: CommandTerminalTone): string {
  // Presentational tone, already bucketed upstream by the shared classifiers.
  // Mind the last branch: it is reached for `rest`, NOT for the `idle` tone.
  // "Idle" is this app's word for "needs you" (see `requiresUserInteraction`),
  // so a merely-resting terminal must not borrow it - saying "(idle)" here would
  // read, in both the tooltip and the accessible name, as the opposite state.
  // One whole sentence per tone, so the count agrees with its words in every language.
  if (tone === 'thinking') { // activity-state-ok: presentational tone, not an ActivityState
    return plural(count, { one: '# Command Terminal running (working)', other: '# Command Terminals running (working)' });
  }
  if (tone === 'idle') { // activity-state-ok: presentational tone, not an ActivityState
    return plural(count, { one: '# Command Terminal running (needs you)', other: '# Command Terminals running (needs you)' });
  }
  return plural(count, { one: '# Command Terminal running (resting)', other: '# Command Terminals running (resting)' });
}
