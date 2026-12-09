import { createHash, timingSafeEqual } from 'node:crypto';

const SESSION_ID = /^(?:local-[0-9a-f]{64}|\d{8}_\d{6}_[0-9a-f]{6,8})$/;
export const HERMES_PROFILE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function parseHermesSessionRef(value: string): { id: string; profile: string } | null {
  const [id, profile = 'default', extra] = value.split('@');
  return extra === undefined && SESSION_ID.test(id) && HERMES_PROFILE.test(profile) ? { id, profile } : null;
}

/** Verify the OSC 7577 report before taking an ID from the terminal. */
export function hermesResumeSessionId(frame: string, token: string): string | null {
  const match = /^(pid=[1-9]\d*:time=[1-9]\d*:argv=([A-Za-z0-9+/=,]+)(?::cwd=[A-Za-z0-9+/=]+)?):mac=([a-f0-9]{64})$/.exec(frame);
  if (!match || frame.length > 2048) return null;
  const [, body, argv, mac] = match;
  const expected = createHash('sha256').update(body + ':' + token, 'ascii').digest();
  if (!timingSafeEqual(Buffer.from(mac, 'hex'), expected)) return null;
  const args = argv.split(',').map((word) => Buffer.from(word, 'base64').toString('utf8'));
  const index = args.indexOf('--resume');
  const sessionId = index > 0 ? args[index + 1] : undefined;
  if (!sessionId || !SESSION_ID.test(sessionId)) return null;
  const profileIndex = args.findIndex((arg, argIndex) => argIndex > 0 && (arg === '-p' || arg === '--profile'));
  const profile = profileIndex < 0 ? 'default' : args[profileIndex + 1];
  if (!profile || !HERMES_PROFILE.test(profile)) return null;
  return profile === 'default' ? sessionId : `${sessionId}@${profile}`;
}
