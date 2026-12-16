/**
 * The report a picture that did not draw sends. A card, the Timeline, Copy image and the agent's
 * picture tool each get no picture back and carry on: the card keeps its icon, the agent reads a
 * sentence. Nothing throws, so without this a viewer that stopped drawing shows nowhere.
 *
 * A fixed message and three fixed words: what the picture was for, how it ended, and the viewer's
 * own reason when its page said one. Never the artifact's name, its files or its address. A
 * picture that throws is reported where it lands, by the IPC wrap or the agent tool.
 */

import { createChokepointReporter } from '../../analytics/handled-report';
import type { ViewerShowFailure } from '../../../shared/artifacts/artifact-viewer-protocol';
import type { StillPurpose } from './picture-size';

/** What a picture was asked for: `agent` is `kangentic_artifact_picture`, drawn the size a copy is. */
export type PictureFor = StillPurpose | 'agent';

/** How a picture ended with nothing: the page said it failed, never said it was ready, or drew nothing. */
export type PictureOutcome = 'failed' | 'timed_out' | 'empty';

/**
 * Why the page said it failed: the viewer's own reason, or `no_board` for a page that showed and
 * holds no board, as a PDF does. A board past the last one is the viewer's `not_found`.
 */
export type PictureFailureReason = ViewerShowFailure | 'no_board' | 'unknown';

const artifactPictureReporter = createChokepointReporter('artifact_picture');

export function reportPictureNotDrawn(pictureFor: PictureFor, outcome: PictureOutcome, reason?: PictureFailureReason): void {
  artifactPictureReporter.report(new Error('The artifact picture did not draw'), {
    tags: { picture_for: pictureFor, picture_outcome: outcome, ...(reason ? { picture_reason: reason } : {}) },
    // Every one is made on this line, so the frames cannot split them, and a card's warning must not share a copy's issue.
    fingerprint: ['artifact-picture', pictureFor, outcome],
    // report-warning: only Copy image shows its failure; a card keeps its icon, the Timeline its board, and the agent is told
    level: pictureFor === 'copy' ? 'error' : 'warning',
  });
}

/** For tests: forget what this run sent. */
export function resetPictureReports(): void {
  artifactPictureReporter.reset();
}
