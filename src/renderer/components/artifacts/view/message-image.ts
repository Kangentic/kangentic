/**
 * An image pasted or dropped into the Artifacts view's message box (#1457), read into the note it
 * becomes: saved as a PNG beside the terminal's pasted images, with a small picture for its row.
 */

import { encodeImageFileAsPng } from '../../dialogs/image-compress';
import { reportRendererFailure } from '../../../utils/renderer-failure';
import type { ArtifactNoteImage } from './artifact-notes-model';

/** Twice the row's 22px, so it stays sharp on a 200% display. */
const THUMBNAIL_PX = 44;

/** The image files a paste or a drop carries. */
export function imageFilesIn(transfer: DataTransfer | null): File[] {
  return [...(transfer?.files ?? [])].filter((file) => file.type.startsWith('image/'));
}

/** Whether a drag over the box holds an image. Its files cannot be read until it drops, only their types. */
export function dragHoldsImage(transfer: DataTransfer | null): boolean {
  return [...(transfer?.items ?? [])].some((item) => item.kind === 'file' && item.type.startsWith('image/'));
}

/** The small picture for an image's row, and the image's own size. */
async function drawThumbnail(file: File): Promise<Omit<ArtifactNoteImage, 'path'> | null> {
  try {
    const bitmap = await createImageBitmap(file);
    try {
      const canvas = document.createElement('canvas');
      canvas.width = THUMBNAIL_PX;
      canvas.height = THUMBNAIL_PX;
      const context = canvas.getContext('2d');
      if (!context) return null;
      context.imageSmoothingQuality = 'high';
      // Cropped from the top left, so a tall screenshot shows its first line.
      const side = Math.min(bitmap.width, bitmap.height);
      context.drawImage(bitmap, 0, 0, side, side, 0, 0, THUMBNAIL_PX, THUMBNAIL_PX);
      return { thumbnail: canvas.toDataURL('image/webp', 0.85), width: bitmap.width, height: bitmap.height };
    } finally {
      bitmap.close();
    }
  } catch (error) {
    reportRendererFailure('artifacts', 'message_image', error);
    return null;
  }
}

/** Null when the bytes do not decode, or the file could not be saved. */
export async function saveMessageImage(file: File): Promise<ArtifactNoteImage | null> {
  const png = await encodeImageFileAsPng(file);
  const drawn = png && await drawThumbnail(file);
  if (!png || !drawn) return null;
  // report-ok: main's IPC wrap reports a rejection, and the caller says the image was not added
  const path = await window.electronAPI.clipboard.saveImage(png).catch(() => null);
  return path ? { path, ...drawn } : null;
}
