import { app } from 'electron';
import { telemetryOnByDefault } from './build-origin';
import { UmamiClient, buildUmamiUserAgent, postToUmami, resolveUmamiUrl, type UmamiSendBody } from './umami';

let enabled = false;

/** The anonymous client id (see setAnalyticsClientId). Umami gets it on every
 *  event as its distinct id. */
let analyticsClientId: string | undefined;

/**
 * Record the anonymous client id, resolved once at startup (see
 * analytics/client-id.ts). Read it back with getAnalyticsClientId. The client
 * sends it as the distinct `id` of every Umami payload, never as a property
 * (umami.ts). The callers that pass it as a `clientId` property (app_launch,
 * feature_first_use, onboarding_milestone) keep the event catalog as it was;
 * buildUmamiPayload takes it out of `data`.
 */
export function setAnalyticsClientId(clientId: string): void {
  analyticsClientId = clientId;
  if (enabled) startUmami(clientId);
}

/**
 * Where usage analytics go: our own Umami server (umami.ts). Every event
 * carries the install id, so its client holds events until that id is known,
 * and Electron's `net` needs the app ready, so it starts on whichever comes
 * last.
 */
let umamiClient: UmamiClient | null = null;
let umamiStarted = false;

/** Where the client's bodies go. A no-op until startUmami points it at the
 *  server, which it does before start() flushes the queue through it. */
let sendUmamiBody: (body: UmamiSendBody) => void = () => {};

function startUmami(clientId: string): void {
  if (!umamiClient || umamiStarted) return;
  umamiStarted = true;
  const client = umamiClient;
  const serverUrl = resolveUmamiUrl();
  app.whenReady().then(
    () => {
      const userAgent = buildUmamiUserAgent(process.platform, process.arch, process.versions.chrome ?? '0');
      // Set the sender before start(), because start() flushes the queue through it.
      sendUmamiBody = (body) => postToUmami(serverUrl, userAgent, body);
      client.start({ clientId, version: app.getVersion(), language: app.getLocale() || 'en-US' });
    },
    () => {}, // report-ok: whenReady never rejects; a quit before ready leaves nothing to send
  );
}

/** Read back the anonymous client id set by setAnalyticsClientId. */
export function getAnalyticsClientId(): string | undefined {
  return analyticsClientId;
}

/**
 * Determine whether an app_heartbeat should be emitted. Skips pure-idle
 * heartbeats (no active sessions) to keep the dominant event's volume down
 * and to make measured duration reflect active work rather than
 * app-open-idle time.
 */
export function shouldEmitHeartbeat(counts: { active: number }): boolean {
  return counts.active > 0;
}

/**
 * Period of the app_heartbeat interval: 55 minutes. The number was chosen to
 * sit inside Aptabase's one-hour session window. It stays so the heartbeat
 * rate in the imported history matches the live data.
 *
 * Widened from 30 minutes on purpose and never to be shortened for "better
 * usage data": the heartbeat SAMPLES session counts that session_spawn and
 * session_exit already record exactly, so its one job is drift correction
 * after a lost exit event, which needs no finer resolution. At 30 minutes it
 * was 35% of all event volume. Run duration comes from app_launch's
 * previous-run properties (run-uptime.ts), not from here.
 */
export const HEARTBEAT_INTERVAL_MS = 55 * 60_000;

/**
 * Determine whether analytics should be enabled.
 *
 * - KANGENTIC_TELEMETRY=0 or false  --> always off (opt-out)
 * - KANGENTIC_TELEMETRY=1 or true   --> always on, in any build
 * - unset                           --> on in packaged official builds only
 *                                       (build-origin.ts); dev and a copy
 *                                       packaged from source are off
 */
function shouldEnable(): boolean {
  const telemetryEnv = process.env.KANGENTIC_TELEMETRY;
  if (telemetryEnv === '0' || telemetryEnv === 'false') return false;
  if (telemetryEnv === '1' || telemetryEnv === 'true') return true;
  return telemetryOnByDefault(app.isPackaged);
}

/**
 * Initialize anonymous analytics. Events tracked from here on queue in the
 * Umami client until the install id resolves and the app is ready.
 */
export function initAnalytics(): void {
  if (!shouldEnable()) return;
  enabled = true;
  umamiClient = new UmamiClient({ send: (body) => sendUmamiBody(body) });
}

/** Whether usage events are on for this run. */
export function isAnalyticsEnabled(): boolean {
  return enabled;
}

/**
 * Track an event to our Umami server. No-op if analytics is disabled. Events
 * sent before the install id resolves wait in the client's queue and are
 * flushed then.
 */
export function trackEvent(eventName: string, props?: Record<string, string | number | boolean>): void {
  if (!enabled) return;
  umamiClient?.track(eventName, props);
}

/**
 * Strip file paths from error messages to avoid leaking PII (usernames in paths).
 * Truncates to MAX_ANALYTICS_STRING_LENGTH (180).
 */
export function sanitizeErrorMessage(message: string): string {
  return message
    .replace(/[A-Z]:\\[^\s:;,)]+/gi, '<path>')       // Windows paths: C:\Users\...
    .replace(/\/(?:home|Users|tmp|var|etc|root|opt)\/[^\s:;,)]+/g, '<path>') // Unix paths
    .slice(0, MAX_ANALYTICS_STRING_LENGTH);
}

/**
 * The longest string property an event carries. It was Aptabase's server-side
 * cap, and it stays so a message in the live data is cut where the same
 * message in the imported history was.
 */
export const MAX_ANALYTICS_STRING_LENGTH = 180;
