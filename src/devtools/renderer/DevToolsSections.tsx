import { Network, Compass, Megaphone, Sparkles, Wrench } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import type { AppConfig, UpdateStatus } from '../../shared/types';
import type { Announcement, AnnouncementArchiveEntry } from '../../shared/announcements';
import { DOCS_URLS } from '../../shared/docs-links';
import { useScopedUpdate } from '../../renderer/components/settings/shared';
import { useConfigStore } from '../../renderer/stores/config-store';
import { useProjectStore } from '../../renderer/stores/project-store';
import { useUpdaterStore } from '../../renderer/stores/updater-store';
import { useAnnouncementsStore } from '../../renderer/stores/announcements-store';
import { SettingsCard, CardToggleRow, CardTile } from '../../renderer/components/settings/settings-card';
import { settingProps } from '../../renderer/components/settings/settings-registry';
import { SETTING_LABEL_CLASS, SETTING_DESCRIPTION_CLASS } from '../../renderer/components/SettingText';

const FIXTURE_RELEASE_NOTES = `## Breaking changes

- The Repository folder import source is removed. Add a Script source in its place.

## Features

- **Updates page** - see what changed and restart to update from one place.
- **Faster board load** - the initial swimlane render is now [twice as fast](https://github.com/Kangentic/kangentic).

## Fixes

- Fixed a crash when opening an empty board.
- \`Escape\` now closes the Updates page like every other page.
- One.
- Two.
- Three.
- Four.
- Five.

## Other

- Docs and tests caught up with the release.
`;

/**
 * The updater states the Updates page and the rail draw, for a dev session:
 * the updater itself only runs on a packaged build. Store-only, so the next
 * real status (an HMR re-sync reads main's) puts it back.
 */
const DEV_UPDATE_STATES: ReadonlyArray<{ label: string; status: UpdateStatus }> = [
  { label: 'Checking', status: { phase: 'checking', passwordRequired: false, supported: true } },
  { label: 'Ready', status: { phase: 'ready', version: '99.0.0', releaseNotes: FIXTURE_RELEASE_NOTES, releaseDate: new Date().toISOString(), passwordRequired: false, supported: true } },
  { label: 'Ready, password', status: { phase: 'ready', version: '99.0.0', releaseNotes: FIXTURE_RELEASE_NOTES, releaseDate: new Date().toISOString(), passwordRequired: true, supported: true } },
  { label: 'Waiting', status: { phase: 'waiting', version: '99.0.0', releaseNotes: FIXTURE_RELEASE_NOTES, waitingAgentCount: 2, passwordRequired: false, supported: true } },
  { label: 'Blocked', status: { phase: 'blocked', version: '99.0.0', releaseNotes: FIXTURE_RELEASE_NOTES, passwordRequired: true, supported: true, blocked: { message: 'No graphical password prompt, such as pkexec, is installed.', installCommand: 'sudo apt install /home/dev/.cache/kangentic-updater/pending/kangentic_99.0.0_amd64.deb' } } },
  { label: 'Up to date', status: { phase: 'up-to-date', lastCheckedAt: new Date().toISOString(), passwordRequired: false, supported: true } },
];

function isoDaysAgo(days: number): string {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
}

/**
 * A feed and archive shaped like a real poll's output, exercising every
 * announcement surface at once: the banner takes the highest-priority active
 * entry, the badge counts the two unread, and history additionally carries an
 * entry that is NO LONGER active, which is the case only the local archive can
 * produce.
 *
 * Ids are stamped per click rather than fixed. Dismissal persists per id in
 * `dismissedAnnouncementIds`, so a fixed id would hide the banner permanently
 * after the first dismissal with no UI to undo it. Stale fixture ids drain
 * themselves on the next dismissal (computeDismissedIdsAfterDismiss prunes to
 * ids still in the active feed).
 */
function buildAnnouncementFixture(): {
  active: Announcement[];
  history: AnnouncementArchiveEntry[];
} {
  const stamp = Date.now();
  const headline: Announcement = {
    id: `dev-fixture-headline-${stamp}`,
    title: 'Kangentic Mobile is live on iOS and Android',
    body: 'Check on your agents, answer their prompts, and review diffs from your phone. Scan a code below with your phone\'s camera to open its store listing.',
    links: [],
    sections: [
      {
        heading: 'Get the app',
        links: [
          { label: 'App Store (iPhone)', url: 'https://apps.apple.com/app/kangentic/id6794952339', qr: true },
          { label: 'Google Play (Android)', url: 'https://play.google.com/store/apps/details?id=com.kangentic.mobile', qr: true },
        ],
      },
      {
        heading: 'After installing: pair your desktop',
        body: 'Turn on **Mobile bridge** in Settings > Mobile Devices, click **Pair a device**, and scan the code it shows with the app.',
        links: [{ label: 'Kangentic Mobile docs', url: DOCS_URLS.mobile }],
      },
    ],
    publishedAt: isoDaysAgo(2),
    priority: 5,
  };
  const secondary: Announcement = {
    id: `dev-fixture-secondary-${stamp}`,
    title: 'Agent Monitor now spans every project',
    body: 'One view over every running agent on this machine, not just the open project.',
    links: [{ label: 'Read the docs', url: DOCS_URLS.gettingStarted }],
    publishedAt: isoDaysAgo(16),
  };
  const retired: Announcement = {
    id: `dev-fixture-retired-${stamp}`,
    title: 'Command Terminal: multiple terminals, tiled and persistent',
    body: 'Expired upstream, kept by the local archive. Proves history outlives the feed.',
    links: [],
    publishedAt: isoDaysAgo(120),
  };

  return {
    active: [headline, secondary],
    history: [
      { announcement: headline, firstSeenAt: isoDaysAgo(2), readAt: null },
      { announcement: secondary, firstSeenAt: isoDaysAgo(16), readAt: null },
      { announcement: retired, firstSeenAt: isoDaysAgo(120), readAt: isoDaysAgo(119) },
    ],
  };
}

/**
 * A dev-only trigger row, in its own settings-card tile: what it opens on the
 * left, the button that opens it on the right. Local to this file so the whole
 * row stays inside the build-excluded `src/devtools/` tree. The title and
 * description use the settings label classes, so it reads as a row like any
 * other in the panel.
 */
function ActionRow({
  icon: Icon,
  title,
  description,
  note,
  label,
  onClick,
  testId,
  disabled,
}: {
  icon: LucideIcon;
  title: string;
  description: string;
  /**
   * An extra line under the description, for giving a disabled button its
   * reason. A `title` tooltip cannot do that job: a disabled button leaves the
   * tab order and fires no pointer events, so the tooltip is unreachable by
   * both keyboard and hover.
   */
  note?: string;
  label: string;
  onClick: () => void;
  testId: string;
  disabled?: boolean;
}) {
  return (
    <CardTile className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className={SETTING_LABEL_CLASS}>{title}</div>
          <div className={SETTING_DESCRIPTION_CLASS}>{description}</div>
          {note && <div className="mt-1 text-xs text-fg-faint">{note}</div>}
        </div>
        <button
          type="button"
          onClick={onClick}
          disabled={disabled}
          data-testid={testId}
          className={`inline-flex flex-shrink-0 items-center gap-1.5 rounded-md border border-edge/60 bg-surface-inset/40 px-2.5 py-1 text-xs font-medium text-fg-secondary transition-colors ${
            disabled
              ? 'opacity-40 cursor-not-allowed'
              : 'hover:border-accent/50 hover:bg-accent/10 hover:text-fg'
          }`}
        >
          <Icon size={13} />
          {label}
        </button>
    </CardTile>
  );
}

/**
 * Dev-only sections appended to the bottom of the product Developer
 * settings tab. Rendered only when `__KANGENTIC_DEV__` is true at compile
 * time; production builds tree-shake this entire file out.
 *
 * Built from the settings card pieces, like every other settings tab, so the
 * dev-only cards read as the same panel. The boundary between product and dev
 * surfaces is the card titles, which say "Dev".
 */
export function DevToolsSections({ globalConfig }: { globalConfig: AppConfig }) {
  const updateGlobal = useScopedUpdate('global');
  const currentProject = useProjectStore((state) => state.currentProject);
  const developerConfig = globalConfig.developer ?? {};
  // Inspection bridge defaults ON in dev builds when the user has never
  // touched the toggle. `??` returns the right-hand side only when the
  // stored value is null/undefined; explicit `false` is respected. Mirror
  // of `safeReadDeveloperFlag` in `src/main/index.ts` so the displayed
  // toggle state matches the actual bridge state.
  const inspectionEnabled = developerConfig.previewInspectionServer ?? __KANGENTIC_DEV__;
  // Eval defaults ON in dev builds (mirrors the inspection bridge) so the
  // agent-driven workflow has the high-risk endpoints available on every
  // `/preview` without a manual toggle. Localhost-only and excluded from
  // production builds. An explicit stored value still wins.
  const evalEnabled = developerConfig.previewEvalEnabled ?? __KANGENTIC_DEV__;
  // On by default in every dev build, mirroring `defaultDeveloperFlag`: the
  // profiler's own work is held to the diagnostics budget, so it stays on.
  const stallProfilerEnabled = developerConfig.stallProfiler ?? __KANGENTIC_DEV__;

  return (
    <>
      <SettingsCard
        icon={<Network size={16} />}
        label="Dev inspection bridge"
        description="The localhost bridge behind the devtools MCP tools."
        searchIds={['developer.previewInspectionServer', 'developer.previewEvalEnabled', 'developer.stallProfiler']}
      >
        <CardToggleRow
          {...settingProps('developer.previewInspectionServer')}
          checked={inspectionEnabled}
          onChange={(value) => updateGlobal({ developer: { previewInspectionServer: value } })}
        />
        <CardToggleRow
          {...settingProps('developer.previewEvalEnabled')}
          checked={evalEnabled}
          onChange={(value) => updateGlobal({ developer: { previewEvalEnabled: value } })}
        />
        <CardToggleRow
          {...settingProps('developer.stallProfiler')}
          checked={stallProfilerEnabled}
          onChange={(value) => updateGlobal({ developer: { stallProfiler: value } })}
        />
      </SettingsCard>

      <SettingsCard
        icon={<Wrench size={16} />}
        label="Dev triggers"
        description="Open the surfaces a dev session cannot reach on its own."
        searchIds={['developer.devTriggers']}
      >

      {/* initUpdater() registers no-ops on !app.isPackaged (see
          src/main/updater.ts), so no update ever lands while dogfooding from
          `npm start`. Each trigger pushes one updater state into the store
          with fixture notes, so the rail, the toast and the Updates page stay
          visible to whoever is working on them. */}
      {DEV_UPDATE_STATES.map(({ label, status }) => (
        <ActionRow
          key={label}
          icon={Sparkles}
          title={`Update: ${label}`}
          description="Push this updater status into the store and open the Updates page."
          label="Show"
          testId={`dev-trigger-update-${status.phase}${status.passwordRequired ? '-password' : ''}`}
          onClick={() => {
            useUpdaterStore.getState().receiveStatus(status);
            useUpdaterStore.getState().openPage();
          }}
        />
      ))}

      {/* The announcements poll runs 10s after launch and then every 4 hours
          against the live feed on `main`, so in dev you wait on the network to
          see one, and the feed usually holds a single entry - which is not
          enough to exercise the badge count, the multi-row history, or a
          history entry that has left the active set.

          This pushes the same two store actions the announcements:changed IPC
          push calls, exactly as the update triggers above reuse
          receiveStatus. It is store-only: the real poll ALSO writes the archive
          sidecar, so this does not survive an HMR resync or the next real poll,
          both of which re-read main's copy. Use KANGENTIC_ANNOUNCEMENTS_URL
          against a local fixture file when you need the persistent path. */}
      <ActionRow
        icon={Megaphone}
        title="Announcements Feed"
        description="Push two active announcements plus an expired one, so the banner, the News badge on the rail, and the Announcements page all have something to show without waiting on the 4-hour poll. Not persisted: a resync or the next real poll replaces it."
        label="Seed feed"
        testId="dev-trigger-announcements-feed"
        onClick={() => {
          const { active, history } = buildAnnouncementFixture();
          const store = useAnnouncementsStore.getState();
          store.receiveActive(active);
          store.receiveHistory(history);
        }}
      />

      {/* Onboarding auto-opens once per project and retires itself on skip or
          completion, so re-running the flow has no trigger at all after that
          first time - which is exactly what working on it needs. RESTART, not
          reopen: merely reopening shows a checklist still ticked from the last
          run, because the baseline steps 1 and 2 compare against is captured
          first-write-wins and never re-taken. Disabled with no project rather
          than hidden: this is a `category: 'system'` tab, so it renders with
          none open, and firing the setter then leaves the store flag true
          behind a dialog that returns null, with nothing on screen to unset
          it. */}
      <ActionRow
        icon={Compass}
        title="Onboarding Checklist"
        description="Restart the welcome checklist for the current project from step one. Clears its recorded progress; steps that read live board state stay ticked while those tasks exist."
        note={currentProject ? undefined : 'Open a project first - the checklist runs against the current one.'}
        label="Restart checklist"
        testId="dev-trigger-onboarding-checklist"
        disabled={!currentProject}
        onClick={() => {
          if (!currentProject) return;
          // Reset first, THEN open: the dialog re-baselines on mount and that capture is
          // first-write-wins, so opening before the write lands keeps steps 1 and 2 ticked.
          // The catch is load-bearing, not decoration: `updateConfig` does not swallow a
          // failed `config.set`, so without it a failed write leaves the fulfillment handler
          // unrun (the button silently does nothing) and the rejection unhandled.
          void useConfigStore.getState().resetOnboarding(currentProject.id)
            .then(() => {
              useConfigStore.getState().setOnboardingChecklistOpen(true);
            })
            .catch((resetError) => {
              console.warn('[DEV] Onboarding reset failed:', resetError);
            });
        }}
      />
      </SettingsCard>
    </>
  );
}
