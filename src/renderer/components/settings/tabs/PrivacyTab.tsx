import { useEffect, useState, type ReactNode } from 'react';
import { ChartColumn, Check, Copy, HardDrive, Mail, ToggleLeft } from 'lucide-react';
import { Trans, useLingui } from '@lingui/react/macro';
import { SettingsCard, CardTile } from '../settings-card';
import { SETTING_LABEL_CLASS } from '../../SettingText';

const PRIVACY_CONTACT_EMAIL = 'support@kangentic.com';
const PRIVACY_CONTACT_MAILTO = `mailto:${PRIVACY_CONTACT_EMAIL}`;

/** A tile's heading, the same weight a setting row's label has. */
function TileHeading({ children }: { children: ReactNode }) {
  return <div className={`${SETTING_LABEL_CLASS} mb-1.5`}>{children}</div>;
}

/**
 * The analytics ID every usage event carries, with a Copy button, so a user can
 * quote it when asking for their data to be deleted. It is the name the mobile
 * app uses. The check beside the button is the confirmation, so a copy raises
 * no toast. Shows nothing while main has no id yet (analytics resolves it at
 * startup).
 */
function AnalyticsIdTile() {
  const { t } = useLingui();
  const [clientId, setClientId] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let cancelled = false;
    window.electronAPI.analytics.getClientId().then(
      (resolvedClientId) => {
        if (!cancelled) setClientId(resolvedClientId);
      },
      // report-ok: the IPC wrap in main reports a failed handler; the tile then stays empty.
      () => {},
    );
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);

  if (!clientId) return null;
  return (
    <CardTile>
      <TileHeading><Trans>Analytics ID</Trans></TileHeading>
      <div className="flex items-center gap-2">
        <code className="font-mono text-xs text-fg-secondary select-text" data-testid="privacy-analytics-id">
          {clientId}
        </code>
        <button
          type="button"
          data-testid="privacy-analytics-id-copy"
          aria-label={t`Copy analytics ID`}
          onClick={() => {
            navigator.clipboard.writeText(clientId).then(
              () => setCopied(true),
              // report-ok: the OS refused the clipboard write, and the button shows no check.
              (error: unknown) => console.warn('[privacy] analytics ID copy failed:', error),
            );
          }}
          className="inline-flex h-6 w-6 items-center justify-center rounded text-fg-muted transition-colors hover:bg-surface-hover hover:text-fg cursor-pointer"
        >
          {copied ? <Check size={14} className="text-green-400" /> : <Copy size={14} />}
        </button>
      </div>
      <p className="mt-1 text-xs text-fg-muted">
        <Trans>Quote it to ask us to delete your data.</Trans>
      </p>
    </CardTile>
  );
}

export function PrivacyTab() {
  const { t } = useLingui();
  return (
    <div className="space-y-4">
      <SettingsCard
        icon={<ChartColumn size={16} />}
        label={t`Analytics`}
        description={t`Usage counts with an analytics ID, never your content.`}
        searchIds={['privacy.info']}
      >
        <CardTile>
          <TileHeading><Trans>What we collect</Trans></TileHeading>
          <ul className="list-disc pl-4 text-sm text-fg-muted space-y-1">
            <li><Trans>App launches, operating system and version, architecture, and app language</Trans></li>
            <li><Trans>App crashes and errors (stack traces with machine-specific paths removed from app code)</Trans></li>
            <li><Trans>For a handled error, its type, a fixed failure code and, for an interface crash, the names of the components it was in (never the error&apos;s own text)</Trans></li>
            <li><Trans>For a failed git step, fixed codes for which git command failed, its exit code, what git refused, the kind of text it wrote, the reason the system gave, the kind of git file found and whether a task folder was left (never git&apos;s own text or its path)</Trans></li>
            <li><Trans>For a task folder that could not be removed, whether the app had just stopped a process there and whether what held it was the app&apos;s own (never which program)</Trans></li>
            <li><Trans>For a deleted project&apos;s folder that could not be removed, a range for how long the app tried, whether a process was left running there and whether what held it was the app&apos;s own (never which program)</Trans></li>
            <li><Trans>When a cleanup of leftover task folders stops itself, how many folders and tasks it counted and a range for the newest folder&apos;s age (never their names)</Trans></li>
            <li><Trans>When the app&apos;s search file is missing, a range for how many of the app&apos;s packages are missing</Trans></li>
            <li><Trans>When the app holds many file handles, ranges for how many it held, of which kinds, and how long it had been running</Trans></li>
            <li><Trans>When a database write had to wait, a range for how long a background write held the database</Trans></li>
            <li><Trans>When the computer runs low on memory, ranges for how much the app, its agents and other programs were using</Trans></li>
            <li><Trans>For a failed automation, its trigger and, for a pasted message, fixed codes for what the paste saw and a size range for the output after it (never the output)</Trans></li>
            <li><Trans>For a pull request read whose output could not be read, a fixed code for its shape, a size range, what asked for it and a range for how long it ran (never the output)</Trans></li>
            <li><Trans>For an agent account whose sign-in could not be read, a fixed code for the shape of the answer and a size range (never the answer)</Trans></li>
            <li><Trans>When no agent account could run a start, how many accounts had each sign-in status (never which accounts)</Trans></li>
            <li><Trans>For an agent that failed to start, whether the computer was online and could look up names (never which network)</Trans></li>
            <li><Trans>For an agent that failed to start on an SSH host, whether a dropped connection lost the host&apos;s answer and whether the host had the request (never which host)</Trans></li>
            <li><Trans>For an agent that failed to start, where its hooks found Node.js, the file type of its command, and a fixed code for a program the shell could not start (never its name)</Trans></li>
            <li><Trans>For an agent that failed to start, fixed codes for a command its shell&apos;s own startup could not run and for what the shell showed last (never the text)</Trans></li>
            <li><Trans>For an agent whose start failed or ran late, whether its CLI trusted Kangentic&apos;s hooks</Trans></li>
            <li><Trans>For an agent whose start failed or ran late, whether Kangentic marked its folder trusted for its CLI (never which folder)</Trans></li>
            <li><Trans>For an agent that failed to start, fixed codes for its last status and screen, how its previous run ended, and what became of the retry (never the text)</Trans></li>
            <li><Trans>For a Designer that stalled at its start, whether its agent had started and where its screen mode was set (never the setting&apos;s value)</Trans></li>
            <li><Trans>For a crash while the app was closing, whether you, an update or the system closed it</Trans></li>
            <li><Trans>For dictation that did not finish in time, the engine and model type, a range for how long the hold lasted, and how the dictation process answered (never what was said)</Trans></li>
            <li><Trans>For a page screenshot that timed out, whether the page was still loading, whether it answered the app, and whether it loaded again meanwhile (never which page)</Trans></li>
            <li><Trans>With an error, the app&apos;s state as fixed ranges: time running, time since the computer woke, which window it came from, whether the window was showing or focused, how long since it was last focused, and whether the processor was slowed</Trans></li>
            <li><Trans>With an error on a Mac, whether App Nap was held off and how hot the computer ran</Trans></li>
            <li><Trans>A random id for each mobile relay connection attempt, which the relay&apos;s own log also keeps for about a week</Trans></li>
            <li><Trans>Task and project creation counts</Trans></li>
            <li><Trans>Agent session starts, exit codes, and duration</Trans></li>
            <li><Trans>Which features get used, as daily counts (never their content)</Trans></li>
            <li><Trans>The domain of an artifact link we do not recognise, once (never the rest of the link)</Trans></li>
            <li><Trans>When a Designer publish gets no link or a resume is turned down, the agent and a fixed reason (never the link or the conversation)</Trans></li>
            <li><Trans>When an artifact or its picture does not draw, or a copied claude.ai page is laid out in a new way, a fixed reason (never the artifact or its link)</Trans></li>
          </ul>
        </CardTile>
        <CardTile>
          <TileHeading><Trans>What we don&apos;t collect</Trans></TileHeading>
          <ul className="list-disc pl-4 text-sm text-fg-muted space-y-1">
            <li><Trans>Task titles, descriptions, or any user-generated content</Trans></li>
            <li><Trans>File paths, project names, or code</Trans></li>
            <li><Trans>Usernames, emails, or account names</Trans></li>
          </ul>
        </CardTile>
        <CardTile className="space-y-2">
          <TileHeading><Trans>How it works</Trans></TileHeading>
          <p className="text-sm text-fg-muted leading-relaxed">
            <Trans>
              Usage analytics go to Kangentic&apos;s own server, which runs Umami, an
              open-source analytics platform. No cookies. Your IP address gives a
              country and region, and is never stored. An analytics ID, not linked
              to your name, email or account, is sent with each event.
            </Trans>
          </p>
          <p className="text-sm text-fg-muted leading-relaxed">
            <Trans>
              Crash and error reports go to Sentry so bugs can be diagnosed and
              fixed. Stack traces are recorded with machine-specific paths removed
              from app code; no task content, code, or personal data is attached.
            </Trans>
          </p>
        </CardTile>
        <AnalyticsIdTile />
      </SettingsCard>

      <SettingsCard
        icon={<HardDrive size={16} />}
        label={t`Knowledge Graph`}
        description={t`What runs on this device, and what goes to the agent you choose.`}
        searchIds={['privacy.info']}
      >
        <CardTile>
          <p className="text-sm text-fg-muted leading-relaxed">
            <Trans>
              Indexing and the local model that finds by meaning live in the{' '}
              <span className="text-fg-secondary">Knowledge Graph</span> tab, and run on your device with
              no API key. When you ask a question, the agent you choose there receives it with the
              board&apos;s task list, the conversation passages and code found for it, and the chat so far.
              To write a task summary, it receives that task&apos;s title, description, commits, changed
              files and closing messages.
            </Trans>
          </p>
        </CardTile>
      </SettingsCard>

      <SettingsCard
        icon={<ToggleLeft size={16} />}
        label={t`Opting out`}
        description={t`Environment variables that turn telemetry off.`}
        searchIds={['privacy.info']}
      >
        <CardTile>
          <p className="text-sm text-fg-muted leading-relaxed">
            <Trans>
              Set <code className="font-mono">KANGENTIC_TELEMETRY=0</code> as an environment variable to
              disable all telemetry (analytics and error reporting). Set{' '}
              <code className="font-mono">KANGENTIC_ERROR_REPORTING=0</code> to disable only error
              reporting while keeping usage analytics.
            </Trans>
          </p>
        </CardTile>
      </SettingsCard>

      <SettingsCard
        icon={<Mail size={16} />}
        label={t`Questions`}
        description={t`Ask us anything about what Kangentic collects.`}
        searchIds={['privacy.info']}
      >
        <CardTile>
          <p className="text-sm text-fg-muted leading-relaxed">
            <Trans>
              Write to{' '}
              <button
                type="button"
                data-testid="privacy-contact-email"
                onClick={() => void window.electronAPI.shell.openExternal(PRIVACY_CONTACT_MAILTO)}
                className="text-fg-secondary underline underline-offset-2 hover:text-fg transition-colors cursor-pointer"
              >
                {PRIVACY_CONTACT_EMAIL}
              </button>
              .
            </Trans>
          </p>
        </CardTile>
      </SettingsCard>
    </div>
  );
}
