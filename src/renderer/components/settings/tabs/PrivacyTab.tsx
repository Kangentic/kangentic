import type { ReactNode } from 'react';
import { ChartColumn, HardDrive, Mail, ToggleLeft } from 'lucide-react';
import { Trans, useLingui } from '@lingui/react/macro';
import { SettingsCard, CardTile } from '../settings-card';
import { SETTING_LABEL_CLASS } from '../../SettingText';

const PRIVACY_CONTACT_EMAIL = 'support@kangentic.com';
const PRIVACY_CONTACT_MAILTO = `mailto:${PRIVACY_CONTACT_EMAIL}`;

/** A tile's heading, the same weight a setting row's label has. */
function TileHeading({ children }: { children: ReactNode }) {
  return <div className={`${SETTING_LABEL_CLASS} mb-1.5`}>{children}</div>;
}

export function PrivacyTab() {
  const { t } = useLingui();
  return (
    <div className="space-y-4">
      <SettingsCard
        icon={<ChartColumn size={16} />}
        label={t`Analytics`}
        description={t`Anonymous analytics only. No personal data collected.`}
        searchIds={['privacy.info']}
      >
        <CardTile>
          <TileHeading><Trans>What we collect</Trans></TileHeading>
          <ul className="list-disc pl-4 text-sm text-fg-muted space-y-1">
            <li><Trans>App launches, platform, and architecture</Trans></li>
            <li><Trans>App crashes and errors (stack traces with machine-specific paths removed from app code)</Trans></li>
            <li><Trans>For a handled error, its type, a fixed failure code and, for an interface crash, the names of the components it was in (never the error&apos;s own text)</Trans></li>
            <li><Trans>For a failed git step, fixed codes for what git refused and the reason the system gave (never git&apos;s own text)</Trans></li>
            <li><Trans>When the app holds many file handles, ranges for how many it held, of which kinds, and how long it had been running</Trans></li>
            <li><Trans>When a database write had to wait, a range for how long a background write held the database</Trans></li>
            <li><Trans>When the computer runs low on memory, ranges for how much the app, its agents and other programs were using</Trans></li>
            <li><Trans>For a failed automation, its trigger and, for a pasted message, fixed codes for what the paste saw and a size range for the output after it (never the output)</Trans></li>
            <li><Trans>For a pull request read whose output could not be read, a fixed code for its shape and a size range (never the output)</Trans></li>
            <li><Trans>For an agent that failed to start, whether the computer was online and could look up names (never which network)</Trans></li>
            <li><Trans>For dictation that did not finish in time, the engine and model type, a range for how long the hold lasted, and how the dictation process answered (never what was said)</Trans></li>
            <li><Trans>With an error, the app&apos;s state as fixed ranges: time running, time since the computer woke, which window it came from, whether the window was showing or focused, how long since it was last focused, and whether the processor was slowed</Trans></li>
            <li><Trans>With an error on a Mac, whether App Nap was held off</Trans></li>
            <li><Trans>A random id for each mobile relay connection attempt, which the relay&apos;s own log also keeps for about a week</Trans></li>
            <li><Trans>Task and project creation counts</Trans></li>
            <li><Trans>Agent session starts, exit codes, and duration</Trans></li>
            <li><Trans>Which features get used, as daily counts (never their content)</Trans></li>
            <li><Trans>The domain of an artifact link we do not recognise, once (never the rest of the link)</Trans></li>
          </ul>
        </CardTile>
        <CardTile>
          <TileHeading><Trans>What we don&apos;t collect</Trans></TileHeading>
          <ul className="list-disc pl-4 text-sm text-fg-muted space-y-1">
            <li><Trans>Task titles, descriptions, or any user-generated content</Trans></li>
            <li><Trans>File paths, project names, or code</Trans></li>
            <li><Trans>Usernames, emails, or any personally identifiable information</Trans></li>
          </ul>
        </CardTile>
        <CardTile className="space-y-2">
          <TileHeading><Trans>How it works</Trans></TileHeading>
          <p className="text-sm text-fg-muted leading-relaxed">
            <Trans>
              Usage analytics are powered by Aptabase, a privacy-first platform.
              No cookies. IP addresses are used for geographic lookup only, then
              discarded. A single anonymous, non-reversible install id counts unique
              installs; it contains no personal data. GDPR-compliant by design.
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
              reporting while keeping anonymous analytics.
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
