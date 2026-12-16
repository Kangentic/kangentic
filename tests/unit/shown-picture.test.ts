import { describe, it, expect } from 'vitest';
import type { NativeImage } from 'electron';
import { shownPicture } from '../../src/main/artifacts/local/shown-picture';

/**
 * The picture an agent sees in kangentic_artifact_picture's own answer. One too large breaks more
 * than itself: Claude refuses a side past 2000 px once a conversation holds many pictures, and an
 * answer past 1 MiB never reaches an agent on a host.
 */

const sizes = { png: 1_000, jpeg: 1_000 };

function image(width: number, height: number): NativeImage {
  return {
    getSize: () => ({ width, height }),
    resize: (to: { width: number; height: number }) => image(to.width, to.height),
    toPNG: () => Buffer.alloc(sizes.png, 'p'),
    toJPEG: () => Buffer.alloc(sizes.jpeg, 'j'),
  } as unknown as NativeImage;
}

const shown = (width: number, height: number, bytes: { png: number; jpeg?: number }, overLink = false) => {
  Object.assign(sizes, { jpeg: 1_000, ...bytes });
  return shownPicture(image(width, height), Buffer.alloc(bytes.png, 'p'), overLink);
};

describe('shownPicture', () => {
  it('keeps a picture that fits as it is, and brings the longest side of a larger one to 2000', () => {
    expect(shown(1280, 640, { png: 1_000 })).toMatchObject({ width: 1280, height: 640, mimeType: 'image/png' });
    expect(shown(3840, 900, { png: 1_000 })).toMatchObject({ width: 2000, height: 469 });
    expect(shown(1280, 6400, { png: 1_000 })).toMatchObject({ width: 400, height: 2000 });
  });

  it('goes as a JPEG when the PNG is too large, and not at all when that is too', () => {
    expect(shown(1280, 640, { png: 4_000_000 })).toMatchObject({ mimeType: 'image/jpeg' });
    expect(shown(1280, 640, { png: 4_000_000, jpeg: 4_000_000 })).toBeNull();
  });

  it('stays under the 1 MiB an answer to a host may hold, base64 included', () => {
    expect(shown(1280, 640, { png: 800_000 })).toMatchObject({ mimeType: 'image/png' });
    const overLink = shown(1280, 640, { png: 800_000, jpeg: 700_000 }, true);
    expect(overLink).toMatchObject({ mimeType: 'image/jpeg' });
    expect(overLink?.base64.length).toBeLessThan(1024 * 1024);
  });
});
