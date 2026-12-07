import { useEffect, useRef, useState } from 'react';
import { KeyRound, LoaderCircle } from 'lucide-react';
import { Trans, useLingui } from '@lingui/react/macro';
import { BaseDialog } from '../../dialogs/BaseDialog';
import { ArtifactPlatformLogo } from '../../VendorMark';
import {
  ConnectChoices,
  ConnectError,
  ConnectField,
  ConnectFooter,
  ConnectFootnote,
  ConnectOpenLink,
  ConnectStepText,
  ConnectSteps,
} from '../connect/ConnectParts';
import type { ProviderSetupDialogProps } from '../import-providers';
import { reportRendererFailure } from '../../../utils/renderer-failure';
import type { BitbucketConnectResult, BitbucketDetectServerResult } from '../../../../shared/types';

type Phase = 'detecting' | 'choices' | 'waiting' | 'steps';

const BITBUCKET_CLOUD = 'bitbucket.org'; // i18n-ok: a host name
const SERVER_PLACEHOLDER = 'bitbucket.example.com'; // i18n-ok: an example host
const EMAIL_PLACEHOLDER = 'you@example.com'; // i18n-ok: an example address
const CLOUD_TOKEN_PAGE = 'https://id.atlassian.com/manage-profile/security/api-tokens';
const DATA_CENTER_TOKEN_PATH = '/plugins/servlet/access-tokens/users/manage';

/** The server as people read it: no `https://`, no trailing slash. */
function readableServer(server: string): string {
  return server.trim().replace(/^https:\/\//i, '').replace(/\/+$/, '');
}

/**
 * Connect Bitbucket. Opens on the server a pasted link named (bitbucket.org when
 * none did); the link alone decides Cloud or Data Center. On bitbucket.org, in a
 * build that carries Kangentic's OAuth client key, it offers two equal ways in:
 * a browser sign-in and an Atlassian API token with its email. Without that key,
 * and on a Data Center server, it opens straight on the token steps. Bitbucket's
 * own refusal text is shown as sent.
 */
export function BitbucketConnectDialog({ prefill, initialError, notice, onClose, onSaved }: ProviderSetupDialogProps) {
  const { t } = useLingui();
  const initialServer = readableServer(prefill?.site ?? '') || BITBUCKET_CLOUD;
  const [server, setServer] = useState(initialServer);
  const [detected, setDetected] = useState<Extract<BitbucketDetectServerResult, { ok: true }> | null>(null);
  const [phase, setPhase] = useState<Phase>('detecting');
  const [cameFromChoices, setCameFromChoices] = useState(false);
  const [email, setEmail] = useState(prefill?.email ?? '');
  const [token, setToken] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [reopenReason, setReopenReason] = useState<string | null>(initialError ?? null);
  const [failure, setFailure] = useState<Extract<BitbucketConnectResult, { ok: false }> | null>(null);
  const detectedServerRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  /** Ask the server whether it runs Bitbucket, once per server text. */
  const detect = (serverText: string, openedOnServer: boolean) => {
    const typed = serverText.trim();
    if (!typed || detectedServerRef.current === typed) return;
    detectedServerRef.current = typed;
    window.electronAPI.backlog.bitbucket.detectServer(typed)
      .then((result) => {
        if (detectedServerRef.current !== typed) return;
        if (!result.ok) {
          setDetected(null);
          setFailure({ ok: false, code: result.code, site: result.site, detail: result.detail });
          setPhase('steps');
          return;
        }
        setDetected(result);
        setFailure(null);
        if (openedOnServer && result.signInAvailable) setPhase('choices');
        else setPhase('steps');
      })
      .catch((error: unknown) => {
        reportRendererFailure('bitbucket-connect', 'detect-server', error);
        if (detectedServerRef.current !== typed) return;
        detectedServerRef.current = null;
        setFailure({ ok: false, code: 'invalid' });
        setPhase('steps');
      });
  };

  useEffect(() => {
    detect(initialServer, true);
    // The first check runs once, for the server the dialog opened on.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- detect reads state the dialog sets after it
  }, []);

  const base = detected?.site ?? `https://${readableServer(server)}`;
  const shownServer = readableServer(detected?.site ?? server);
  const isCloud = detected ? detected.deployment === 'cloud' : readableServer(server).toLowerCase() === BITBUCKET_CLOUD;
  const canConnect = server.trim().length > 0 && token.trim().length > 0 && (!isCloud || email.trim().length > 0);

  const connectWithToken = async () => {
    if (!canConnect || submitting) return;
    setSubmitting(true);
    setFailure(null);
    setReopenReason(null);
    try {
      const result = await window.electronAPI.backlog.bitbucket.connectToken({
        site: server,
        token,
        ...(isCloud ? { email } : {}),
      });
      if (!mountedRef.current) return;
      if (result.ok) {
        onSaved();
        return;
      }
      setFailure(result);
    } catch (error) {
      reportRendererFailure('bitbucket-connect', 'connect-token', error);
      if (mountedRef.current) setFailure({ ok: false, code: 'unreachable', site: shownServer });
    } finally {
      if (mountedRef.current) setSubmitting(false);
    }
  };

  const signIn = async () => {
    setPhase('waiting');
    setFailure(null);
    setReopenReason(null);
    try {
      const result = await window.electronAPI.backlog.bitbucket.signIn();
      if (!mountedRef.current) return;
      if (result.ok) {
        onSaved();
        return;
      }
      if (result.code === 'cancelled') return;
      setFailure(result);
      setPhase('choices');
    } catch (error) {
      reportRendererFailure('bitbucket-connect', 'sign-in', error);
      if (mountedRef.current) {
        setFailure({ ok: false, code: 'unreachable', site: shownServer });
        setPhase('choices');
      }
    }
  };

  const leaveWaiting = (next: 'choices' | 'close') => {
    window.electronAPI.backlog.bitbucket.cancelSignIn().catch((error: unknown) => {
      reportRendererFailure('bitbucket-connect', 'cancel-sign-in', error);
    });
    if (next === 'close') onClose();
    else setPhase('choices');
  };

  const reopenSignInPage = () => {
    window.electronAPI.backlog.bitbucket.reopenSignIn().catch((error: unknown) => {
      reportRendererFailure('bitbucket-connect', 'reopen-sign-in', error);
    });
  };

  const failureLine = (result: Extract<BitbucketConnectResult, { ok: false }>): string | null => {
    const failedServer = result.site ?? shownServer;
    switch (result.code) {
      case 'rejected':
        return result.message ?? t`Bitbucket rejected this token.`;
      case 'sign-in-failed':
        return result.message ?? t`Bitbucket sign-in did not finish.`;
      case 'unreachable':
        return result.detail ? t`Couldn't reach ${failedServer}: ${result.detail}.` : t`Couldn't reach ${failedServer}.`;
      case 'not-bitbucket':
        return t`${failedServer} is not a Bitbucket server.`;
      case 'invalid':
        return isCloud && email.trim().length === 0 ? t`Enter your Atlassian account email.` : t`Check the server address.`;
      case 'cancelled':
        return null;
    }
  };

  const errorLine = failure ? failureLine(failure) : reopenReason;

  // Shown on both paths: picking Bitbucket with no link opens on bitbucket.org, and a Data
  // Center user types their server here. Leaving the field asks the server again.
  const serverField = (
    <ConnectField
      id="bitbucket-connect-server"
      label={t`Server`}
      value={server}
      onChange={(value) => { setServer(value); setDetected(null); setFailure(null); }}
      onBlur={() => detect(server, false)}
      placeholder={SERVER_PLACEHOLDER}
      testId="bitbucket-connect-server-input"
    />
  );

  const cloudSteps = [
    {
      title: <Trans>Open your Atlassian API tokens</Trans>,
      content: (
        <ConnectOpenLink href={CLOUD_TOKEN_PAGE} label={t`Open API tokens`} testId="bitbucket-connect-open-tokens-btn" />
      ),
    },
    {
      title: <Trans>Create an API token with scopes</Trans>,
      content: (
        <ConnectStepText>
          <Trans>Pick Bitbucket, read on user, repos, pipelines and PRs, and write on PRs.</Trans>
        </ConnectStepText>
      ),
    },
    {
      title: <Trans>Paste it here</Trans>,
      content: (
        <>
          {serverField}
          <ConnectField
            id="bitbucket-connect-email"
            label={t`Atlassian account email`}
            value={email}
            onChange={(value) => { setEmail(value); setFailure(null); }}
            placeholder={EMAIL_PLACEHOLDER}
            autoFocus={email.length === 0}
            testId="bitbucket-connect-email-input"
          />
          <ConnectField
            id="bitbucket-connect-token"
            label={t`API token`}
            value={token}
            onChange={(value) => { setToken(value); setFailure(null); }}
            onEnter={() => void connectWithToken()}
            placeholder={t`Paste your token`}
            secret
            autoFocus={email.length > 0}
            testId="bitbucket-connect-token-input"
          />
          <ConnectFootnote />
          <ConnectError message={errorLine} testId="bitbucket-connect-error" />
        </>
      ),
    },
  ];

  const dataCenterSteps = [
    {
      title: <Trans>Open your HTTP access tokens</Trans>,
      content: (
        <ConnectOpenLink href={`${base}${DATA_CENTER_TOKEN_PATH}`} label={t`Open access tokens on ${shownServer}`} testId="bitbucket-connect-open-tokens-btn" />
      ),
    },
    {
      title: <Trans>Create an HTTP access token</Trans>,
      content: (
        <ConnectStepText>
          <Trans>Give it Repository write permission, then copy it.</Trans>
        </ConnectStepText>
      ),
    },
    {
      title: <Trans>Paste it here</Trans>,
      content: (
        <>
          {serverField}
          <ConnectField
            id="bitbucket-connect-token"
            label={t`HTTP access token`}
            value={token}
            onChange={(value) => { setToken(value); setFailure(null); }}
            onEnter={() => void connectWithToken()}
            placeholder={t`Paste your token`}
            secret
            autoFocus
            testId="bitbucket-connect-token-input"
          />
          <ConnectFootnote />
          <ConnectError message={errorLine} testId="bitbucket-connect-error" />
        </>
      ),
    },
  ];

  const tokenSteps = isCloud ? cloudSteps : dataCenterSteps;

  const noticeLine = notice ? <p className="text-xs text-fg-muted" data-testid="bitbucket-connect-notice">{notice}</p> : null;

  const body = (() => {
    if (phase === 'detecting') {
      return (
        <div className="flex justify-center py-6" data-testid="bitbucket-connect-detecting">
          <LoaderCircle size={20} className="animate-spin text-fg-faint" />
        </div>
      );
    }
    if (phase === 'waiting') {
      return (
        <div className="flex flex-col items-center gap-2.5 py-6 text-sm text-center" data-testid="bitbucket-connect-waiting">
          <LoaderCircle size={24} className="animate-spin text-fg-faint" />
          <span><Trans>Waiting for Bitbucket in your browser</Trans></span>
          <button
            type="button"
            onClick={reopenSignInPage}
            className="text-xs text-accent-fg hover:underline"
            data-testid="bitbucket-connect-reopen-btn"
          >
            <Trans>Open the page again</Trans>
          </button>
        </div>
      );
    }
    if (phase === 'choices') {
      return (
        <div className="flex flex-col gap-2.5">
          {noticeLine}
          <ConnectChoices
            onChoose={(choice) => {
              setFailure(null);
              if (choice === 'sign-in') {
                void signIn();
                return;
              }
              setCameFromChoices(true);
              setPhase('steps');
            }}
            choices={[
              {
                id: 'sign-in',
                icon: <ArtifactPlatformLogo platformId="bitbucket" size={16} />,
                label: t`Sign in with Bitbucket`,
                sublabel: t`Approve Kangentic in your browser`,
                accent: true,
                testId: 'bitbucket-connect-choice-sign-in',
              },
              {
                id: 'token',
                icon: <KeyRound size={16} />,
                label: t`Use an API token`,
                sublabel: t`Paste a token from your Atlassian account`,
                testId: 'bitbucket-connect-choice-token',
              },
            ]}
          />
          <ConnectError message={errorLine} testId="bitbucket-connect-error" />
        </div>
      );
    }
    return noticeLine ? (
      <div className="flex flex-col gap-2.5">
        {noticeLine}
        <ConnectSteps steps={tokenSteps} />
      </div>
    ) : <ConnectSteps steps={tokenSteps} />;
  })();

  const footer = phase === 'waiting'
    ? (
      <ConnectFooter
        onBack={() => leaveWaiting('choices')}
        onCancel={() => leaveWaiting('close')}
        testIdPrefix="bitbucket-connect"
      />
    )
    : (
      <ConnectFooter
        onBack={phase === 'steps' && cameFromChoices ? () => { setPhase('choices'); setFailure(null); setToken(''); } : undefined}
        onCancel={onClose}
        onConnect={phase === 'steps' ? () => void connectWithToken() : undefined}
        connectDisabled={!canConnect}
        submitting={submitting}
        testIdPrefix="bitbucket-connect"
      />
    );

  return (
    <BaseDialog
      onClose={phase === 'waiting' ? () => leaveWaiting('close') : onClose}
      title={t`Connect Bitbucket`}
      icon={<span className="flex text-accent"><ArtifactPlatformLogo platformId="bitbucket" size={18} /></span>}
      testId="bitbucket-connect-dialog"
      className="w-[480px]"
      save={phase === 'steps' ? { onSave: () => void connectWithToken(), disabled: !canConnect || submitting } : undefined}
      footer={footer}
    >
      {body}
    </BaseDialog>
  );
}
