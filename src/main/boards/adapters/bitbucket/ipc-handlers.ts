import { ipcMain, shell } from 'electron';
import { IPC } from '../../../../shared/ipc-channels';
import type {
  BitbucketAuthStatus,
  BitbucketConnectResult,
  BitbucketConnectTokenInput,
  BitbucketDetectServerResult,
} from '../../../../shared/types';
import { RefusalError } from '../../../../shared/error-reporting/refusal';
import { networkCode } from '../../shared/network-error';
import { BitbucketAdapter } from './adapter';
import { BitbucketHttpError } from './bitbucket-error';
import { BitbucketClient } from './client';
import { BITBUCKET_CLOUD_SITE, isBitbucketSignInAvailable } from './constants';
import { saveBitbucketCredential, type BitbucketCredential } from './credential-store';
import { probeBitbucketServer } from './instance';
import { cancelBitbucketSignIn, reopenBitbucketSignIn, signInWithBitbucket } from './oauth';
import { isBitbucketCloud, originOf, serverLabel, toUrl } from './url-parser';

/**
 * Register every Bitbucket `ipcMain.handle` channel. Called once from
 * `registerBacklogHandlers`. All Bitbucket IPC lives in this file so the adapter
 * folder is self-contained, as GitLab's is.
 */
export function registerBitbucketIpcHandlers(): void {
  ipcMain.handle(IPC.BOARDS_BITBUCKET_AUTH_STATUS, async (_, target?: string): Promise<BitbucketAuthStatus> =>
    new BitbucketAdapter().getAuthStatus(typeof target === 'string' ? target : undefined));

  ipcMain.handle(IPC.BOARDS_BITBUCKET_DETECT_SERVER, async (_, siteOrUrl: string): Promise<BitbucketDetectServerResult> =>
    detectBitbucketServer(typeof siteOrUrl === 'string' ? siteOrUrl : ''));

  ipcMain.handle(IPC.BOARDS_BITBUCKET_CONNECT_TOKEN, async (_, input: BitbucketConnectTokenInput): Promise<BitbucketConnectResult> =>
    connectBitbucketToken(input));

  ipcMain.handle(IPC.BOARDS_BITBUCKET_SIGN_IN, async (): Promise<BitbucketConnectResult> => signInToBitbucket());

  ipcMain.handle(IPC.BOARDS_BITBUCKET_REOPEN_SIGN_IN, async (): Promise<void> => {
    await reopenBitbucketSignIn();
  });

  ipcMain.handle(IPC.BOARDS_BITBUCKET_CANCEL_SIGN_IN, (): void => {
    cancelBitbucketSignIn();
  });
}

/**
 * A server address as typed in the Connect dialog's Server field (a host, a
 * base URL, or a base with a context path) as a base URL: lowercased host, no
 * trailing slash. Any bitbucket.org link is bitbucket.org. Null for text that is
 * no address.
 */
export function normalizeBitbucketBase(input: string): string | null {
  const url = toUrl(input);
  if (!url) return null;
  const origin = originOf(url);
  if (isBitbucketCloud(origin)) return BITBUCKET_CLOUD_SITE;
  // A pasted page link keeps only the context path in front of Bitbucket's own routes.
  const path = url.pathname.replace(/\/(projects|users|plugins|rest|dashboard|scm)(\/.*)?$/i, '').replace(/\/+$/, '');
  return `${origin}${path}`;
}

/** Normalize a server address and ask it whether it runs Bitbucket. Exported for tests. */
export async function detectBitbucketServer(siteOrUrl: string, fetchImpl: typeof fetch = fetch): Promise<BitbucketDetectServerResult> {
  const base = normalizeBitbucketBase(siteOrUrl);
  if (!base) return { ok: false, code: 'invalid' };
  const probe = await probeBitbucketServer(base, fetchImpl);
  if (probe.kind === 'not-bitbucket') return { ok: false, code: 'not-bitbucket', site: serverLabel(base) };
  if (probe.kind === 'unreachable') return { ok: false, code: 'unreachable', site: serverLabel(base), detail: probe.detail };
  const cloud = probe.kind === 'cloud';
  return {
    ok: true,
    site: probe.base,
    deployment: cloud ? 'cloud' : 'datacenter',
    signInAvailable: cloud && isBitbucketSignInAvailable(),
  };
}

/**
 * Check a credential against the server by asking who it signs in as, and save
 * it when Bitbucket accepts it. Bitbucket's refusal is returned with its own
 * text, so the dialog shows it as sent and keeps what was typed.
 */
async function verifyAndSave(
  credential: Omit<BitbucketCredential, 'account' | 'savedAt'>,
  fetchImpl: typeof fetch,
  save: (credential: BitbucketCredential) => Promise<void>,
): Promise<BitbucketConnectResult> {
  const label = serverLabel(credential.site);
  let account: string;
  try {
    account = (await new BitbucketClient(credential, fetchImpl).currentUser()).account;
  } catch (error) {
    const code = networkCode(error);
    if (code) return { ok: false, code: 'unreachable', site: label, detail: code };
    // A 2xx that is not JSON: a proxy's or sign-in portal's page answered for the server.
    if (error instanceof RefusalError) return { ok: false, code: 'not-bitbucket', site: label };
    if (!(error instanceof BitbucketHttpError)) throw error;
    if (error.status === 401 || error.status === 403) {
      return { ok: false, code: 'rejected', site: label, message: error.providerMessage };
    }
    return { ok: false, code: 'unreachable', site: label, detail: String(error.status) };
  }
  await save({ ...credential, account, savedAt: new Date().toISOString() });
  return { ok: true, site: label, account };
}

/**
 * Check a pasted token against the server and save it when Bitbucket accepts
 * it. On bitbucket.org it is an Atlassian API token, sent with the account's
 * email; on Data Center an HTTP access token. Exported for tests.
 */
export async function connectBitbucketToken(
  input: BitbucketConnectTokenInput,
  fetchImpl: typeof fetch = fetch,
  save: (credential: BitbucketCredential) => Promise<void> = saveBitbucketCredential,
): Promise<BitbucketConnectResult> {
  const token = typeof input?.token === 'string' ? input.token.trim() : '';
  if (!token) return { ok: false, code: 'invalid' };
  const detected = await detectBitbucketServer(typeof input.site === 'string' ? input.site : '', fetchImpl);
  if (!detected.ok) return { ok: false, code: detected.code, site: detected.site, detail: detected.detail };
  if (detected.deployment === 'cloud') {
    const email = typeof input.email === 'string' ? input.email.trim() : '';
    if (!email) return { ok: false, code: 'invalid', site: serverLabel(detected.site) };
    return verifyAndSave({ site: detected.site, method: 'api-token', secret: token, email }, fetchImpl, save);
  }
  return verifyAndSave({ site: detected.site, method: 'http-token', secret: token }, fetchImpl, save);
}

/** Sign in to bitbucket.org through the browser and save the sign-in. Exported for tests. */
export async function signInToBitbucket(
  dependencies: {
    signIn?: typeof signInWithBitbucket;
    openExternal?: (url: string) => Promise<void>;
    fetchImpl?: typeof fetch;
    save?: (credential: BitbucketCredential) => Promise<void>;
  } = {},
): Promise<BitbucketConnectResult> {
  if (!isBitbucketSignInAvailable()) return { ok: false, code: 'invalid', site: serverLabel(BITBUCKET_CLOUD_SITE) };
  const signIn = dependencies.signIn ?? signInWithBitbucket;
  const result = await signIn({ openExternal: dependencies.openExternal ?? ((url) => shell.openExternal(url)) });
  if (!result.ok) {
    return result.cancelled
      ? { ok: false, code: 'cancelled' }
      : { ok: false, code: 'sign-in-failed', message: result.error };
  }
  return verifyAndSave({
    site: BITBUCKET_CLOUD_SITE,
    method: 'oauth',
    secret: result.value.accessToken,
    refreshToken: result.value.refreshToken,
    expiresAt: result.value.expiresAt,
  }, dependencies.fetchImpl ?? fetch, dependencies.save ?? saveBitbucketCredential);
}
