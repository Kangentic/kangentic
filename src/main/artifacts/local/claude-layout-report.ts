/**
 * The report a claude.ai artifact page sends when it is not laid out as the copy reads it.
 * claude.ai's own markup names what the copy looks for (`claude-canvas-original.ts`,
 * `claudeContentFrame`), it can change without notice, and no test of ours can run the real
 * page. A change then reads as a link that won't open, a canvas saved as one page or a board
 * missing from its copy, and nothing throws.
 *
 * A fixed `info` message and one fixed word for the part that did not fit, never a link, a title,
 * a board's name or anything on the page. Sent once per part per run. A slow network can end in
 * the same place, so one event proves nothing: many of one part is the sign of a change.
 */

import { reportHandledMessage } from '../../analytics/error-reporting';

/**
 * Which part did not fit. `content_frame_timeout`: the page held a frame on the content host for
 * the whole wait and never the artifact's own. `canvas_without_boards`: its list names boards and
 * its markup holds none. `no_board_read`: it marks boards and none of them was read.
 * `boards_missing`: some were read, and one with an address of its own was not. `shell_layout`:
 * the page around an artifact made in a chat holds a frame that is not the artifact's
 * (`claude-shell-check.ts`).
 */
export type ClaudeLayoutAssumption = 'content_frame_timeout' | 'canvas_without_boards' | 'no_board_read' | 'boards_missing' | 'shell_layout';

export type ClaudeLayoutReport = (assumption: ClaudeLayoutAssumption) => void;

const sent = new Set<ClaudeLayoutAssumption>();

export function reportClaudeLayout(assumption: ClaudeLayoutAssumption): void {
  if (sent.has(assumption)) return;
  try {
    if (reportHandledMessage(
      'claude.ai artifact page was not laid out as expected',
      { layout_assumption: assumption },
      ['claude-artifact-layout', assumption],
    )) sent.add(assumption);
  } catch {
    // report-ok: telemetry never disturbs the copy, which goes on with what it has
  }
}

/** For tests: forget what this run sent. */
export function resetClaudeLayoutReports(): void {
  sent.clear();
}
