import { msg } from '@lingui/core/runtime-macro';
import { translateText } from '../../../i18n/main-i18n';
import {
  cancelLoopbackSignIn,
  reopenLoopbackSignIn,
  runLoopbackSignIn,
  type LoopbackCallbackAnswer,
  type LoopbackSignInResult,
} from '../../shared/loopback-sign-in';
import { BITBUCKET_SEAL_INFO, createSealedSignInKeys, readSealedCallback } from '../../shared/sealed-token';
import {
  BITBUCKET_OAUTH_AUTHORIZE_URL,
  BITBUCKET_OAUTH_CALLBACK_PATH,
  BITBUCKET_OAUTH_CLIENT_ID,
  BITBUCKET_SIGN_IN_TIMEOUT_MS,
  isBitbucketSignInAvailable,
} from './constants';
import { parseBitbucketTokenAnswer, type BitbucketTokenSet } from './oauth-tokens';

const CLOSE_TAB_MESSAGE = msg({
  message: 'You can close this tab and return to Kangentic.',
  context: 'Bitbucket sign-in browser page',
});
const SIGN_IN_FAILED_MESSAGE = msg({
  message: 'Bitbucket sign-in did not finish. Return to Kangentic to try again.',
  context: 'Bitbucket sign-in browser page',
});
const SIGN_IN_UNAVAILABLE_MESSAGE = msg({
  message: 'Sign in with Bitbucket is not available in this build.',
  context: 'Bitbucket connect error',
});
const NO_FREE_PORT_MESSAGE = msg({
  message: 'No local port was free for the Bitbucket sign-in.',
  context: 'Bitbucket connect error',
});
const TIMED_OUT_MESSAGE = msg({
  message: 'Bitbucket sign-in timed out.',
  context: 'Bitbucket connect error',
});
const BROWSER_NOT_OPENED_MESSAGE = msg({
  message: 'Could not open the browser for Bitbucket sign-in.',
  context: 'Bitbucket connect error',
});
const DECLINED_MESSAGE = msg({
  message: 'Bitbucket sign-in was declined.',
  context: 'Bitbucket connect error',
});
const SERVICE_FAILED_MESSAGE = msg({
  message: "Kangentic's sign-in service failed.",
  context: 'Bitbucket connect error',
});
const NO_REFRESH_TOKEN_MESSAGE = msg({
  message: "Bitbucket's answer had no refresh token.",
  context: 'Bitbucket connect error',
});

/**
 * Bitbucket's consent page for this attempt. Bitbucket redirects to the
 * callback registered on the client, kangentic.com; the loopback port rides
 * in `state`. The scopes are the client's own, set when it is registered.
 */
export function buildBitbucketAuthorizeUrl(state: string): string {
  const url = new URL(BITBUCKET_OAUTH_AUTHORIZE_URL);
  url.searchParams.set('client_id', BITBUCKET_OAUTH_CLIENT_ID);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('state', state);
  return url.toString();
}

/** The line a failed sign-in shows: Bitbucket's own description, else its code. */
export function describeBitbucketSignInError(code: string, description: string | null): string {
  if (description && description.trim().length > 0) return description.trim();
  if (code === 'access_denied') return translateText(DECLINED_MESSAGE);
  if (code === 'server_error') return translateText(SERVICE_FAILED_MESSAGE);
  return code;
}

export interface BitbucketSignInDependencies {
  openExternal: (url: string) => Promise<void>;
  timeoutMs?: number;
  now?: () => number;
}

/**
 * Sign in with Bitbucket (Cloud). Opens Bitbucket's consent page and waits for
 * kangentic.com to hand the sealed tokens to the loopback listener. Resolves
 * with the tokens, a cancel, or the reason it failed; never throws for an
 * expected outcome. Who the sign-in belongs to is asked by the caller, which
 * saves it.
 */
export async function signInWithBitbucket(
  dependencies: BitbucketSignInDependencies,
): Promise<LoopbackSignInResult<BitbucketTokenSet>> {
  if (!isBitbucketSignInAvailable()) {
    return { ok: false, cancelled: false, error: translateText(SIGN_IN_UNAVAILABLE_MESSAGE) };
  }
  const now = dependencies.now ?? (() => Date.now());
  const keys = createSealedSignInKeys();

  const handleCallback = (params: URLSearchParams): LoopbackCallbackAnswer<BitbucketTokenSet> => {
    const callback = readSealedCallback(params, keys, BITBUCKET_SEAL_INFO, '[bitbucket/oauth]');
    switch (callback.kind) {
      case 'ignore':
        return callback;
      case 'error':
        return { kind: 'error', message: describeBitbucketSignInError(callback.code, callback.description) };
      case 'unopened':
        return { kind: 'error', message: translateText(SERVICE_FAILED_MESSAGE) };
      case 'opened': {
        const tokens = parseBitbucketTokenAnswer(callback.plaintext, now());
        return tokens ? { kind: 'done', value: tokens } : { kind: 'error', message: translateText(NO_REFRESH_TOKEN_MESSAGE) };
      }
    }
  };

  return runLoopbackSignIn<BitbucketTokenSet, BitbucketTokenSet>({
    provider: 'bitbucket',
    path: BITBUCKET_OAUTH_CALLBACK_PATH,
    ports: 'ephemeral',
    buildAuthorizeUrl: (port) => buildBitbucketAuthorizeUrl(keys.stateFor(port)),
    handleCallback,
    finish: async (tokens) => tokens,
    pages: { done: translateText(CLOSE_TAB_MESSAGE), failed: translateText(SIGN_IN_FAILED_MESSAGE) },
    messages: {
      noFreePort: translateText(NO_FREE_PORT_MESSAGE),
      timedOut: translateText(TIMED_OUT_MESSAGE),
      browserNotOpened: translateText(BROWSER_NOT_OPENED_MESSAGE),
    },
    openExternal: dependencies.openExternal,
    timeoutMs: dependencies.timeoutMs ?? BITBUCKET_SIGN_IN_TIMEOUT_MS,
    logPrefix: '[bitbucket/oauth]',
  });
}

/** Open the pending sign-in's consent page again, for a browser tab the user closed. */
export function reopenBitbucketSignIn(): Promise<boolean> {
  return reopenLoopbackSignIn('bitbucket');
}

/** Stop waiting for the browser. The pending `signInWithBitbucket` resolves as cancelled. */
export function cancelBitbucketSignIn(): void {
  cancelLoopbackSignIn('bitbucket');
}
