/**
 * The picture Copy image puts on a visitor's clipboard in the web demo: the board as main drew it
 * when the capture recorded it (fixtures/demo/artifact-pictures/, emitted as
 * `window.__demoArtifactPictures`), cut to a mark's box with main's own `cropOnPage`. A browser
 * cannot draw a sandboxed board, so the picture is main's, never one drawn here.
 * demo/artifacts-entry.ts starts the clipboard write and hands this over as its promise.
 */
import { cropOnPage, type PictureCrop } from '../src/main/artifacts/local/picture-size';

/** The recorded board picture at `url`, cut to `crop` with main's margin when one is given. */
export async function boardPicture(url: string, crop: PictureCrop | undefined): Promise<Blob> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`The board's picture did not load (${response.status}).`);
  const whole = await response.blob();
  if (!crop) return whole;
  const bitmap = await createImageBitmap(whole);
  // Main cuts on the page the copy was drawn on, and the picture is that page.
  const cut = cropOnPage(crop, { width: bitmap.width, height: bitmap.height });
  if (!cut) {
    bitmap.close();
    throw new Error('That selection is not on the board.');
  }
  const canvas = document.createElement('canvas');
  canvas.width = cut.width;
  canvas.height = cut.height;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('The demo could not cut the picture.');
  context.drawImage(bitmap, cut.x, cut.y, cut.width, cut.height, 0, 0, cut.width, cut.height);
  bitmap.close();
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('The demo could not cut the picture.'))), 'image/png');
  });
}
