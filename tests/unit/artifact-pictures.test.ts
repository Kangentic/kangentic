/**
 * A TIFF or HEIC added to an artifact (#1370 [43]) is shown through a PNG made
 * from it, the file itself kept as given. These tests run the real decoders
 * (UTIF, and libheif-js on a synthetic HEIC fixture), read back the PNG the
 * encoder writes, and drive the thread client and the converter's picture branch.
 */

import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import utif from 'utif';
import { decodeToRgba, encodePng, fittedSize, pictureToPng, scaleDown, type RgbaPicture } from '../../src/main/artifacts/local/picture/picture-decode';
import { MAX_PICTURE_FILE_BYTES, PictureFileError, type PictureDecoder } from '../../src/main/artifacts/local/picture/picture-formats';
import { PictureThreadError, createPictureDecoder, type PictureThread } from '../../src/main/artifacts/local/picture/picture-thread-client';
import type { PictureThreadRequest } from '../../src/main/artifacts/local/picture/picture-thread-protocol';
import { convertFile, convertFileAt, convertFileWithPictures } from '../../src/main/artifacts/local/file-originals';

const HEIC_FIXTURE = path.join(__dirname, '..', 'fixtures', 'artifact-pictures', 'gradient.heic');
const LIMITS = { maxPixels: 64_000_000, maxEdge: 4096, maxPngBytes: 25 * 1024 * 1024 };

/** A PNG read back the long way: chunks checked, IDAT inflated, every row's filter undone. */
function readPng(png: Buffer): RgbaPicture & { channels: number } {
  expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  let offset = 8;
  let width = 0;
  let height = 0;
  let channels = 0;
  const data: Buffer[] = [];
  while (offset < png.length) {
    const length = png.readUInt32BE(offset);
    const type = png.toString('ascii', offset + 4, offset + 8);
    const body = png.subarray(offset + 8, offset + 8 + length);
    expect(png.readUInt32BE(offset + 8 + length)).toBe(zlib.crc32(png.subarray(offset + 4, offset + 8 + length)) >>> 0);
    if (type === 'IHDR') {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      expect(body[8]).toBe(8);
      channels = body[9] === 6 ? 4 : 3;
    }
    if (type === 'IDAT') data.push(body);
    offset += 12 + length;
  }
  const filtered = zlib.inflateSync(Buffer.concat(data));
  const stride = width * channels;
  const rgba = new Uint8Array(width * height * 4);
  let previous = new Uint8Array(stride);
  for (let row = 0; row < height; row += 1) {
    const start = row * (stride + 1);
    const filter = filtered[start];
    const current = new Uint8Array(stride);
    for (let index = 0; index < stride; index += 1) {
      const left = index >= channels ? current[index - channels] : 0;
      const above = previous[index];
      const upperLeft = index >= channels ? previous[index - channels] : 0;
      let predictor = 0;
      if (filter === 4) {
        const estimate = left + above - upperLeft;
        const distances = [Math.abs(estimate - left), Math.abs(estimate - above), Math.abs(estimate - upperLeft)];
        predictor = distances[0] <= distances[1] && distances[0] <= distances[2] ? left : distances[1] <= distances[2] ? above : upperLeft;
      } else {
        expect(filter).toBe(0);
      }
      current[index] = (filtered[start + 1 + index] + predictor) & 0xff;
    }
    for (let column = 0; column < width; column += 1) {
      const pixel = (row * width + column) * 4;
      rgba[pixel] = current[column * channels];
      rgba[pixel + 1] = current[column * channels + 1];
      rgba[pixel + 2] = current[column * channels + 2];
      rgba[pixel + 3] = channels === 4 ? current[column * 4 + 3] : 255;
    }
    previous = current;
  }
  return { width, height, rgba, channels };
}

function gradient(width: number, height: number, alpha = 255): RgbaPicture {
  const rgba = new Uint8Array(width * height * 4);
  for (let row = 0; row < height; row += 1) {
    for (let column = 0; column < width; column += 1) {
      const pixel = (row * width + column) * 4;
      rgba[pixel] = Math.floor((column * 255) / Math.max(1, width - 1));
      rgba[pixel + 1] = Math.floor((row * 255) / Math.max(1, height - 1));
      rgba[pixel + 2] = (column * 7 + row * 3) % 256;
      rgba[pixel + 3] = alpha;
    }
  }
  return { width, height, rgba };
}

function tiffOf(picture: RgbaPicture): Uint8Array {
  return new Uint8Array(utif.encodeImage(picture.rgba, picture.width, picture.height));
}

describe('the PNG encoder', () => {
  it('writes an opaque picture as RGB that reads back pixel for pixel', () => {
    const picture = gradient(37, 23);
    const read = readPng(encodePng(picture));
    expect(read.channels).toBe(3);
    expect([read.width, read.height]).toEqual([37, 23]);
    expect(Buffer.from(read.rgba).equals(Buffer.from(picture.rgba))).toBe(true);
  });

  it('keeps alpha when any pixel is not opaque', () => {
    const picture = gradient(9, 5, 128);
    const read = readPng(encodePng(picture));
    expect(read.channels).toBe(4);
    expect(Buffer.from(read.rgba).equals(Buffer.from(picture.rgba))).toBe(true);
  });
});

describe('scaling a picture down', () => {
  it('fits the longer edge and keeps the shape, never scaling up', () => {
    expect(fittedSize(8000, 6000, 4096)).toEqual({ width: 4096, height: 3072 });
    expect(fittedSize(3000, 9000, 4096)).toEqual({ width: 1365, height: 4096 });
    expect(fittedSize(640, 480, 4096)).toEqual({ width: 640, height: 480 });
  });

  it('averages the source pixels each one covers', () => {
    const checker: RgbaPicture = { width: 4, height: 2, rgba: new Uint8Array(4 * 2 * 4) };
    for (let pixel = 0; pixel < 8; pixel += 1) checker.rgba.set(pixel % 2 === 0 ? [0, 0, 0, 255] : [200, 100, 50, 255], pixel * 4);
    const half = scaleDown(checker, 2, 1);
    expect([...half.rgba]).toEqual([100, 50, 25, 255, 100, 50, 25, 255]);
  });
});

describe('decoding a TIFF', () => {
  it('reads the first page as the pixels written', async () => {
    const picture = gradient(48, 32);
    const decoded = await decodeToRgba('tiff', tiffOf(picture), LIMITS);
    expect([decoded.width, decoded.height]).toEqual([48, 32]);
    expect(Buffer.from(decoded.rgba.subarray(0, picture.rgba.length)).equals(Buffer.from(picture.rgba))).toBe(true);
  });

  it('turns it into a PNG of the same size and pixels', async () => {
    const picture = gradient(48, 32);
    const converted = await pictureToPng('tiff', tiffOf(picture), LIMITS);
    expect([converted.width, converted.height]).toEqual([48, 32]);
    expect(Buffer.from(readPng(converted.png).rgba).equals(Buffer.from(picture.rgba))).toBe(true);
  });

  it('refuses a file that is not a TIFF, and one past the pixel limit, as the person\'s file', async () => {
    await expect(decodeToRgba('tiff', new Uint8Array(Buffer.from('not a tiff at all')), LIMITS)).rejects.toBeInstanceOf(PictureFileError);
    await expect(decodeToRgba('tiff', tiffOf(gradient(100, 100)), { ...LIMITS, maxPixels: 9_999 })).rejects.toBeInstanceOf(PictureFileError);
  });

  it('scales a large picture to the longest edge, and further until the PNG fits', async () => {
    const fitted = await pictureToPng('tiff', tiffOf(gradient(400, 200)), { ...LIMITS, maxEdge: 100 });
    expect([fitted.width, fitted.height]).toEqual([100, 50]);
    // Noise does not compress, so a byte limit below the full-size PNG forces a smaller one.
    const noise: RgbaPicture = { width: 600, height: 600, rgba: new Uint8Array(600 * 600 * 4) };
    let state = 0x9e3779b9;
    for (let index = 0; index < noise.rgba.length; index += 1) {
      // xorshift32: no pattern Paeth or deflate can find, at full size or averaged.
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      noise.rgba[index] = index % 4 === 3 ? 255 : (state >>> 0) & 0xff;
    }
    const fullSize = encodePng(noise).length;
    const limit = Math.floor(fullSize * 0.6);
    const shrunk = await pictureToPng('tiff', tiffOf(noise), { ...LIMITS, maxPngBytes: limit });
    expect(shrunk.width).toBe(420);
    expect(shrunk.png.length).toBeLessThanOrEqual(limit);
  });

  it('fails, as a bug and not the person\'s file, when no PNG can fit', async () => {
    const failure = pictureToPng('tiff', tiffOf(gradient(400, 400)), { ...LIMITS, maxPngBytes: 10 });
    await expect(failure).rejects.toThrow('does not fit');
    await expect(failure).rejects.not.toBeInstanceOf(PictureFileError);
  });
});

describe('decoding an HEIC', () => {
  it('reads the synthetic gradient through libheif-js', async () => {
    const converted = await pictureToPng('heic', new Uint8Array(fs.readFileSync(HEIC_FIXTURE)), LIMITS);
    expect([converted.width, converted.height]).toEqual([64, 48]);
    const read = readPng(converted.png);
    // A lossy encode: red runs left to right and green top to bottom, within a small tolerance.
    // The bottom-right corner is left out: its noisy blue smears red and green under 4:2:0 chroma.
    const at = (column: number, row: number) => [...read.rgba.subarray((row * 64 + column) * 4, (row * 64 + column) * 4 + 2)];
    const near = (actual: number[], expected: number[]) => actual.every((value, index) => Math.abs(value - expected[index]) <= 16);
    expect(near(at(0, 0), [0, 0])).toBe(true);
    expect(near(at(63, 0), [255, 0])).toBe(true);
    expect(near(at(0, 47), [0, 255])).toBe(true);
    expect(near(at(32, 24), [129, 130])).toBe(true);
  });

  it('refuses a file that is not an HEIC as the person\'s file', async () => {
    await expect(decodeToRgba('heic', new Uint8Array(Buffer.from('no ftyp box here')), LIMITS)).rejects.toBeInstanceOf(PictureFileError);
    const truncated = new Uint8Array(fs.readFileSync(HEIC_FIXTURE).subarray(0, 40));
    await expect(decodeToRgba('heic', truncated, LIMITS)).rejects.toBeInstanceOf(PictureFileError);
  });
});

class FakeThread extends EventEmitter implements PictureThread {
  readonly terminate = vi.fn(() => Promise.resolve(0));
  constructor(readonly request: PictureThreadRequest) {
    super();
  }
}

describe('the picture thread client', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function clientWithThreads() {
    const threads: FakeThread[] = [];
    const decode = createPictureDecoder((request) => {
      const thread = new FakeThread(request);
      threads.push(thread);
      return thread;
    }, 1_000);
    return { decode, threads };
  }

  it('hands the thread the bytes, resolves its PNG and ends the thread', async () => {
    const { decode, threads } = clientWithThreads();
    const pending = decode('heic', Buffer.from('heic bytes'));
    await vi.waitFor(() => expect(threads).toHaveLength(1));
    expect(threads[0].request.format).toBe('heic');
    expect(Buffer.from(threads[0].request.bytes).toString()).toBe('heic bytes');
    threads[0].emit('message', { type: 'picture', png: new Uint8Array([1, 2, 3]), width: 4, height: 5 });
    await expect(pending).resolves.toEqual({ png: Buffer.from([1, 2, 3]), width: 4, height: 5 });
    expect(threads[0].terminate).toHaveBeenCalledTimes(1);
  });

  it('turns each way a thread can fail into the error the converter sorts on', async () => {
    const { decode, threads } = clientWithThreads();
    const unreadable = decode('tiff', Buffer.from('a'));
    await vi.waitFor(() => expect(threads).toHaveLength(1));
    threads[0].emit('message', { type: 'unreadable' });
    await expect(unreadable).rejects.toBeInstanceOf(PictureFileError);

    const failed = decode('tiff', Buffer.from('b'));
    await vi.waitFor(() => expect(threads).toHaveLength(2));
    threads[1].emit('message', { type: 'failed', errorName: 'RangeError' });
    await expect(failed).rejects.toMatchObject({ outcome: 'failed', threadErrorName: 'RangeError' });

    const crashed = decode('tiff', Buffer.from('c'));
    await vi.waitFor(() => expect(threads).toHaveLength(3));
    threads[2].emit('exit', 1);
    await expect(crashed).rejects.toMatchObject({ outcome: 'crash' });
    await expect(crashed).rejects.toBeInstanceOf(PictureThreadError);
  });

  it('ends a thread that runs out of time', async () => {
    vi.useFakeTimers();
    const { decode, threads } = clientWithThreads();
    const pending = decode('heic', Buffer.from('slow'));
    const outcome = expect(pending).rejects.toMatchObject({ outcome: 'timeout' });
    await vi.advanceTimersByTimeAsync(0);
    expect(threads).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    await outcome;
    expect(threads[0].terminate).toHaveBeenCalledTimes(1);
  });

  it('decodes one picture at a time', async () => {
    const { decode, threads } = clientWithThreads();
    const first = decode('heic', Buffer.from('first'));
    const second = decode('heic', Buffer.from('second'));
    await vi.waitFor(() => expect(threads).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(threads).toHaveLength(1);
    threads[0].emit('message', { type: 'unreadable' });
    await expect(first).rejects.toBeInstanceOf(PictureFileError);
    await vi.waitFor(() => expect(threads).toHaveLength(2));
    expect(Buffer.from(threads[1].request.bytes).toString()).toBe('second');
    threads[1].emit('message', { type: 'picture', png: new Uint8Array([9]), width: 1, height: 1 });
    await expect(second).resolves.toMatchObject({ width: 1 });
  });
});

describe('a TIFF or HEIC as an artifact', () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  const decoded: PictureDecoder = () => Promise.resolve({ png, width: 10, height: 8 });

  it('keeps the file, adds its PNG, shows the PNG and points an agent at it', async () => {
    const converted = await convertFileWithPictures('IMG 0042.HEIC', Buffer.from('heic'), decoded);
    expect(converted.kind).toBe('image');
    expect(converted.files.map((file) => file.path)).toEqual(['IMG 0042.HEIC', 'IMG 0042.png', 'index.html']);
    expect(converted.readable).toBe('IMG 0042.png');
    const page = converted.files[2];
    expect('bytes' in page && page.bytes.toString()).toContain('<img src="IMG%200042.png"');
    expect(converted.defect).toBeUndefined();
  });

  it('shows the card for a picture the decoder cannot read, and hands back a decoder bug as a defect', async () => {
    const unreadable = await convertFileWithPictures('scan.tiff', Buffer.from('x'), () => Promise.reject(new PictureFileError('damaged')));
    expect(unreadable.kind).toBe('image');
    expect(unreadable.files.map((file) => file.path)).toEqual(['scan.tiff', 'index.html']);
    expect(unreadable.defect).toBeUndefined();
    const bug = new TypeError('decoder bug');
    const broken = await convertFileWithPictures('scan.tiff', Buffer.from('x'), () => Promise.reject(bug));
    expect(broken.defect).toEqual({ format: 'tiff', error: bug });
  });

  it('shows the card with no decoder, as the synchronous converter does', () => {
    const converted = convertFile('scan.tif', Buffer.from([0x49, 0x49, 0x2a, 0x00]));
    expect(converted.kind).toBe('image');
    expect(converted.files.map((file) => file.path)).toEqual(['scan.tif', 'index.html']);
  });

  it('reads a file at a path up to the picture limit, and keeps it copied from where it is', async () => {
    const copyFrom = { place: 'local' as const, path: path.join(path.sep, 'mock', 'scan.tif'), size: 1024 };
    const readBytes = vi.fn(() => Promise.resolve(Buffer.from('tiff')));
    const converted = await convertFileAt({ fileName: 'scan.tif', copyFrom, readBytes }, decoded);
    expect(readBytes).toHaveBeenCalledWith(MAX_PICTURE_FILE_BYTES);
    expect(converted.files[0]).toEqual({ path: 'scan.tif', copyFrom });
    expect(converted.readable).toBe('scan.png');
  });

  it('shows the card for a picture past the limit without reading it', async () => {
    const copyFrom = { place: 'local' as const, path: path.join(path.sep, 'mock', 'huge.tif'), size: MAX_PICTURE_FILE_BYTES + 1 };
    const readBytes = vi.fn(() => Promise.resolve(Buffer.alloc(0)));
    const converted = await convertFileAt({ fileName: 'huge.tif', copyFrom, readBytes }, decoded);
    expect(readBytes).not.toHaveBeenCalled();
    expect(converted.kind).toBe('image');
    expect(converted.files.map((file) => file.path)).toEqual(['huge.tif', 'index.html']);
  });
});
