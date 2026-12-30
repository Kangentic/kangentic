/**
 * How analytics.ts feeds the Umami client (src/main/analytics/analytics.ts).
 *
 * What the dashboards lose if these go: an event that never reaches Umami, an
 * event sent before the install id is known (a made-up visitor), telemetry
 * opt-out ignored, or a second client-id call that
 * restarts the client and sends the page view and the queue twice.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  netRequest: vi.fn(),
  sentBodies: [] as Array<{ type: string; payload: Record<string, unknown> }>,
  app: {
    isPackaged: false,
    whenReady: () => Promise.resolve(),
    getVersion: () => '9.9.9',
    getLocale: () => 'fr-FR',
  },
}));

vi.mock('electron', () => ({ app: mocks.app, net: { request: mocks.netRequest } }));

/** Let the already-resolved whenReady callback run. */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function sentEventNames(): Array<string | undefined> {
  return mocks.sentBodies.map((body) => body.payload.name as string | undefined);
}

describe('analytics.ts feeds Umami', () => {
  const originalTelemetry = process.env.KANGENTIC_TELEMETRY;

  beforeEach(() => {
    vi.resetModules();
    mocks.netRequest.mockReset();
    mocks.sentBodies.length = 0;
    mocks.app.isPackaged = false;
    mocks.netRequest.mockImplementation(() => ({
      setHeader: vi.fn(),
      on: vi.fn(),
      once: vi.fn(),
      end: (serialized: string) => {
        mocks.sentBodies.push(JSON.parse(serialized));
      },
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    if (originalTelemetry === undefined) delete process.env.KANGENTIC_TELEMETRY;
    else process.env.KANGENTIC_TELEMETRY = originalTelemetry;
  });

  it('holds an event until the install id is set, then posts a page view and the event under that id', async () => {
    process.env.KANGENTIC_TELEMETRY = '1';
    const analytics = await import('../../src/main/analytics/analytics');
    analytics.initAnalytics();

    analytics.trackEvent('x', { a: 1 });
    await settle();
    expect(mocks.sentBodies).toEqual([]);

    analytics.setAnalyticsClientId('install-1');
    await settle();

    expect(sentEventNames()).toEqual([undefined, 'x']);
    for (const body of mocks.sentBodies) {
      expect(body.type).toBe('event');
      expect(body.payload.id).toBe('install-1');
      expect(body.payload.url).toBe('/9.9.9');
      expect(body.payload.language).toBe('fr-FR');
    }
    expect(mocks.sentBodies[1].payload.data).toEqual({ a: 1 });
    expect(mocks.netRequest).toHaveBeenCalledWith(expect.objectContaining({
      method: 'POST',
      url: expect.stringMatching(/\/api\/send$/),
    }));
  });

  it('posts nothing to Umami when telemetry is disabled', async () => {
    process.env.KANGENTIC_TELEMETRY = '0';
    const analytics = await import('../../src/main/analytics/analytics');
    analytics.initAnalytics();

    analytics.trackEvent('x', { a: 1 });
    analytics.setAnalyticsClientId('install-1');
    analytics.trackEvent('y');
    await settle();

    expect(mocks.sentBodies).toEqual([]);
    expect(mocks.netRequest).not.toHaveBeenCalled();
  });

  it('does not start the client again on a second setAnalyticsClientId', async () => {
    process.env.KANGENTIC_TELEMETRY = '1';
    const analytics = await import('../../src/main/analytics/analytics');
    analytics.initAnalytics();
    analytics.trackEvent('x');

    analytics.setAnalyticsClientId('install-1');
    analytics.setAnalyticsClientId('install-2');
    await settle();

    expect(sentEventNames()).toEqual([undefined, 'x']);
    expect(mocks.sentBodies.every((body) => body.payload.id === 'install-1')).toBe(true);
  });

  it('posts a tracked event directly once started', async () => {
    process.env.KANGENTIC_TELEMETRY = '1';
    const analytics = await import('../../src/main/analytics/analytics');
    analytics.initAnalytics();
    analytics.setAnalyticsClientId('install-1');
    await settle();
    expect(mocks.sentBodies).toEqual([]);

    analytics.trackEvent('later', { b: 'two' });

    // The hour's page view leads the first event after start.
    expect(sentEventNames()).toEqual([undefined, 'later']);
    expect(mocks.sentBodies[1].payload.id).toBe('install-1');
    expect(mocks.sentBodies[1].payload.data).toEqual({ b: 'two' });

    analytics.trackEvent('again');
    expect(sentEventNames()).toEqual([undefined, 'later', 'again']);
  });

  /** A launch as index.ts does it, with one tracked event. */
  async function launchAndTrack(): Promise<void> {
    const analytics = await import('../../src/main/analytics/analytics');
    analytics.initAnalytics();
    analytics.setAnalyticsClientId('install-1');
    analytics.trackEvent('x');
    await settle();
  }

  // GitHub #1401: a copy someone packaged from source reported as an install.
  // The build constant is false under vitest, as it is in such a copy.
  describe('which builds send by default', () => {
    it('sends nothing from a packaged copy our release workflow did not build', async () => {
      delete process.env.KANGENTIC_TELEMETRY;
      mocks.app.isPackaged = true;

      await launchAndTrack();

      expect(mocks.netRequest).not.toHaveBeenCalled();
    });

    it('sends from a packaged build our release workflow made', async () => {
      delete process.env.KANGENTIC_TELEMETRY;
      mocks.app.isPackaged = true;
      vi.stubGlobal('__KANGENTIC_OFFICIAL_BUILD__', true);

      await launchAndTrack();

      expect(sentEventNames()).toEqual([undefined, 'x']);
    });

    it('sends nothing from that build when KANGENTIC_TELEMETRY=0 turns it off', async () => {
      process.env.KANGENTIC_TELEMETRY = '0';
      mocks.app.isPackaged = true;
      vi.stubGlobal('__KANGENTIC_OFFICIAL_BUILD__', true);

      await launchAndTrack();

      expect(mocks.netRequest).not.toHaveBeenCalled();
    });

    it('still sends from a copy packaged from source when KANGENTIC_TELEMETRY=1 turns it on', async () => {
      process.env.KANGENTIC_TELEMETRY = '1';
      mocks.app.isPackaged = true;

      await launchAndTrack();

      expect(sentEventNames()).toEqual([undefined, 'x']);
    });
  });
});
