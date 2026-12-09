/**
 * What a connection check says when a server cannot be used, in the display
 * language: an agent's server, and the phone relay (the mobile bridge's handler).
 * A failed request's own error text is passed through as it was written.
 */
import { msg } from '@lingui/core/runtime-macro';
import { translateText } from '../../i18n/main-i18n';
import type { RemoteServerStatus } from '../../../shared/types';

export function noServerUrlStatus(): RemoteServerStatus {
  return { reachable: false, reason: translateText(msg`No server URL configured`) };
}

export function wrongUsernameOrPasswordStatus(): RemoteServerStatus {
  return { reachable: false, reason: translateText(msg`Authentication failed - check the username and password`) };
}

export function wrongPasswordStatus(): RemoteServerStatus {
  return { reachable: false, reason: translateText(msg`Authentication failed - check the password`) };
}

export function passwordRequiredStatus(): RemoteServerStatus {
  return { reachable: false, reason: translateText(msg`The server requires a password`) };
}

export function serverHttpErrorStatus(httpStatus: number): RemoteServerStatus {
  const status = String(httpStatus);
  return { reachable: false, reason: translateText(msg`Server responded with HTTP ${{ status }}`) };
}

export function unhealthyServerStatus(): RemoteServerStatus {
  return { reachable: false, reason: translateText(msg`Server reported unhealthy`) };
}

/** The probe threw: the error's own words, or a plain line when it has none. */
export function probeFailureStatus(error: unknown): RemoteServerStatus {
  return { reachable: false, reason: error instanceof Error ? error.message : translateText(msg`Unknown error`) };
}
