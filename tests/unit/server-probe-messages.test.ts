/**
 * What a server connection check says (`server-probe-messages.ts`), read by a
 * person in the Settings agent and phone-relay panes.
 *
 * Three behaviors a user loses if they break: a failed request's own error text is
 * shown as written (never run through the translator, which would mangle or hide a
 * socket error); a thrown value that is not an Error gets the translated "Unknown
 * error"; and an HTTP status shows as plain digits (a four-digit status must not
 * gain a thousands separator in a language that groups them).
 *
 * Under a pseudo language (`helpers/pseudo-locale.ts`) a translated sentence starts
 * with the marker and a passed-through one does not.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  noServerUrlStatus,
  passwordRequiredStatus,
  probeFailureStatus,
  serverHttpErrorStatus,
  unhealthyServerStatus,
  wrongPasswordStatus,
  wrongUsernameOrPasswordStatus,
} from '../../src/main/agent/shared/server-probe-messages';
import { PSEUDO_MARKER, activatePseudoLocale, restoreEnglishLocale } from './helpers/pseudo-locale';

beforeEach(async () => {
  await activatePseudoLocale();
});

afterEach(() => {
  restoreEnglishLocale();
});

describe('probeFailureStatus', () => {
  it('passes an Error\'s own message through as written', () => {
    expect(probeFailureStatus(new Error('connect ECONNREFUSED 127.0.0.1:9')))
      .toEqual({ reachable: false, reason: 'connect ECONNREFUSED 127.0.0.1:9' });
  });

  it('gives the translated line for a thrown value that is not an Error', () => {
    for (const thrown of ['boom', 42, null, undefined, { message: 'looks like one' }]) {
      expect(probeFailureStatus(thrown), String(thrown)).toEqual({ reachable: false, reason: `${PSEUDO_MARKER}Unknown error` });
    }
  });
});

describe('serverHttpErrorStatus', () => {
  it('writes the status code as plain digits inside the translated sentence', () => {
    expect(serverHttpErrorStatus(503)).toEqual({ reachable: false, reason: `${PSEUDO_MARKER}Server responded with HTTP 503` });
  });

  it('adds no thousands separator to a four-digit status', () => {
    expect(serverHttpErrorStatus(1234).reason).toBe(`${PSEUDO_MARKER}Server responded with HTTP 1234`);
  });
});

describe('the fixed sentences', () => {
  it.each([
    ['noServerUrlStatus', noServerUrlStatus, 'No server URL configured'],
    ['wrongUsernameOrPasswordStatus', wrongUsernameOrPasswordStatus, 'Authentication failed - check the username and password'],
    ['wrongPasswordStatus', wrongPasswordStatus, 'Authentication failed - check the password'],
    ['passwordRequiredStatus', passwordRequiredStatus, 'The server requires a password'],
    ['unhealthyServerStatus', unhealthyServerStatus, 'Server reported unhealthy'],
  ])('%s is translated (the catalog is live for this module)', (_name, status, english) => {
    expect(status()).toEqual({ reachable: false, reason: `${PSEUDO_MARKER}${english}` });
  });
});
