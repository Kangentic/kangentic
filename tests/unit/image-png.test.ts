/**
 * A captured picture as a PNG, encoded off main's thread (#1527). What a user loses if this goes:
 * main held for a quarter second at every picture an agent takes, or, worse, a picture that is
 * lost or has red and blue swapped when the thread or the platform is not what was assumed.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NativeImage } from 'electron';

const reportMock = vi.hoisted(() => vi.fn());
/** The pixel Chromium reads back for pure red on this platform. */
const redPixel = vi.hoisted(() => ({ bytes: [0, 0, 255, 255] }));

vi.mock('electron', () => ({
  nativeImage: { createFromBuffer: () => ({ toBitmap: () => Buffer.from(redPixel.bytes) }) },
  app: { isPackaged: false, getPath: () => '' },
}));
vi.mock('../../src/main/analytics/handled-report', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/analytics/handled-report')>();
  return { ...actual, createChokepointReporter: () => ({ report: reportMock, reset: vi.fn() }) };
});

import { imagePng, resetBitmapOrder } from '../../src/main/artifacts/local/image-png';
import { PictureThreadError, type BitmapEncoder } from '../../src/main/artifacts/local/picture/picture-thread-client';

const CHROMIUM_PNG = Buffer.from('encoded on main');
const THREAD_PNG = Buffer.from('encoded on the thread');

function picture(width: number, height: number, pixels = width * height * 4): { image: NativeImage; toPng: ReturnType<typeof vi.fn> } {
  const toPng = vi.fn(() => CHROMIUM_PNG);
  const image = { getSize: () => ({ width, height }), toBitmap: () => Buffer.alloc(pixels, 7), toPNG: toPng } as unknown as NativeImage;
  return { image, toPng };
}

describe('imagePng', () => {
  beforeEach(() => {
    reportMock.mockReset();
    redPixel.bytes = [0, 0, 255, 255];
    resetBitmapOrder();
  });

  it('hands the thread the pixels with their size and the order this platform holds them in', async () => {
    const encode = vi.fn<BitmapEncoder>(async () => THREAD_PNG);
    const { image, toPng } = picture(3, 2);
    expect(await imagePng(image, 'agent', encode)).toBe(THREAD_PNG);
    expect(encode).toHaveBeenCalledWith(Buffer.alloc(24, 7), { width: 3, height: 2, order: 'bgra' });
    expect(toPng).not.toHaveBeenCalled();

    redPixel.bytes = [255, 0, 0, 255];
    resetBitmapOrder();
    await imagePng(picture(1, 1).image, 'agent', encode);
    expect(encode).toHaveBeenLastCalledWith(Buffer.alloc(4, 7), { width: 1, height: 1, order: 'rgba' });
  });

  it('still makes the picture when the thread fails, and reports how it failed', async () => {
    const encode: BitmapEncoder = () => Promise.reject(new PictureThreadError('crash'));
    const { image, toPng } = picture(3, 2);
    expect(await imagePng(image, 'agent', encode)).toBe(CHROMIUM_PNG);
    expect(toPng).toHaveBeenCalledTimes(1);
    expect(reportMock).toHaveBeenCalledTimes(1);
    expect(reportMock.mock.calls[0][1]).toEqual({ tags: { stage: 'encode', thread_outcome: 'crash' }, detailTags: { caller: 'agent', ran_for: '<1s' }, level: 'warning' });

    reportMock.mockReset();
    const named: BitmapEncoder = () => Promise.reject(new PictureThreadError('failed', 'RangeError'));
    expect(await imagePng(picture(1, 1).image, 'copy', named)).toBe(CHROMIUM_PNG);
    expect(reportMock.mock.calls[0][1]).toEqual({ tags: { stage: 'encode', thread_outcome: 'failed', thread_error: 'RangeError' }, detailTags: { caller: 'copy', ran_for: '<1s' }, level: 'warning' });
  });

  it('leaves a picture to Chromium when its pixels are not its size, or red reads as neither order', async () => {
    const encode = vi.fn<BitmapEncoder>(async () => THREAD_PNG);
    // An image with a second scale of its own. A capture's size counts its pixels, at every display scale.
    expect(await imagePng(picture(3, 2, 54).image, 'agent', encode)).toBe(CHROMIUM_PNG);
    expect(await imagePng(picture(0, 0, 0).image, 'agent', encode)).toBe(CHROMIUM_PNG);

    redPixel.bytes = [0, 255, 0, 255];
    resetBitmapOrder();
    expect(await imagePng(picture(3, 2).image, 'agent', encode)).toBe(CHROMIUM_PNG);
    expect(encode).not.toHaveBeenCalled();
    expect(reportMock).not.toHaveBeenCalled();
  });
});
