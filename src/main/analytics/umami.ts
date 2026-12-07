import { net } from 'electron';

/**
 * Kangentic's own Umami server, which receives every usage analytics event.
 *
 * Umami is a web analytics platform, so the desktop app describes itself the
 * way a page would: a fixed hostname, the app version as the path, and a
 * Chrome-shaped User-Agent Umami reads the OS from. The install id rides as
 * Umami's distinct `id`. Umami's session id also hashes the IP and the
 * User-Agent, so one install can still count as several visitors; new
 * installs are counted by the once-per-install first_launch event.
 */

/** The Desktop app on our Umami server. Fixed here and created on the server
 *  with this same id (Umami's create-website API accepts one), so the app and
 *  the server never wait on each other. */
export const UMAMI_DESKTOP_WEBSITE_ID = '7c1d6b0e-3f5a-4e2b-9a61-2d8c4f0b9e37';

export const UMAMI_DEFAULT_URL = 'https://analytics.kangentic.com';

/** The hostname every desktop event carries. Umami keys its "hostname" view on
 *  it, and the Aptabase history import uses the same one. */
export const UMAMI_DESKTOP_HOSTNAME = 'desktop.kangentic.com';

/** Events tracked before the install id is known wait here, at most this many.
 *  Startup tracks a handful before the id resolves; anything past the cap is a
 *  runaway and is dropped rather than held. */
export const UMAMI_QUEUE_LIMIT = 50;

export type UmamiProps = Record<string, string | number | boolean>;

export interface UmamiPayload {
  website: string;
  hostname: string;
  url: string;
  title: string;
  language: string;
  id: string;
  name?: string;
  data?: UmamiProps;
}

export interface UmamiSendBody {
  type: 'event';
  payload: UmamiPayload;
}

/** What every payload needs and the app knows only once it is ready. */
export interface UmamiContext {
  clientId: string;
  version: string;
  language: string;
}

/**
 * The server to post to. `KANGENTIC_UMAMI_URL` replaces it so a local run can
 * point the stream at `scripts/umami-sink.mjs` or a local Umami instead of
 * production (docs/telemetry/usage-analytics.md, "Local verification"). An env
 * var rather than a source edit, so the rig never needs a change that could be
 * committed by accident.
 */
export function resolveUmamiUrl(environment: NodeJS.ProcessEnv = process.env): string {
  const override = environment.KANGENTIC_UMAMI_URL?.trim();
  return (override ? override : UMAMI_DEFAULT_URL).replace(/\/+$/, '');
}

/**
 * A Chrome-shaped User-Agent naming this machine's OS. Umami takes the OS
 * from the User-Agent and drops one that reads as a bot, and Electron's own
 * carries `Electron/` and the app name. The OS tokens are the ones Chrome
 * sends, which Umami reads as Windows 10, Mac OS and Linux.
 */
export function buildUmamiUserAgent(platform: NodeJS.Platform, arch: string, chromeVersion: string): string {
  let system: string;
  if (platform === 'win32') {
    system = arch === 'arm64' ? 'Windows NT 10.0; ARM64' : 'Windows NT 10.0; Win64; x64';
  } else if (platform === 'darwin') {
    // Chrome freezes the macOS token at 10_15_7 whatever the real version.
    system = 'Macintosh; Intel Mac OS X 10_15_7';
  } else {
    system = arch === 'arm64' ? 'X11; Linux aarch64' : 'X11; Linux x86_64';
  }
  return `Mozilla/5.0 (${system}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVersion} Safari/537.36`;
}

/**
 * One `/api/send` payload. A page view when `name` is absent, a custom event
 * otherwise. `clientId` is taken out of the properties: it already rides as
 * `id`, and keeping it in one place is what lets the server's 13-month id swap
 * leave no copy behind.
 */
export function buildUmamiPayload(context: UmamiContext, name?: string, props?: UmamiProps): UmamiPayload {
  const payload: UmamiPayload = {
    website: UMAMI_DESKTOP_WEBSITE_ID,
    hostname: UMAMI_DESKTOP_HOSTNAME,
    url: `/${context.version}`,
    title: context.version,
    language: context.language,
    id: context.clientId,
  };
  if (name === undefined) return payload;
  payload.name = name;
  const data: UmamiProps = {};
  for (const [key, value] of Object.entries(props ?? {})) {
    if (key !== 'clientId') data[key] = value;
  }
  if (Object.keys(data).length > 0) payload.data = data;
  return payload;
}

/** The UTC clock hour a moment falls in, `YYYY-MM-DDTHH`. */
export function hourKey(moment: Date): string {
  return moment.toISOString().slice(0, 13);
}

/**
 * Whether this hour still needs its page view. Umami counts a day's users from
 * that day's page views only, so an install that sends only events for a day
 * would not count. One page view per clock hour of use counts every active day
 * in any display timezone, and "Views" then reads as hours of use.
 */
export function needsPageView(lastPageViewHour: string | null, moment: Date): boolean {
  return lastPageViewHour !== hourKey(moment);
}

interface PendingEvent {
  name: string;
  props?: UmamiProps;
}

export interface UmamiClientDependencies {
  send: (body: UmamiSendBody) => void;
  now?: () => Date;
  queueLimit?: number;
}

/**
 * Turns tracked events into `/api/send` bodies: holds them until the install
 * id is known (an event without `id` would count a made-up visitor from IP and
 * User-Agent), then sends each one, led by the hour's page view when the hour
 * has none yet.
 */
export class UmamiClient {
  private context: UmamiContext | null = null;
  private pending: PendingEvent[] = [];
  private lastPageViewHour: string | null = null;
  private readonly now: () => Date;
  private readonly queueLimit: number;

  constructor(private readonly dependencies: UmamiClientDependencies) {
    this.now = dependencies.now ?? (() => new Date());
    this.queueLimit = dependencies.queueLimit ?? UMAMI_QUEUE_LIMIT;
  }

  track(name: string, props?: UmamiProps): void {
    if (!this.context) {
      if (this.pending.length < this.queueLimit) this.pending.push({ name, props });
      return;
    }
    this.sendEvent(this.context, name, props);
  }

  /** Start sending, with what every payload needs, and send what waited. */
  start(context: UmamiContext): void {
    this.context = context;
    const waiting = this.pending;
    this.pending = [];
    for (const event of waiting) this.sendEvent(context, event.name, event.props);
  }

  private sendEvent(context: UmamiContext, name: string, props?: UmamiProps): void {
    const moment = this.now();
    if (needsPageView(this.lastPageViewHour, moment)) {
      this.lastPageViewHour = hourKey(moment);
      this.dependencies.send({ type: 'event', payload: buildUmamiPayload(context) });
    }
    this.dependencies.send({ type: 'event', payload: buildUmamiPayload(context, name, props) });
  }
}

/**
 * POST one body to `<serverUrl>/api/send` with Electron's `net`, from the
 * main process like every other telemetry request. Fire and forget: it never
 * throws, and a failed request or response is dropped. The response gets its
 * own `error` listener, because a failure after the headers destroys the
 * response and a Readable with no listener throws to `uncaughtException`
 * (DESKTOP-26, an earlier analytics SDK that left the response bare).
 */
export function postToUmami(serverUrl: string, userAgent: string, body: UmamiSendBody): void {
  let request: Electron.ClientRequest;
  try {
    request = net.request({ method: 'POST', url: `${serverUrl}/api/send`, useSessionCookies: false });
  } catch { // report-ok: a malformed override URL or a request before ready is a dropped analytics event, which never disrupts the app
    return;
  }
  request.setHeader('Content-Type', 'application/json');
  request.setHeader('User-Agent', userAgent);
  request.on('response', (response) => {
    response.on('data', () => {});
    response.on('error', () => {});
  });
  request.on('error', () => {});
  request.end(JSON.stringify(body));
}
