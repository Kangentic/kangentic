/**
 * An HEIC added to an artifact (#1370 [43]) is shown through a PNG made from it,
 * the file itself kept as given. These tests run the real decoder (libheif-js on
 * a synthetic HEIC fixture), read back the PNG the encoder writes, and drive the
 * thread client and the converter's picture branch. A TIFF is a file card.
 */

import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bitmapPicture, decodeHeic, encodePng, fittedSize, pictureToPng, pngThatFits, scaleDown, type RgbaPicture } from '../../src/main/artifacts/local/picture/picture-decode';
import { MAX_PICTURE_FILE_BYTES, PictureFileError, type PictureDecoder } from '../../src/main/artifacts/local/picture/picture-formats';
import { PictureThreadError, createPictureThreads, type PictureThread } from '../../src/main/artifacts/local/picture/picture-thread-client';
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

describe('fitting the PNG to its limits', () => {
  it('scales a large picture to the longest edge, and further until the PNG fits', () => {
    const fitted = pngThatFits(gradient(400, 200), { ...LIMITS, maxEdge: 100 });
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
    const shrunk = pngThatFits(noise, { ...LIMITS, maxPngBytes: limit });
    expect(shrunk.width).toBe(420);
    expect(shrunk.png.length).toBeLessThanOrEqual(limit);
  });

  it('fails, as a bug and not the person\'s file, when no PNG can fit', () => {
    let failure: unknown;
    try {
      pngThatFits(gradient(400, 400), { ...LIMITS, maxPngBytes: 10 });
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({ message: expect.stringContaining('does not fit') });
    expect(failure).not.toBeInstanceOf(PictureFileError);
  });
});

describe('decoding an HEIC', () => {
  it('reads the synthetic gradient through libheif-js', async () => {
    const converted = await pictureToPng(new Uint8Array(fs.readFileSync(HEIC_FIXTURE)), LIMITS);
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

  it('refuses a file that is not an HEIC, and one past the pixel limit, as the person\'s file', async () => {
    await expect(decodeHeic(new Uint8Array(Buffer.from('no ftyp box here')), LIMITS)).rejects.toBeInstanceOf(PictureFileError);
    const truncated = new Uint8Array(fs.readFileSync(HEIC_FIXTURE).subarray(0, 40));
    await expect(decodeHeic(truncated, LIMITS)).rejects.toBeInstanceOf(PictureFileError);
    const whole = new Uint8Array(fs.readFileSync(HEIC_FIXTURE));
    await expect(decodeHeic(whole, { ...LIMITS, maxPixels: 64 * 48 - 1 })).rejects.toBeInstanceOf(PictureFileError);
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
    const { decode, encode } = createPictureThreads((request) => {
      const thread = new FakeThread(request);
      threads.push(thread);
      return thread;
    }, { decodeTimeoutMs: 60_000, encodeTimeoutMs: 1_000 });
    return { decode, encode, threads };
  }

  it('hands the thread the bytes, resolves its PNG and ends the thread', async () => {
    const { decode, threads } = clientWithThreads();
    const pending = decode(Buffer.from('heic bytes'));
    await vi.waitFor(() => expect(threads).toHaveLength(1));
    expect(Buffer.from(threads[0].request.bytes).toString()).toBe('heic bytes');
    threads[0].emit('message', { type: 'picture', png: new Uint8Array([1, 2, 3]), width: 4, height: 5 });
    await expect(pending).resolves.toEqual({ png: Buffer.from([1, 2, 3]), width: 4, height: 5 });
    expect(threads[0].terminate).toHaveBeenCalledTimes(1);
  });

  it('turns each way a thread can fail into the error the converter sorts on', async () => {
    const { decode, threads } = clientWithThreads();
    const unreadable = decode(Buffer.from('a'));
    await vi.waitFor(() => expect(threads).toHaveLength(1));
    threads[0].emit('message', { type: 'unreadable' });
    await expect(unreadable).rejects.toBeInstanceOf(PictureFileError);

    const failed = decode(Buffer.from('b'));
    await vi.waitFor(() => expect(threads).toHaveLength(2));
    threads[1].emit('message', { type: 'failed', errorName: 'RangeError' });
    await expect(failed).rejects.toMatchObject({ outcome: 'failed', threadErrorName: 'RangeError' });

    const crashed = decode(Buffer.from('c'));
    await vi.waitFor(() => expect(threads).toHaveLength(3));
    threads[2].emit('exit', 1);
    await expect(crashed).rejects.toMatchObject({ outcome: 'crash' });
    await expect(crashed).rejects.toBeInstanceOf(PictureThreadError);
  });

  it('ends a thread that runs out of time', async () => {
    vi.useFakeTimers();
    const { decode, threads } = clientWithThreads();
    const pending = decode(Buffer.from('slow'));
    const outcome = expect(pending).rejects.toMatchObject({ outcome: 'timeout' });
    await vi.advanceTimersByTimeAsync(0);
    expect(threads).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_000);
    await outcome;
    expect(threads[0].terminate).toHaveBeenCalledTimes(1);
  });

  it('decodes one picture at a time', async () => {
    const { decode, threads } = clientWithThreads();
    const first = decode(Buffer.from('first'));
    const second = decode(Buffer.from('second'));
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

  it('encodes a bitmap main holds while a decode still runs, one encode at a time (#1527)', async () => {
    const { decode, encode, threads } = clientWithThreads();
    const decoding = decode(Buffer.from('heic bytes'));
    const encoding = encode(Buffer.from([1, 2, 3, 255]), { width: 1, height: 1, order: 'bgra' });
    const failed = encode(Buffer.from([0, 0, 0, 0]), { width: 1, height: 1, order: 'rgba' });
    await vi.waitFor(() => expect(threads).toHaveLength(2));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(threads).toHaveLength(2);
    expect(threads[0].request.bitmap).toBeUndefined();
    expect(threads[1].request).toEqual({ bytes: new Uint8Array([1, 2, 3, 255]), bitmap: { width: 1, height: 1, order: 'bgra' } });
    threads[1].emit('message', { type: 'picture', png: new Uint8Array([8, 9]), width: 1, height: 1 });
    await expect(encoding).resolves.toEqual(Buffer.from([8, 9]));

    await vi.waitFor(() => expect(threads).toHaveLength(3));
    threads[2].emit('message', { type: 'failed', errorName: 'RangeError' });
    await expect(failed).rejects.toMatchObject({ outcome: 'failed', threadErrorName: 'RangeError' });
    threads[0].emit('message', { type: 'picture', png: new Uint8Array([7]), width: 2, height: 2 });
    await expect(decoding).resolves.toMatchObject({ width: 2 });
  });

  it('gives an encode up long before a decode, so the caller falls back to Chromium (#1527)', async () => {
    vi.useFakeTimers();
    const { decode, encode, threads } = clientWithThreads();
    const decoding = decode(Buffer.from('heic bytes'));
    const encoding = expect(encode(Buffer.from([1, 2, 3, 255]), { width: 1, height: 1, order: 'bgra' })).rejects.toMatchObject({ outcome: 'timeout' });
    await vi.advanceTimersByTimeAsync(1_000);
    await encoding;
    expect(threads[1].terminate).toHaveBeenCalledTimes(1);
    expect(threads[0].terminate).not.toHaveBeenCalled();
    threads[0].emit('message', { type: 'picture', png: new Uint8Array([7]), width: 2, height: 2 });
    await expect(decoding).resolves.toMatchObject({ width: 2 });
  });
});

describe('a bitmap as the picture the encoder takes', () => {
  it('puts red and blue in their places, and takes each color back out of its alpha', () => {
    // Chromium holds a pixel with its colors already multiplied by its alpha.
    const half = (value: number) => Math.round((value * 128) / 255);
    const bgra = new Uint8Array([
      30, 20, 10, 255,
      half(30), half(20), half(10), 128,
      0, 0, 0, 0,
    ]);
    const picture = bitmapPicture(bgra, { width: 3, height: 1, order: 'bgra' });
    expect([...picture.rgba.subarray(0, 4)]).toEqual([10, 20, 30, 255]);
    expect([...picture.rgba.subarray(4, 8)]).toEqual([10, 20, 30, 128]);
    expect([...picture.rgba.subarray(8, 12)]).toEqual([0, 0, 0, 0]);
    const rgba = bitmapPicture(new Uint8Array([10, 20, 30, 255]), { width: 1, height: 1, order: 'rgba' });
    expect([...rgba.rgba]).toEqual([10, 20, 30, 255]);
  });

  it('is the picture the PNG decodes back to', () => {
    const bitmap = new Uint8Array(4 * 4 * 4);
    for (let pixel = 0; pixel < 16; pixel += 1) bitmap.set([pixel * 3, pixel * 7, pixel * 11, 255], pixel * 4);
    const read = readPng(encodePng(bitmapPicture(Uint8Array.from(bitmap), { width: 4, height: 4, order: 'bgra' })));
    for (let pixel = 0; pixel < 16; pixel += 1) {
      expect([...read.rgba.subarray(pixel * 4, pixel * 4 + 4)]).toEqual([pixel * 11, pixel * 7, pixel * 3, 255]);
    }
  });

  it('refuses pixels that do not match their size, so a wrong size never becomes a wrong picture', () => {
    expect(() => bitmapPicture(new Uint8Array(12), { width: 2, height: 2, order: 'rgba' })).toThrow('does not match');
  });
});

describe('the real picture thread', () => {
  it('encodes a bitmap main holds into a PNG of the same pixels (#1527)', async () => {
    const esbuild = await import('esbuild');
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-picture-thread-encode-'));
    try {
      const bundle = path.join(folder, 'artifact-picture-thread.js');
      await esbuild.build({
        bundle: true,
        platform: 'node',
        format: 'cjs',
        // Loaded only to decode an HEIC, which an encode never does.
        external: ['libheif-js'],
        entryPoints: [path.join(__dirname, '..', '..', 'src', 'main', 'artifacts', 'local', 'picture', 'picture-thread-entry.ts')],
        outfile: bundle,
        logLevel: 'silent',
      });
      // A loaded CI runner may take well past the app's 5 s to start a thread.
      const { encode } = createPictureThreads((request) => new Worker(bundle, { workerData: request }), { encodeTimeoutMs: 30_000 });
      const bitmap = Buffer.from([30, 20, 10, 255, 200, 100, 50, 255, 0, 0, 255, 255, 255, 0, 0, 255]);
      const read = readPng(await encode(bitmap, { width: 2, height: 2, order: 'bgra' }));
      expect([read.width, read.height]).toEqual([2, 2]);
      expect([...read.rgba]).toEqual([10, 20, 30, 255, 50, 100, 200, 255, 255, 0, 0, 255, 0, 0, 255, 255]);
    } finally {
      fs.rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
    }
  }, 60_000);
});

describe('an HEIC as an artifact', () => {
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
    const unreadable = await convertFileWithPictures('photo.heic', Buffer.from('x'), () => Promise.reject(new PictureFileError('damaged')));
    expect(unreadable.kind).toBe('image');
    expect(unreadable.files.map((file) => file.path)).toEqual(['photo.heic', 'index.html']);
    expect(unreadable.defect).toBeUndefined();
    const bug = new TypeError('decoder bug');
    const broken = await convertFileWithPictures('photo.heic', Buffer.from('x'), () => Promise.reject(bug));
    expect(broken.defect).toEqual({ format: 'heic', error: bug });
  });

  it('shows the card with no decoder, as the synchronous converter does', () => {
    const converted = convertFile('photo.heif', Buffer.from('heif'));
    expect(converted.kind).toBe('image');
    expect(converted.files.map((file) => file.path)).toEqual(['photo.heif', 'index.html']);
  });

  it('reads a file at a path up to the picture limit, and keeps it copied from where it is', async () => {
    const copyFrom = { place: 'local' as const, path: path.join(path.sep, 'mock', 'photo.heic'), size: 1024 };
    const readBytes = vi.fn(() => Promise.resolve(Buffer.from('heic')));
    const converted = await convertFileAt({ fileName: 'photo.heic', copyFrom, readBytes }, decoded);
    expect(readBytes).toHaveBeenCalledWith(MAX_PICTURE_FILE_BYTES);
    expect(converted.files[0]).toEqual({ path: 'photo.heic', copyFrom });
    expect(converted.readable).toBe('photo.png');
  });

  it('shows the card for a picture past the limit without reading it', async () => {
    const copyFrom = { place: 'local' as const, path: path.join(path.sep, 'mock', 'huge.heic'), size: MAX_PICTURE_FILE_BYTES + 1 };
    const readBytes = vi.fn(() => Promise.resolve(Buffer.alloc(0)));
    const converted = await convertFileAt({ fileName: 'huge.heic', copyFrom, readBytes }, decoded);
    expect(readBytes).not.toHaveBeenCalled();
    expect(converted.kind).toBe('image');
    expect(converted.files.map((file) => file.path)).toEqual(['huge.heic', 'index.html']);
  });
});

describe('a TIFF as an artifact', () => {
  it('is kept beside its file card, never handed to the decoder', async () => {
    const decode = vi.fn<PictureDecoder>();
    for (const [fileName, header] of [['scan.tif', [0x49, 0x49, 0x2a, 0x00]], ['Scan.TIFF', [0x4d, 0x4d, 0x00, 0x2a]]] as const) {
      const bytes = Buffer.from(header);
      const copyFrom = { place: 'local' as const, path: path.join(path.sep, 'mock', fileName), size: bytes.length };
      const given = await convertFileWithPictures(fileName, bytes, decode);
      const atPath = await convertFileAt({ fileName, copyFrom, readBytes: () => Promise.resolve(bytes) }, decode);
      for (const converted of [given, atPath]) {
        expect(converted.kind).toBe('file');
        expect(converted.files.map((file) => file.path)).toEqual([fileName, 'index.html']);
        const page = converted.files[1];
        expect('bytes' in page && page.bytes.toString()).toContain('class="card"');
      }
    }
    expect(decode).not.toHaveBeenCalled();
  });
});
