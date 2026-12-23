/**
 * The copy of a board's picture an agent sees in the tool's own answer. The file on disk
 * keeps every pixel; this one is sized to what a conversation and the wire can carry.
 */

import type { NativeImage } from 'electron';
import { imagePng } from './image-png';

/** The longest side a picture may have once a conversation holds many of them. */
const MAX_SHOWN_SIDE = 2000;

/** The size the browser screenshots stop at too (`DEFAULT_INLINE_BYTE_CEILING`). */
const MAX_SHOWN_BYTES = 3_500_000;

/**
 * For an agent on a host. Its answer crosses the link whole or becomes an error, at 1 MiB
 * (`RESPONSE_RAW_LIMIT_BYTES`), and base64 adds a third.
 */
const MAX_SHOWN_BYTES_OVER_LINK = 700_000;

const SHOWN_JPEG_QUALITY = 85;

export interface ShownPicture {
  base64: string;
  mimeType: 'image/png' | 'image/jpeg';
  width: number;
  height: number;
}

/**
 * `fullPng` gives `image` encoded at its own size, and is asked only when no smaller copy is made.
 * Null when no size fits, so the agent opens the file. The sized copy is scaled here, by Chromium,
 * and encoded off main (`toPng`).
 */
export async function shownPicture(
  image: NativeImage,
  fullPng: () => Promise<Buffer>,
  overLink: boolean,
  toPng: (sized: NativeImage) => Promise<Buffer> = (sized) => imagePng(sized, 'agent_sized'),
): Promise<ShownPicture | null> {
  const limit = overLink ? MAX_SHOWN_BYTES_OVER_LINK : MAX_SHOWN_BYTES;
  const full = image.getSize();
  const scale = Math.min(1, MAX_SHOWN_SIDE / Math.max(full.width, full.height, 1));
  const width = Math.max(1, Math.round(full.width * scale));
  const height = Math.max(1, Math.round(full.height * scale));
  const sized = scale < 1 ? image.resize({ width, height, quality: 'best' }) : image;
  const asPng = await (scale < 1 ? toPng(sized) : fullPng());
  if (asPng.byteLength <= limit) return { base64: asPng.toString('base64'), mimeType: 'image/png', width, height };
  const asJpeg = sized.toJPEG(SHOWN_JPEG_QUALITY);
  return asJpeg.byteLength <= limit ? { base64: asJpeg.toString('base64'), mimeType: 'image/jpeg', width, height } : null;
}
