/**
 * The picture an Artifacts card shows (#1370): what the artifact looks like now,
 * drawn once per save in a page nobody sees and kept in memory. Nothing is
 * written to disk, so a remote project's pictures need nothing on its host.
 */
import type { WebContents } from 'electron';
import { withArtifactStillPage } from '../../browser/browser-lane-manager';
import { latestVersion, versionRevision } from '../../../shared/artifacts/local-artifacts';
import type { LocalArtifact } from '../../../shared/types';

/** Wide enough that a page lays out as it does on a desktop. */
const PAGE_WIDTH = 1280;
const PAGE_HEIGHT = 700;
/** The most of a tall board a picture holds, so one long page does not cost a huge one. */
const MAX_PAGE_HEIGHT = 4000;
/** How long the page may take to lay out again at its board's height. */
const RESIZE_TIMEOUT_MS = 1_000;
const RESIZE_POLL_MS = 30;
/** A card's picture: twice the widest card, so it stays sharp on a high-density screen. */
const CARD_STILL_WIDTH = 524;
const CARD_STILL_JPEG_QUALITY = 82;
/** The Timeline's: as wide as it was drawn, since it stands in for the board itself. */
const BOARD_STILL_JPEG_QUALITY = 92;
/** How long a page may take to say its boards are drawn. */
const READY_TIMEOUT_MS = 12_000;
const READY_POLL_MS = 150;
const MAX_KEPT_STILLS = 120;

/** Oldest first: a Map keeps the order its keys were set in. */
const keptStills = new Map<string, string>();
const stillsInFlight = new Map<string, Promise<string | null>>();

/** What a picture is of, or null when there is nothing to draw: its card keeps an icon. */
function drawnVersion(artifact: LocalArtifact, asked: number | 'original' | undefined): { query: Record<string, string>; savedAt: string } | null {
  const number = asked === undefined ? latestVersion(artifact) : asked === 'original' ? null : asked;
  if (number !== null) {
    const savedAt = artifact.versions.find((version) => version.number === number)?.savedAt;
    if (savedAt === undefined) return null;
    const revision = versionRevision(savedAt);
    return { query: { v: String(number), ...(revision ? { r: revision } : {}) }, savedAt };
  }
  const original = artifact.original;
  // Chromium's PDF viewer draws its own chrome, and audio and a plain file have no picture.
  if (!original || original.kind === 'pdf' || original.kind === 'audio' || original.kind === 'file') return null;
  return { query: { v: 'original' }, savedAt: original.savedAt };
}

/**
 * Make the page as tall as its first board. The Timeline lays a picture over the
 * board while its slider moves, so one cut short would leave the rest uncovered.
 */
async function showWholeBoard(guest: WebContents, resize: (width: number, height: number) => void): Promise<void> {
  const reported: unknown = await guest.executeJavaScript('Number(document.documentElement.dataset.stillHeight)');
  if (typeof reported !== 'number' || !Number.isFinite(reported) || reported <= PAGE_HEIGHT) return;
  const height = Math.min(MAX_PAGE_HEIGHT, Math.ceil(reported));
  resize(PAGE_WIDTH, height);
  const deadline = Date.now() + RESIZE_TIMEOUT_MS;
  while (Date.now() < deadline && await guest.executeJavaScript('window.innerHeight') !== height) {
    await new Promise((resolve) => setTimeout(resolve, RESIZE_POLL_MS));
  }
  // Drawn at the new height. The timer ends it on a page that draws no frame.
  await guest.executeJavaScript('new Promise((drawn) => { setTimeout(() => drawn(true), 500); requestAnimationFrame(() => requestAnimationFrame(() => drawn(true))); })');
}

async function draw(url: string, boardSized: boolean): Promise<string | null> {
  return withArtifactStillPage({ url, width: PAGE_WIDTH, height: PAGE_HEIGHT }, async (guest, resize) => {
    const deadline = Date.now() + READY_TIMEOUT_MS;
    for (;;) {
      const state: unknown = await guest.executeJavaScript('document.documentElement.dataset.still ?? ""');
      if (state === 'ready') break;
      if (state === 'failed' || Date.now() > deadline) return null;
      await new Promise((resolve) => setTimeout(resolve, READY_POLL_MS));
    }
    await showWholeBoard(guest, resize);
    const image = await guest.capturePage();
    if (image.isEmpty()) return null;
    const still = boardSized
      ? image.toJPEG(BOARD_STILL_JPEG_QUALITY)
      : image.resize({ width: CARD_STILL_WIDTH, quality: 'good' }).toJPEG(CARD_STILL_JPEG_QUALITY);
    return `data:image/jpeg;base64,${still.toString('base64')}`;
  });
}

/**
 * The artifact's picture as a data URL, from memory when this save was drawn before. The newest
 * version's, or the Original's before any version, sized for a card. With `version`, that
 * version's, sized for the Timeline to lay over its board.
 */
export async function artifactStill(
  artifactKey: string,
  artifact: LocalArtifact,
  viewerUrl: () => Promise<(query: Record<string, string>) => string>,
  version?: number | 'original',
): Promise<string | null> {
  const drawn = drawnVersion(artifact, version);
  if (!drawn) return null;
  const boardSized = version !== undefined;
  const key = `${artifactKey}:${drawn.query.v}:${drawn.savedAt}:${boardSized ? 'board' : 'card'}`;
  const kept = keptStills.get(key);
  if (kept) return kept;
  const running = stillsInFlight.get(key);
  if (running) return running;
  const work = (async () => {
    const urlFor = await viewerUrl();
    const still = await draw(urlFor({ ...drawn.query, still: '1' }), boardSized);
    if (still) {
      keptStills.set(key, still);
      const oldest = keptStills.keys().next();
      if (keptStills.size > MAX_KEPT_STILLS && !oldest.done) keptStills.delete(oldest.value);
    }
    return still;
  })().finally(() => stillsInFlight.delete(key));
  stillsInFlight.set(key, work);
  return work;
}
