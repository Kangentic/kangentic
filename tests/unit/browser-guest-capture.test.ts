/**
 * The Browser pane's bounds on a `<webview>` guest. A capture that never settles
 * left Send spinning with no error, so each wait on the guest has to end.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CAPTURE_RETRY_DELAY_MS,
  GUEST_CALL_TIMEOUT_MS,
  captureGuestFrame,
  captureGuestFrameWithRetry,
  withinTimeout,
} from '../../src/renderer/components/browser/guest-capture';
import type { NativeImageLike, WebviewElement } from '../../src/renderer/components/browser/webview-types';

function image(dataUrl: string): NativeImageLike {
  return { toDataURL: () => dataUrl, getSize: () => ({ width: 1, height: 1 }) } as NativeImageLike;
}

const PAINTED = image('data:image/png;base64,AAAA');
const BLANK = image('data:image/png;base64,');

const neverSettles = (): Promise<NativeImageLike> => new Promise<NativeImageLike>(() => {});

function guestWith(capturePage: () => Promise<NativeImageLike>): WebviewElement {
  return { capturePage } as unknown as WebviewElement;
}

describe('the Browser pane guest capture', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('gives up on a capture that never settles', async () => {
    const result = captureGuestFrame(guestWith(neverSettles));

    await vi.advanceTimersByTimeAsync(GUEST_CALL_TIMEOUT_MS);

    await expect(result).resolves.toBeNull();
  });

  it('ends after the last try when no capture ever settles', async () => {
    const capturePage = vi.fn(neverSettles);
    const result = captureGuestFrameWithRetry(guestWith(capturePage), 3);

    await vi.advanceTimersByTimeAsync(3 * GUEST_CALL_TIMEOUT_MS + 2 * CAPTURE_RETRY_DELAY_MS);

    await expect(result).resolves.toBeNull();
    expect(capturePage).toHaveBeenCalledTimes(3);
  });

  it('tries again after a hung capture and after a blank one', async () => {
    const capturePage = vi.fn<() => Promise<NativeImageLike>>()
      .mockImplementationOnce(neverSettles)
      .mockResolvedValueOnce(BLANK)
      .mockResolvedValue(PAINTED);
    const result = captureGuestFrameWithRetry(guestWith(capturePage), 3);

    await vi.advanceTimersByTimeAsync(GUEST_CALL_TIMEOUT_MS + 2 * CAPTURE_RETRY_DELAY_MS);

    await expect(result).resolves.toEqual({ image: PAINTED, dataUrl: 'data:image/png;base64,AAAA' });
    expect(capturePage).toHaveBeenCalledTimes(3);
  });

  it('passes a rejected capture through without another try', async () => {
    const capturePage = vi.fn(() => Promise.reject(new Error('guest went away')));

    await expect(captureGuestFrameWithRetry(guestWith(capturePage), 3)).rejects.toThrow('guest went away');
    expect(capturePage).toHaveBeenCalledTimes(1);
  });

  it('answers with the work when it settles in time, and null when it does not', async () => {
    await expect(withinTimeout(Promise.resolve('selected'))).resolves.toBe('selected');

    const hung = withinTimeout(new Promise<string>(() => {}));
    await vi.advanceTimersByTimeAsync(GUEST_CALL_TIMEOUT_MS);

    await expect(hung).resolves.toBeNull();
  });
});
