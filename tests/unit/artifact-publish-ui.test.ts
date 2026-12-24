/**
 * The Publish button's state and the toasts a Publish ends with (#1370 [85], 84A, 89B).
 * Both are pure: the button and App.tsx's push only read them.
 */
import { describe, expect, it, vi } from 'vitest';
import { publishButtonState } from '../../src/renderer/components/artifacts/view/publish-button-state';
import { publishEndedToast, showPublishButton } from '../../src/renderer/components/artifacts/publish-toasts';
import type { ArtifactPublishEndedEvent } from '../../src/shared/types';
import { evaluateTwice } from './helpers/hot-module';

const PAGE = 'https://claude.ai/artifact/AbCdEf123456';
const PUBLISHED_V4 = { url: PAGE, version: 4, accountId: 'account-1', publishedAt: '2026-12-11T10:00:00.000Z' };

describe('publishButtonState', () => {
  it('names the version on screen', () => {
    expect(publishButtonState({ canPublish: true, pdf: false, shown: 5, published: PUBLISHED_V4, publishingVersion: undefined }))
      .toEqual({ kind: 'publish', version: 5 });
  });

  it('reads Published when the version on screen is the one on the web', () => {
    expect(publishButtonState({ canPublish: true, pdf: false, shown: 4, published: PUBLISHED_V4, publishingVersion: undefined }))
      .toEqual({ kind: 'published', version: 4, url: PAGE });
  });

  it('shows a running Publish whatever version is on screen', () => {
    expect(publishButtonState({ canPublish: true, pdf: false, shown: 5, published: PUBLISHED_V4, publishingVersion: 3 }))
      .toEqual({ kind: 'publishing', version: 3 });
  });

  it('shows nothing without a Design agent that can publish', () => {
    expect(publishButtonState({ canPublish: false, pdf: false, shown: 4, published: PUBLISHED_V4, publishingVersion: undefined })).toBeNull();
  });

  it('never offers to publish a PDF, which a published page cannot show', () => {
    expect(publishButtonState({ canPublish: true, pdf: true, shown: 1, published: undefined, publishingVersion: undefined })).toBeNull();
  });

  it('never offers to publish the Original', () => {
    expect(publishButtonState({ canPublish: true, pdf: false, shown: 'original', published: undefined, publishingVersion: undefined })).toBeNull();
  });
});

function ended(overrides: Partial<ArtifactPublishEndedEvent>): ArtifactPublishEndedEvent {
  return {
    projectId: 'p1', taskId: 't1', artifactId: 'a1', version: 4,
    artifactName: 'Checkout canvas', taskTitle: 'Redesign the checkout', buttonShown: false,
    outcome: 'published', url: PAGE,
    ...overrides,
  };
}

describe('publishEndedToast', () => {
  const options = (projectName: string | null = null) => ({ projectName, openPage: vi.fn(), retry: vi.fn() });

  it('names the artifact, its version and its task, and opens the page on a click', () => {
    const toastOptions = options();
    const toast = publishEndedToast(ended({}), false, toastOptions);
    expect(toast).toMatchObject({ title: 'Published Checkout canvas', titleTag: 'v4', message: '"Redesign the checkout"', variant: 'success' });
    expect(toast?.persistent).toBeFalsy();
    toast?.onOpen?.();
    expect(toastOptions.openPage).toHaveBeenCalledWith(PAGE);
  });

  it('names the project when it is not the one open', () => {
    expect(publishEndedToast(ended({}), false, options('Storefront'))?.message).toBe('"Redesign the checkout" in Storefront');
  });

  it('raises no success toast while the button for that version is on screen', () => {
    expect(publishEndedToast(ended({}), true, options())).toBeNull();
  });

  it('raises a failure toast even with the button on screen, with the reason and Retry', () => {
    const toastOptions = options('Storefront');
    const toast = publishEndedToast(ended({ outcome: 'failed', url: undefined, failure: 'agent-exited' }), true, toastOptions);
    expect(toast).toMatchObject({
      title: "Couldn't publish Checkout canvas",
      titleTag: 'v4',
      message: '"Redesign the checkout" in Storefront. The Designer stopped before it published.',
      variant: 'error',
      persistent: true,
    });
    if (toast?.persistent !== true) throw new Error('expected a persistent toast');
    toast.action?.onClick();
    expect(toastOptions.retry).toHaveBeenCalledOnce();
  });

  it('gives each failure its own reason', () => {
    const reasons = (['no-link', 'agent-exited', 'timed-out', 'not-saved'] as const)
      .map((failure) => publishEndedToast(ended({ outcome: 'failed', failure }), false, options())?.message);
    expect(new Set(reasons).size).toBe(4);
  });
});

// The publisher holds the toast only for a button main knows is on screen, and a production build
// has no StrictMode remount to send the report again, so the first mount has to reach main itself.
describe('showPublishButton', () => {
  it('tells main when a button first shows and once the last one for that version goes', async () => {
    const showPublishButtons = vi.fn((_keys: string[]) => Promise.resolve());
    vi.stubGlobal('window', { electronAPI: { localArtifacts: { showPublishButtons } } });
    try {
      const removeFirst = showPublishButton('project-1', 'task-1', 'artifact-1', 4);
      await Promise.resolve();
      expect(showPublishButtons.mock.calls).toEqual([[['project-1:task-1:artifact-1:4']]]);

      const removeSecond = showPublishButton('project-1', 'task-1', 'artifact-1', 4);
      await Promise.resolve();
      expect(showPublishButtons).toHaveBeenCalledTimes(1);

      removeFirst();
      await Promise.resolve();
      expect(showPublishButtons).toHaveBeenCalledTimes(1);

      removeSecond();
      await Promise.resolve();
      expect(showPublishButtons.mock.calls).toEqual([[['project-1:task-1:artifact-1:4']], [[]]]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

// A Publish button mounted before a hot update keeps the first copy, and main is told one set.
describe('showPublishButton across a hot update', () => {
  it('reports the buttons both copies show in one set', async () => {
    const showPublishButtons = vi.fn((_keys: string[]) => Promise.resolve());
    vi.stubGlobal('window', { electronAPI: { localArtifacts: { showPublishButtons } } });
    try {
      const { first, second } = await evaluateTwice<typeof import('../../src/renderer/components/artifacts/publish-toasts')>(
        'src/renderer/components/artifacts/publish-toasts.ts',
      );
      first.showPublishButton('project-1', 'task-1', 'artifact-1', 4);
      await Promise.resolve();
      second.showPublishButton('project-1', 'task-1', 'artifact-2', 1);
      await Promise.resolve();
      expect(showPublishButtons).toHaveBeenLastCalledWith(['project-1:task-1:artifact-1:4', 'project-1:task-1:artifact-2:1']);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
