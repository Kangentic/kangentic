import { useEffect } from 'react';
import { UserPlus } from 'lucide-react';
import { Trans, useLingui } from '@lingui/react/macro';
import { isSignedOutStatus } from '../../../../shared/agent/agent-accounts';
import { useAccountsStore } from '../../../stores/accounts-store';
import { agentDisplayName } from '../../../utils/agent-display-name';
import { BaseDialog } from '../../dialogs/BaseDialog';
import { LoginTerminal } from './LoginTerminal';

/**
 * The window an account's sign-in runs in. The agent's CLI does the whole sign-in, in the
 * browser or on its own screen; this shows its terminal, and when it ends, who signed in. A
 * sign-in that worked closes the window: the new row in the list is the confirmation.
 */
export function AccountLoginDialog() {
  const { t } = useLingui();
  const login = useAccountsStore((state) => state.login);
  const ended = useAccountsStore((state) => state.loginEnded);
  const closeLogin = useAccountsStore((state) => state.closeLogin);
  const signInIsInteractive = useAccountsStore((state) =>
    state.cards.find((card) => card.agent === state.login?.agent)?.signInIsInteractive === true);

  // A row set aside stays so after a Sign in that landed another login: the window stays to say so.
  const signedIn = ended?.account != null && !isSignedOutStatus(ended.account.status);
  useEffect(() => {
    if (signedIn) closeLogin();
  }, [signedIn, closeLogin]);

  if (!login || signedIn) return null;
  const agentName = agentDisplayName(login.agent);
  const duplicateEmail = ended?.duplicateOf?.email ?? null;

  return (
    <BaseDialog
      onClose={closeLogin}
      title={t`Sign in to ${agentName}`}
      icon={<UserPlus size={16} className="text-accent-fg" />}
      className="w-[720px] max-w-[92vw]"
      testId="account-login-dialog"
      // A click outside must not end a sign-in the user is finishing in the browser.
      preventBackdropClose
      footer={(
        <div className="flex justify-end">
          <button
            type="button"
            onClick={closeLogin}
            className="rounded-md border border-edge-input px-3 py-1.5 text-sm text-fg-secondary hover:bg-surface-hover"
            data-testid="account-login-close"
          >
            {ended ? t`Close` : t`Cancel`}
          </button>
        </div>
      )}
    >
      <div className="flex flex-col gap-3">
        {ended ? (
          <p className="text-sm text-fg-secondary" data-testid="account-login-result">
            {duplicateEmail
              ? <Trans>{duplicateEmail} is already in the list.</Trans>
              : <Trans>The sign-in did not finish.</Trans>}
          </p>
        ) : (
          <>
            {login.loginId ? (
              <LoginTerminal loginId={login.loginId} label={t`${agentName} sign-in`} />
            ) : (
              // Main is still starting the sign-in (it may first look for the CLI): the terminal's
              // box, empty, so the window opens on the click and does not grow when it starts.
              <div
                role="group"
                aria-label={t`${agentName} sign-in`}
                aria-busy="true"
                className="h-[320px] w-full overflow-hidden rounded-md border border-edge"
                data-testid="account-login-terminal-starting"
              />
            )}
            {/* Under the terminal, as on the canvas. The sign-in itself happens in the browser;
                the terminal takes a pasted code only when the browser cannot hand it back. */}
            <p className="text-xs text-fg-muted" data-testid="account-login-hint">
              {signInIsInteractive
                ? <Trans>Sign in here, then exit {agentName} to finish.</Trans>
                : <Trans>Your browser signs in the account it already has open, so use its Switch account to add a different one.</Trans>}
            </p>
          </>
        )}
      </div>
    </BaseDialog>
  );
}
