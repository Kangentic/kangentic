/**
 * A TIFF or an HEIC as the PNG the viewer shows (#1370 [43]). Runs on the
 * picture thread (`picture-thread-entry.ts`), never on main: an HEIC decode
 * loads a 2 MB WebAssembly build of libheif and a 12 MP picture takes about a
 * second to decode, scale and encode.
 *
 * libheif-js is LGPL-3.0, so it ships as its own unmodified package beside the
 * app (an esbuild external, unpacked) and is never bundled into Kangentic's
 * code. UTIF is MIT and bundled.
 */

import zlib from 'node:zlib';
import utif from 'utif';
import libheif from 'libheif-js/wasm-bundle';
import {
  MAX_PICTURE_EDGE,
  MAX_PICTURE_PIXELS,
  MAX_PICTURE_PNG_BYTES,
  PictureFileError,
  type DecodedPicture,
  type PictureFormat,
} from './picture-formats';

export interface RgbaPicture {
  width: number;
  height: number;
  /** Four bytes a pixel, rows top to bottom, alpha not premultiplied. */
  rgba: Uint8Array;
}

export interface PictureLimits {
  maxPixels: number;
  maxEdge: number;
  maxPngBytes: number;
}

const DEFAULT_LIMITS: PictureLimits = { maxPixels: MAX_PICTURE_PIXELS, maxEdge: MAX_PICTURE_EDGE, maxPngBytes: MAX_PICTURE_PNG_BYTES };

/** Each retry for a PNG past its byte limit scales the picture by this much. */
const SHRINK_STEP = 0.7;
/** Below this edge a PNG that still does not fit is a failure, not a smaller picture. */
const SMALLEST_EDGE = 256;

function checkPixels(width: number, height: number, limits: PictureLimits): void {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw new PictureFileError('The picture has no size.');
  }
  if (width * height > limits.maxPixels) throw new PictureFileError('The picture has more pixels than are drawn.');
}

function isTiff(bytes: Uint8Array): boolean {
  if (bytes.length < 8) return false;
  const littleEndian = bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00;
  const bigEndian = bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a;
  return littleEndian || bigEndian;
}

/** An ISO media file (`ftyp` box first), the container an HEIC is. libheif judges the rest. */
function isIsoMedia(bytes: Uint8Array): boolean {
  return bytes.length >= 12 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70;
}

function firstTagValue(value: unknown): number | null {
  return Array.isArray(value) && typeof value[0] === 'number' ? value[0] : null;
}

/** The first page of a TIFF. */
function decodeTiff(bytes: Uint8Array, limits: PictureLimits): RgbaPicture {
  if (!isTiff(bytes)) throw new PictureFileError('The file is not a TIFF.');
  let pages;
  try {
    pages = utif.decode(bytes);
  } catch {
    // report-ok: a TIFF UTIF cannot parse is the person's file, shown as its card
    throw new PictureFileError('The TIFF could not be read.');
  }
  const page = pages.find((candidate) => firstTagValue(candidate.t256) !== null && firstTagValue(candidate.t257) !== null);
  if (!page) throw new PictureFileError('The TIFF holds no image.');
  checkPixels(firstTagValue(page.t256) ?? 0, firstTagValue(page.t257) ?? 0, limits);
  try {
    utif.decodeImage(bytes, page, pages);
    const width = page.width ?? 0;
    const height = page.height ?? 0;
    checkPixels(width, height, limits);
    const rgba = utif.toRGBA8(page);
    if (rgba.length < width * height * 4) throw new PictureFileError('The TIFF image is incomplete.');
    return { width, height, rgba };
  } catch (error) {
    if (error instanceof PictureFileError) throw error;
    // report-ok: a compression or layout UTIF does not support is the person's file, shown as its card
    throw new PictureFileError('The TIFF image could not be decoded.');
  }
}

/** The first image of an HEIC or HEIF, turned upright as its file says. */
async function decodeHeic(bytes: Uint8Array, limits: PictureLimits): Promise<RgbaPicture> {
  if (!isIsoMedia(bytes)) throw new PictureFileError('The file is not an HEIC.');
  let images;
  try {
    images = new libheif.HeifDecoder().decode(bytes);
  } catch {
    // report-ok: a container libheif cannot parse is the person's file, shown as its card
    throw new PictureFileError('The HEIC could not be read.');
  }
  const image = images[0];
  if (!image) throw new PictureFileError('The HEIC holds no image.');
  try {
    const width = image.get_width();
    const height = image.get_height();
    checkPixels(width, height, limits);
    const target = { data: new Uint8ClampedArray(width * height * 4), width, height };
    const shown = await new Promise<unknown>((resolve) => image.display(target, resolve));
    if (!shown) throw new PictureFileError('The HEIC image could not be decoded.');
    return { width, height, rgba: new Uint8Array(target.data.buffer, target.data.byteOffset, target.data.byteLength) };
  } finally {
    for (const each of images) each.free();
  }
}

export async function decodeToRgba(format: PictureFormat, bytes: Uint8Array, limits: PictureLimits = DEFAULT_LIMITS): Promise<RgbaPicture> {
  return format === 'tiff' ? decodeTiff(bytes, limits) : decodeHeic(bytes, limits);
}

/** The size that fits `maxEdge` on the longer side, keeping the shape. Never larger than the picture. */
export function fittedSize(width: number, height: number, maxEdge: number): { width: number; height: number } {
  const scale = Math.min(1, maxEdge / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/** The picture at a smaller size, each pixel the average of the source pixels it covers. */
export function scaleDown(picture: RgbaPicture, width: number, height: number): RgbaPicture {
  if (width >= picture.width && height >= picture.height) return picture;
  const out = new Uint8Array(width * height * 4);
  const columnStart = new Uint32Array(width + 1);
  for (let column = 0; column <= width; column += 1) columnStart[column] = Math.floor((column * picture.width) / width);
  const sums = new Float64Array(width * 4);
  for (let row = 0; row < height; row += 1) {
    const top = Math.floor((row * picture.height) / height);
    const bottom = Math.max(top + 1, Math.floor(((row + 1) * picture.height) / height));
    sums.fill(0);
    for (let sourceRow = top; sourceRow < bottom; sourceRow += 1) {
      const rowOffset = sourceRow * picture.width * 4;
      for (let column = 0; column < width; column += 1) {
        const left = columnStart[column];
        const right = Math.max(left + 1, columnStart[column + 1]);
        for (let sourceColumn = left; sourceColumn < right; sourceColumn += 1) {
          const pixel = rowOffset + sourceColumn * 4;
          const sum = column * 4;
          sums[sum] += picture.rgba[pixel];
          sums[sum + 1] += picture.rgba[pixel + 1];
          sums[sum + 2] += picture.rgba[pixel + 2];
          sums[sum + 3] += picture.rgba[pixel + 3];
        }
      }
    }
    for (let column = 0; column < width; column += 1) {
      const left = columnStart[column];
      const count = (bottom - top) * (Math.max(left + 1, columnStart[column + 1]) - left);
      const pixel = (row * width + column) * 4;
      for (let channel = 0; channel < 4; channel += 1) out[pixel + channel] = Math.round(sums[column * 4 + channel] / count);
    }
  }
  return { width, height, rgba: out };
}

function isOpaque(rgba: Uint8Array): boolean {
  for (let index = 3; index < rgba.length; index += 4) if (rgba[index] !== 255) return false;
  return true;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(zlib.crc32(body) >>> 0);
  return Buffer.concat([length, body, checksum]);
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PAETH_FILTER = 4;

/** An 8-bit PNG: RGB when every pixel is opaque, else RGBA. Each row Paeth-filtered, which suits photographs. */
export function encodePng(picture: RgbaPicture): Buffer {
  const { width, height, rgba } = picture;
  const channels = isOpaque(rgba) ? 3 : 4;
  const stride = width * channels;
  const filtered = Buffer.alloc((stride + 1) * height);
  let previous = new Uint8Array(stride);
  let current = new Uint8Array(stride);
  for (let row = 0; row < height; row += 1) {
    const source = row * width * 4;
    if (channels === 4) {
      current.set(rgba.subarray(source, source + stride));
    } else {
      for (let column = 0; column < width; column += 1) {
        current[column * 3] = rgba[source + column * 4];
        current[column * 3 + 1] = rgba[source + column * 4 + 1];
        current[column * 3 + 2] = rgba[source + column * 4 + 2];
      }
    }
    const start = row * (stride + 1);
    filtered[start] = PAETH_FILTER;
    for (let index = 0; index < stride; index += 1) {
      const left = index >= channels ? current[index - channels] : 0;
      const above = previous[index];
      const upperLeft = index >= channels ? previous[index - channels] : 0;
      const estimate = left + above - upperLeft;
      const distanceLeft = Math.abs(estimate - left);
      const distanceAbove = Math.abs(estimate - above);
      const distanceUpperLeft = Math.abs(estimate - upperLeft);
      const predictor = distanceLeft <= distanceAbove && distanceLeft <= distanceUpperLeft ? left : distanceAbove <= distanceUpperLeft ? above : upperLeft;
      filtered[start + 1 + index] = (current[index] - predictor) & 0xff;
    }
    [previous, current] = [current, previous];
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = channels === 4 ? 6 : 2;
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', header),
    pngChunk('IDAT', zlib.deflateSync(filtered, { level: 6 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * The PNG shown for a TIFF or an HEIC: no longer than `maxEdge` on its longer
 * side, and scaled down further until it fits one file of a version.
 */
export async function pictureToPng(format: PictureFormat, bytes: Uint8Array, limits: PictureLimits = DEFAULT_LIMITS): Promise<DecodedPicture> {
  const decoded = await decodeToRgba(format, bytes, limits);
  let edge = Math.min(limits.maxEdge, Math.max(decoded.width, decoded.height));
  for (;;) {
    const size = fittedSize(decoded.width, decoded.height, edge);
    const png = encodePng(scaleDown(decoded, size.width, size.height));
    if (png.length <= limits.maxPngBytes) return { png, width: size.width, height: size.height };
    edge = Math.floor(edge * SHRINK_STEP);
    if (edge < SMALLEST_EDGE) throw new Error('A PNG of the picture does not fit one file of a version.');
  }
}
