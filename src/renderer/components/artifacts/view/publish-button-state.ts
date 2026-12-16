import type { LocalArtifactPublished } from '../../../../shared/types';
import type { ViewerVersionRef } from '../../../../shared/artifacts/artifact-viewer-protocol';

/** What the Artifacts view's Publish button reads (#1370 [85], 84A, 89B). */
export type PublishButtonState =
  | { kind: 'publish'; version: number }
  | { kind: 'publishing'; version: number }
  | { kind: 'published'; version: number; url: string };

interface PublishButtonInput {
  /** The Design agent Settings names can publish. */
  canPublish: boolean;
  shown: ViewerVersionRef | null;
  /** The version on screen is a PDF. */
  pdf: boolean;
  published: LocalArtifactPublished | undefined;
  /** The version a running Publish of this artifact puts on the web. */
  publishingVersion: number | undefined;
}

/**
 * The button names the version on screen. A running Publish shows whatever version it is
 * publishing, so leaving and coming back still says it is busy. The Original is never
 * published: Publish always makes a new page, and the page it came from never changes.
 * With no Design agent that can publish there is no button, nor on a PDF: a published page runs
 * no plugin, so the PDF came out as an empty page.
 */
export function publishButtonState({ canPublish, shown, pdf, published, publishingVersion }: PublishButtonInput): PublishButtonState | null {
  if (publishingVersion !== undefined) return { kind: 'publishing', version: publishingVersion };
  if (!canPublish || typeof shown !== 'number' || pdf) return null;
  if (published && published.version === shown) return { kind: 'published', version: shown, url: published.url };
  return { kind: 'publish', version: shown };
}
