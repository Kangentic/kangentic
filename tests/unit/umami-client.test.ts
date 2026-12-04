/**
 * The desktop's Umami client (src/main/analytics/umami.ts).
 *
 * What a user of the dashboards loses if these go: Umami counts a day's users
 * from that day's page views only, so a client that stops sending the hour's
 * page view drops every install that only sent events that day; and a client
 * that sends before the install id is known counts a made-up visitor per
 * launch. The install id must also ride only as Umami's `id`, never again in
 * the event data, or the server's 13-month id swap leaves a copy behind.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

// `throwOnRequest` is a plain function, not a vi.fn implementation: vitest fails
// a test on an error a mock throws even when the code under test catches it.
const netMocks = vi.hoisted(() => ({ request: vi.fn(), throwOnRequest: null as Error | null, thrownCount: 0 }));
vi.mock('electron', () => ({
  net: {
    request: (...requestArguments: unknown[]) => {
      if (netMocks.throwOnRequest) {
        netMocks.thrownCount += 1;
        throw netMocks.throwOnRequest;
      }
      return netMocks.request(...requestArguments);
    },
  },
}));

import {
  UmamiClient,
  UMAMI_DESKTOP_HOSTNAME,
  UMAMI_DESKTOP_WEBSITE_ID,
  buildUmamiPayload,
  buildUmamiUserAgent,
  hourKey,
  needsPageView,
  postToUmami,
  resolveUmamiUrl,
  type UmamiSendBody,
} from '../../src/main/analytics/umami';

import { buildOperatingSystemProps, macProductVersion, parseOsRelease } from '../../src/main/analytics/os-props';

const context = { clientId: 'install-1', version: '0.70.0', language: 'en-US' };

// The imported Aptabase history carries Aptabase's own OS values, so the live
// app_launch must send the same ones or one OS splits into two rows.
describe('app_launch OS props match what Aptabase reported', () => {
  const noRelease = { name: null, versionId: null };

  it('sends Windows with the kernel release and macOS with its product version', () => {
    expect(buildOperatingSystemProps('win32', '10.0.26100', '10.0.26100', noRelease)).toEqual({ osName: 'Windows', osVersion: '10.0.26100' });
    expect(buildOperatingSystemProps('darwin', '25.1.0', '15.1.0', noRelease)).toEqual({ osName: 'macOS', osVersion: '15.1' });
  });

  it('sends the distro name and version on Linux, and plain Linux without os-release', () => {
    expect(buildOperatingSystemProps('linux', '6.8.0', '6.8.0', { name: 'Ubuntu', versionId: '24.04' })).toEqual({ osName: 'Ubuntu', osVersion: '24.04' });
    expect(buildOperatingSystemProps('linux', '6.8.0', '6.8.0', noRelease)).toEqual({ osName: 'Linux', osVersion: '' });
  });

  it('prints the macOS version the way sw_vers does', () => {
    expect(macProductVersion('15.1.0')).toBe('15.1');
    expect(macProductVersion('15.1.1')).toBe('15.1.1');
    expect(macProductVersion('26.0.0')).toBe('26.0');
  });

  it('reads NAME and VERSION_ID from os-release, quoted or not', () => {
    expect(parseOsRelease('PRETTY_NAME="Ubuntu 24.04"\nNAME="Ubuntu"\nVERSION_ID="24.04"\n')).toEqual({ name: 'Ubuntu', versionId: '24.04' });
    expect(parseOsRelease('NAME=Fedora Linux\nVERSION_ID=41\n')).toEqual({ name: 'Fedora Linux', versionId: '41' });
    expect(parseOsRelease('ID=arch\n')).toEqual({ name: null, versionId: null });
  });
});

describe('buildUmamiUserAgent', () => {
  it('names each platform the way Chrome does, so Umami reads Windows 10, Mac OS and Linux', () => {
    expect(buildUmamiUserAgent('win32', 'x64', '140.0.0.0')).toContain('(Windows NT 10.0; Win64; x64)');
    expect(buildUmamiUserAgent('win32', 'arm64', '140.0.0.0')).toContain('(Windows NT 10.0; ARM64)');
    expect(buildUmamiUserAgent('darwin', 'arm64', '140.0.0.0')).toContain('(Macintosh; Intel Mac OS X 10_15_7)');
    expect(buildUmamiUserAgent('linux', 'x64', '140.0.0.0')).toContain('(X11; Linux x86_64)');
    expect(buildUmamiUserAgent('linux', 'arm64', '140.0.0.0')).toContain('(X11; Linux aarch64)');
  });

  it('reads as Chrome and carries no Electron token', () => {
    const userAgent = buildUmamiUserAgent('win32', 'x64', '140.0.7339.80');
    expect(userAgent).toMatch(/^Mozilla\/5\.0 .* Chrome\/140\.0\.7339\.80 Safari\/537\.36$/);
    expect(userAgent).not.toMatch(/Electron|Kangentic/i);
  });
});

describe('buildUmamiPayload', () => {
  it('builds a page view with no name and no data, at the version as its path', () => {
    expect(buildUmamiPayload(context)).toEqual({
      website: UMAMI_DESKTOP_WEBSITE_ID,
      hostname: UMAMI_DESKTOP_HOSTNAME,
      url: '/0.70.0',
      title: 'Kangentic 0.70.0',
      language: 'en-US',
      id: 'install-1',
    });
  });

  it('keeps the install id out of the event data, since it already rides as id', () => {
    const payload = buildUmamiPayload(context, 'app_launch', { platform: 'win32', clientId: 'install-1', count: 2 });
    expect(payload.name).toBe('app_launch');
    expect(payload.id).toBe('install-1');
    expect(payload.data).toEqual({ platform: 'win32', count: 2 });
  });

  it('sends an event with no properties without a data field', () => {
    expect(buildUmamiPayload(context, 'app_heartbeat', { clientId: 'install-1' })).not.toHaveProperty('data');
  });
});

describe('needsPageView', () => {
  it('asks for one page view per UTC clock hour', () => {
    const first = new Date('2026-12-04T10:05:00Z');
    expect(needsPageView(null, first)).toBe(true);
    expect(needsPageView(hourKey(first), new Date('2026-12-04T10:59:59Z'))).toBe(false);
    expect(needsPageView(hourKey(first), new Date('2026-12-04T11:00:00Z'))).toBe(true);
  });
});

describe('UmamiClient', () => {
  function makeClient(moments: string[], queueLimit?: number) {
    const sent: UmamiSendBody[] = [];
    let index = 0;
    const client = new UmamiClient({
      send: (body) => sent.push(body),
      now: () => new Date(moments[Math.min(index++, moments.length - 1)]),
      queueLimit,
    });
    return { client, sent };
  }

  it('holds events until the install id is known, then sends them in order behind the hour\'s page view', () => {
    const { client, sent } = makeClient(['2026-12-04T10:00:00Z']);
    client.track('app_launch', { platform: 'win32' });
    client.track('settings_snapshot');
    expect(sent).toEqual([]);
    client.start(context);
    expect(sent.map((body) => body.payload.name ?? 'pageview')).toEqual(['pageview', 'app_launch', 'settings_snapshot']);
    expect(sent.every((body) => body.type === 'event' && body.payload.id === 'install-1')).toBe(true);
  });

  it('drops what passes the queue cap instead of holding it', () => {
    const { client, sent } = makeClient(['2026-12-04T10:00:00Z'], 2);
    client.track('one');
    client.track('two');
    client.track('three');
    client.start(context);
    expect(sent.map((body) => body.payload.name ?? 'pageview')).toEqual(['pageview', 'one', 'two']);
  });

  it('sends a new page view when an event lands in a new hour, and none within the hour', () => {
    const { client, sent } = makeClient(['2026-12-04T10:00:00Z', '2026-12-04T10:40:00Z', '2026-12-04T11:02:00Z']);
    client.start(context);
    client.track('a');
    client.track('b');
    client.track('c');
    expect(sent.map((body) => body.payload.name ?? 'pageview')).toEqual(['pageview', 'a', 'b', 'pageview', 'c']);
  });
});

describe('resolveUmamiUrl', () => {
  it('defaults to the production server and takes a trimmed override without a trailing slash', () => {
    expect(resolveUmamiUrl({})).toBe('https://analytics.kangentic.com');
    expect(resolveUmamiUrl({ KANGENTIC_UMAMI_URL: '  http://localhost:3000/ ' })).toBe('http://localhost:3000');
    expect(resolveUmamiUrl({ KANGENTIC_UMAMI_URL: '   ' })).toBe('https://analytics.kangentic.com');
  });
});

describe('postToUmami', () => {
  beforeEach(() => {
    netMocks.request.mockReset();
    netMocks.throwOnRequest = null;
    netMocks.thrownCount = 0;
  });

  it('posts JSON with the given User-Agent and listens for errors on the request and the response', () => {
    const responseListeners: Record<string, () => void> = {};
    const requestListeners: Record<string, (argument?: unknown) => void> = {};
    const request = {
      setHeader: vi.fn(),
      on: vi.fn((event: string, listener: (argument?: unknown) => void) => { requestListeners[event] = listener; }),
      end: vi.fn(),
    };
    netMocks.request.mockReturnValue(request);
    const body: UmamiSendBody = { type: 'event', payload: buildUmamiPayload(context, 'app_launch') };

    postToUmami('http://localhost:3000', 'UA', body);

    expect(netMocks.request).toHaveBeenCalledWith(expect.objectContaining({
      method: 'POST',
      url: 'http://localhost:3000/api/send',
      // The Privacy tab's "No cookies" rests on this.
      useSessionCookies: false,
    }));
    expect(request.setHeader).toHaveBeenCalledWith('User-Agent', 'UA');
    expect(request.setHeader).toHaveBeenCalledWith('Content-Type', 'application/json');
    expect(JSON.parse(request.end.mock.calls[0][0] as string)).toEqual(body);
    expect(requestListeners.error).toBeTypeOf('function');
    requestListeners.response({ on: (event: string, listener: () => void) => { responseListeners[event] = listener; } });
    expect(responseListeners.error).toBeTypeOf('function');
  });

  it('never throws when the request cannot be made', () => {
    netMocks.throwOnRequest = new TypeError('Invalid URL');
    expect(() => postToUmami('not a url', 'UA', { type: 'event', payload: buildUmamiPayload(context) })).not.toThrow();
    expect(netMocks.thrownCount).toBe(1);
  });
});
