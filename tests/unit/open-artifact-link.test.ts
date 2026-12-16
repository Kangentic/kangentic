/**
 * Opening a link in the Artifacts view (#1470): the cases where no view is left
 * to say a copy failed, so a toast has to. The view's own states are in
 * tests/ui/artifacts-view.spec.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CONFIG } from '../../src/shared/types';

const snapshotOriginal = vi.fn(async () => { throw new Error('That is not a web address.'); });

// The stores read window.electronAPI, so the stub is in place before they load.
vi.stubGlobal('window', {
  electronAPI: {
    config: { set: vi.fn(), get: async () => DEFAULT_CONFIG, getGlobal: async () => DEFAULT_CONFIG, getProjectOverrides: async () => null },
    projects: { list: async () => [] },
    localArtifacts: { snapshotOriginal },
  },
});

const { copyArtifactLink, openArtifactLink } = await import('../../src/renderer/components/artifacts/view/open-artifact-link');
const { localArtifactsKey, useLocalArtifactsStore } = await import('../../src/renderer/stores/local-artifacts-store');
const { useSessionStore } = await import('../../src/renderer/stores/session-store');
const { useToastStore } = await import('../../src/renderer/stores/toast-store');

const failureToast = expect.objectContaining({
  title: 'Couldn\'t bring it in',
  message: 'That is not a web address.',
  variant: 'error',
});

describe('a link copy that fails', () => {
  beforeEach(() => {
    useToastStore.setState({ toasts: [] });
    useSessionStore.setState({ artifactsLink: {} });
    useLocalArtifactsStore.setState({ byKey: {}, linkCopies: {} });
  });

  // Closing the task window keeps the link for the next open, but nothing shows the failure now.
  it('is said in a toast once the view is gone, though the task still has that link open', async () => {
    useSessionStore.getState().setArtifactsLink('t1', 'https://example.test/pricing');

    await copyArtifactLink('p1', 't1', 'https://example.test/pricing', { showsLive: true });

    expect(useToastStore.getState().toasts).toEqual([failureToast]);
  });

  it('opens no view for text that is no web address, and says why in a toast', async () => {
    // The overview the text was typed into is up, which is what holds the task here.
    useLocalArtifactsStore.setState({ byKey: { [localArtifactsKey('p1', 't1')]: { artifacts: [], failed: false } } });

    openArtifactLink('p1', 't1', 'not a link');

    expect(useSessionStore.getState().artifactsLink['t1']).toBeUndefined();
    await vi.waitFor(() => expect(useToastStore.getState().toasts).toEqual([failureToast]));
  });
});
