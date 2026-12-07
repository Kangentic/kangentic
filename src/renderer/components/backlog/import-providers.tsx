import React from 'react';
import { SquareKanban, CircleDot, Cloud, Terminal } from 'lucide-react';
import { msg } from '@lingui/core/runtime-macro';
import { GitHubIcon } from '../icons/GitHubIcon';
import { ArtifactPlatformLogo } from '../VendorMark';
import { AsanaSetupDialog } from '../asana/AsanaSetupDialog';
import { JiraConnectDialog } from '../jira/JiraConnectDialog';
import { LinearSetupDialog } from '../linear/LinearSetupDialog';
import { LinearTeamPicker } from '../linear/LinearTeamPicker';
import { TrelloSetupDialog } from '../trello/TrelloSetupDialog';
import { TrelloBoardPicker } from '../trello/TrelloBoardPicker';
import { GitLabConnectDialog } from './gitlab/GitLabConnectDialog';
import { BitbucketConnectDialog } from './bitbucket/BitbucketConnectDialog';
import { translateText } from '../../i18n/translate';
import type { LocalizedText } from '../../../shared/i18n/text';
import type { BoardConnectPrefill, ExternalSource, ImportSource } from '../../../shared/types';

/** What a provider's Connect dialog takes. `initialError` shows why it was reopened. */
export interface ProviderSetupDialogProps {
  onClose: () => void;
  /** Called once the credential is checked and saved. */
  onSaved: () => void;
  initialError?: string | null;
  /** What to fill in again when reopened for a sign-in that stopped working (Jira's site and email). */
  prefill?: BoardConnectPrefill;
  /** Why Connect opened on a sign-in that works, shown muted above the choices (a read-only sign-in). */
  notice?: string | null;
}

/** A provider's answer to `getStatus`. Only a per-site provider (Jira) fills the optional fields. */
export interface ProviderAuthStatus {
  connected: boolean;
  /** `ambiguous-site`: typed text names no site and several are connected, so a link is needed. */
  reason?: 'none' | 'ambiguous-site';
  prefill?: BoardConnectPrefill;
  /** The saved sign-in can read but not write (GitLab's read_api), so it imports but cannot create a merge request. */
  readOnly?: boolean;
}

/**
 * A provider that signs in through Kangentic rather than a CLI. The popover asks
 * `getStatus` with no target when the provider is picked and opens `SetupDialog`
 * when no sign-in is saved, and the Import dialog's error banner offers the same
 * dialog as a Connect button.
 */
export interface ProviderAuth {
  /**
   * With no `target`, whether any sign-in is saved for the provider. `target` is
   * the pasted link or a saved source's repository, for a provider with `checksPastedLink`.
   */
  getStatus: (target?: string) => Promise<ProviderAuthStatus>;
  SetupDialog: React.ComponentType<ProviderSetupDialogProps>;
  /**
   * The sign-in belongs to the site a link names (Jira, GitLab), so besides the
   * check on pick, the popover asks `getStatus` with the pasted link when Connect
   * is clicked, opens Connect for that site when it has no sign-in, and continues
   * the add once the dialog saves.
   */
  checksPastedLink?: boolean;
  /**
   * Each saved source's row menu offers Reconnect, which opens Connect for that
   * source's site to replace its sign-in (an expired one, or one granted too little).
   */
  reconnect?: boolean;
}

/** What a source picker takes: it replaces the URL field for a provider that lists its sources. */
export interface SourcePickerProps {
  /** The provider the step is for. Its logo and name head the step. */
  provider: Provider;
  existingSources: ImportSource[];
  /** Add the picked source by its URL, the same path a pasted URL takes. */
  onPick: (url: string) => void;
  /** Open a source that is already saved. */
  onOpenExisting: (source: ImportSource) => void;
  onBack: () => void;
  /** The list failed on sign-in (a revoked key, an expired sign-in): reopen Connect with the provider's message. */
  onAuthFailed: (message: string) => void;
  /** True while a pick is being added. */
  busy: boolean;
  error: string | null;
}

// Text here is a descriptor (or a provider's own name, which stays a plain string)
// resolved with `translateText` where it renders, since this table is built at
// module load, before the session's catalog is active. Placeholders are example
// URLs and stay as written.
export interface SourceTypeOption {
  value: ExternalSource;
  label: LocalizedText;
  description: LocalizedText;
  /** The URL field's example. Absent for a source added by folder. */
  placeholder?: string;
  hint?: LocalizedText;
  /** Absent: the row shows its label and description alone. */
  icon?: React.ReactNode;
  /** Shown in place of the URL field: the provider lists its sources and the user picks one. */
  picker?: React.ComponentType<SourcePickerProps>;
  /**
   * Present for a source added by choosing a folder on this computer (an
   * Obsidian vault): picking the type opens the system folder dialog with this
   * title, and the chosen path is the source's URL. A saved source of this type
   * shows its path in a tooltip, and the Import dialog offers Choose folder when
   * the folder has gone.
   */
  folder?: { dialogTitle: LocalizedText };
  /** The source field's label in the add form. Absent: "URL". */
  fieldLabel?: LocalizedText;
  /**
   * The source's items have no open or closed state, status or assignee, so
   * the Import dialog leaves out the Open/Closed toggle.
   */
  itemsHaveNoState?: boolean;
  /**
   * The source field is a script, shown as a textarea. Enter inserts a newline;
   * Connect submits.
   */
  multiline?: boolean;
  /**
   * The source has no name of its own (no tracker names a script), so its form
   * asks for one, required and first. The saved row and the Import dialog show it.
   */
  named?: boolean;
}

export interface Provider {
  id: string;
  label: LocalizedText;
  icon: React.ReactNode;
  available: boolean;
  comingSoon?: boolean;
  /** Present for a provider that signs in through Kangentic (Asana, Jira, Linear, Trello, GitLab). */
  auth?: ProviderAuth;
  sourceTypes: SourceTypeOption[];
}

const OBSIDIAN_FOLDER_DIALOG_TITLE = msg({ message: 'Choose a folder in your Obsidian vault', context: 'import folder dialog' });
const SCRIPT_LABEL = msg({ message: 'Script', context: 'import provider' });

export const PROVIDERS: Provider[] = [
  {
    id: 'github',
    label: 'GitHub', // i18n-ok: a provider's own name
    icon: <GitHubIcon size={18} />,
    available: true,
    sourceTypes: [
      {
        value: 'github_issues',
        label: msg({ message: 'Issues', context: 'import source type' }),
        description: msg({ message: 'Import from a repository issue tracker', context: 'import source type' }),
        placeholder: 'https://github.com/owner/repo', // i18n-ok: an example URL
        hint: msg({ message: 'Paste the full URL to your GitHub repository', context: 'import source type' }),
        icon: <CircleDot size={16} />,
      },
      {
        value: 'github_projects',
        label: msg({ message: 'Projects', context: 'import source type' }),
        description: msg({ message: 'Import from a GitHub Project board', context: 'import source type' }),
        placeholder: 'https://github.com/orgs/owner/projects/1', // i18n-ok: an example URL
        hint: msg({ message: 'Paste the full URL to your GitHub Project', context: 'import source type' }),
        icon: <SquareKanban size={16} />,
      },
    ],
  },
  {
    id: 'azure',
    label: 'Azure DevOps', // i18n-ok: a provider's own name
    icon: <Cloud size={18} />,
    available: true,
    sourceTypes: [
      {
        value: 'azure_devops',
        label: msg({ message: 'Work Items', context: 'import source type' }),
        description: msg({ message: 'Import from Azure DevOps boards', context: 'import source type' }),
        placeholder: 'https://dev.azure.com/org/project', // i18n-ok: an example URL
        hint: msg({ message: 'Paste any Azure DevOps project URL (boards, sprints, backlogs, etc.)', context: 'import source type' }),
        icon: <SquareKanban size={16} />,
      },
    ],
  },
  {
    id: 'asana',
    label: 'Asana', // i18n-ok: a provider's own name
    icon: <SquareKanban size={18} />,
    available: true,
    auth: {
      getStatus: () => window.electronAPI.backlog.asana.authStatus(),
      SetupDialog: AsanaSetupDialog,
    },
    sourceTypes: [
      {
        value: 'asana',
        label: msg({ message: 'Project', context: 'import source type' }),
        description: msg({ message: 'Import tasks from an Asana project', context: 'import source type' }),
        placeholder: 'https://app.asana.com/0/1234567890/list', // i18n-ok: an example URL
        hint: msg({ message: 'Paste any Asana project URL (list, board, or calendar view).', context: 'import source type' }),
        icon: <SquareKanban size={16} />,
      },
    ],
  },
  {
    id: 'jira',
    label: 'Jira', // i18n-ok: a provider's own name
    icon: <ArtifactPlatformLogo platformId="jira" size={16} />,
    available: true,
    auth: {
      getStatus: (target) => window.electronAPI.backlog.jira.authStatus(target),
      SetupDialog: JiraConnectDialog,
      checksPastedLink: true,
    },
    sourceTypes: [
      {
        value: 'jira',
        label: msg({ message: 'Issues', context: 'import source type' }),
        description: msg({ message: 'Import from a Jira board, project, filter or search', context: 'import source type' }),
        placeholder: 'https://your-site.atlassian.net/jira/software/projects/ENG/boards/12', // i18n-ok: an example URL
        hint: msg({ message: 'Paste a Jira link, or type JQL.', context: 'import source type' }),
        icon: <ArtifactPlatformLogo platformId="jira" size={16} />,
      },
    ],
  },
  {
    id: 'linear',
    label: 'Linear', // i18n-ok: a provider's own name
    icon: <ArtifactPlatformLogo platformId="linear" size={16} />,
    available: true,
    auth: {
      getStatus: () => window.electronAPI.backlog.linear.authStatus(),
      SetupDialog: LinearSetupDialog,
    },
    sourceTypes: [
      {
        value: 'linear',
        label: msg({ message: 'Team', context: 'import source type' }),
        description: msg({ message: 'Import issues from a Linear team', context: 'import source type' }),
        placeholder: 'https://linear.app/acme/team/ENG/all', // i18n-ok: an example URL
        hint: msg({ message: 'Paste the URL of any page in your Linear team.', context: 'import source type' }),
        icon: <ArtifactPlatformLogo platformId="linear" size={16} />,
        picker: LinearTeamPicker,
      },
    ],
  },
  {
    id: 'gitlab',
    label: 'GitLab', // i18n-ok: a provider's own name
    icon: <ArtifactPlatformLogo platformId="gitlab" size={16} />,
    available: true,
    auth: {
      getStatus: (target) => window.electronAPI.backlog.gitlab.authStatus(target),
      SetupDialog: GitLabConnectDialog,
      checksPastedLink: true,
      reconnect: true,
    },
    sourceTypes: [
      {
        value: 'gitlab',
        label: msg({ message: 'Issues', context: 'import source type' }),
        description: msg({ message: 'Import from a GitLab project, group or board', context: 'import source type' }),
        placeholder: 'https://gitlab.com/acme/web', // i18n-ok: an example URL
        hint: msg({ message: 'Paste a GitLab project, group or board link.', context: 'import source type' }),
        icon: <ArtifactPlatformLogo platformId="gitlab" size={16} />,
      },
    ],
  },
  {
    id: 'bitbucket',
    label: 'Bitbucket', // i18n-ok: a provider's own name
    icon: <ArtifactPlatformLogo platformId="bitbucket" size={16} />,
    available: true,
    auth: {
      getStatus: (target) => window.electronAPI.backlog.bitbucket.authStatus(target),
      SetupDialog: BitbucketConnectDialog,
      checksPastedLink: true,
      reconnect: true,
    },
    sourceTypes: [
      {
        value: 'bitbucket',
        label: msg({ message: 'Pull requests', context: 'import source type' }),
        description: msg({ message: 'Import open pull requests from a Bitbucket repository', context: 'import source type' }),
        placeholder: 'https://bitbucket.org/acme/web', // i18n-ok: an example URL
        hint: msg({ message: 'Paste a Bitbucket Cloud or Data Center repository link.', context: 'import source type' }),
        icon: <ArtifactPlatformLogo platformId="bitbucket" size={16} />,
      },
    ],
  },
  {
    id: 'obsidian',
    label: 'Obsidian', // i18n-ok: a provider's own name
    icon: <ArtifactPlatformLogo platformId="obsidian" size={16} />,
    available: true,
    sourceTypes: [
      {
        value: 'obsidian_notes',
        label: msg({ message: 'Notes', context: 'import source type' }),
        description: msg({ message: 'Each note becomes a task', context: 'import source type' }),
        folder: { dialogTitle: OBSIDIAN_FOLDER_DIALOG_TITLE },
      },
      {
        value: 'obsidian_checklist',
        label: msg({ message: 'Checklist items', context: 'import source type' }),
        description: msg({ message: 'Each - [ ] line becomes a task', context: 'import source type' }),
        folder: { dialogTitle: OBSIDIAN_FOLDER_DIALOG_TITLE },
      },
    ],
  },
  {
    id: 'trello',
    label: 'Trello', // i18n-ok: a provider's own name
    icon: <ArtifactPlatformLogo platformId="trello" size={15} />,
    available: true,
    auth: {
      getStatus: () => window.electronAPI.backlog.trello.authStatus(),
      SetupDialog: TrelloSetupDialog,
    },
    sourceTypes: [
      {
        value: 'trello',
        label: msg({ message: 'Board', context: 'import source type' }),
        description: msg({ message: 'Import cards from a Trello board', context: 'import source type' }),
        placeholder: 'https://trello.com/b/AbC123xy/sprint-board', // i18n-ok: an example URL
        hint: msg({ message: 'Paste the URL of a Trello board.', context: 'import source type' }),
        icon: <ArtifactPlatformLogo platformId="trello" size={15} />,
        picker: TrelloBoardPicker,
      },
    ],
  },
  {
    id: 'script',
    label: SCRIPT_LABEL,
    icon: <Terminal size={16} />,
    available: true,
    sourceTypes: [
      {
        value: 'script',
        label: SCRIPT_LABEL,
        description: msg({ message: 'A command that prints JSON tasks', context: 'import source type' }),
        fieldLabel: msg({ message: 'Script', context: 'import source field' }),
        placeholder: 'node scripts/list-changes.js', // i18n-ok: an example command
        hint: msg({ message: 'Runs in the project folder with your terminal\'s shell and prints a JSON array of items with id and title.', context: 'import source type' }),
        icon: <Terminal size={16} />,
        multiline: true,
        itemsHaveNoState: true,
        named: true,
      },
    ],
  },
];

/** The source type `source` names, for its per-type behavior (a folder source's tooltip). */
export function getSourceTypeOption(source: ExternalSource): SourceTypeOption | undefined {
  for (const provider of PROVIDERS) {
    const sourceType = provider.sourceTypes.find((candidate) => candidate.value === source);
    if (sourceType) return sourceType;
  }
  return undefined;
}

/** The provider whose source types include `source`. */
export function getProviderForSource(source: ExternalSource): Provider | undefined {
  return PROVIDERS.find((provider) => provider.sourceTypes.some((sourceType) => sourceType.value === source));
}

/** The provider and source type as one phrase ("GitHub Issues"), whose word order a language may change. */
const SOURCE_LABEL_MESSAGE = msg({ message: '{provider} {sourceType}', context: 'import source' });

/** Get a human-readable label for a source type (e.g., "GitHub Issues", "Azure DevOps Work Items"). */
export function getSourceLabel(source: ExternalSource): string {
  const provider = getProviderForSource(source);
  const sourceType = getSourceTypeOption(source);
  if (!provider || !sourceType) return source;
  const providerLabel = translateText(provider.label);
  const sourceTypeLabel = translateText(sourceType.label);
  // A source type named after its provider (Script) reads once.
  if (providerLabel === sourceTypeLabel) return providerLabel;
  return translateText(SOURCE_LABEL_MESSAGE, { provider: providerLabel, sourceType: sourceTypeLabel });
}

/**
 * The add and edit form's title: the provider's name, with the source type when
 * the provider offers more than one ("GitHub Issues").
 */
export function getSourceFormTitle(provider: Provider, sourceType: SourceTypeOption): string {
  return provider.sourceTypes.length > 1 ? getSourceLabel(sourceType.value) : translateText(provider.label);
}

const SCOPE_KIND_LABELS = {
  project: msg({ message: 'Project', context: 'import source type' }),
  group: msg({ message: 'Group', context: 'import source type' }),
} as const;

/** A saved source on a server that is not the provider's own cloud ("GitLab Project on git.example.com"). */
const SOURCE_ON_HOST_MESSAGE = msg({ message: '{sourceLabel} on {host}', context: 'import source' });

/**
 * The subtitle a saved source shows under its name. A source that says what it
 * names (a GitLab project or group) shows that in place of its source type, and
 * one on a self-managed server adds the server.
 */
export function getSavedSourceLabel(source: ImportSource): string {
  const provider = getProviderForSource(source.source);
  const sourceLabel = provider && source.scopeKind
    ? translateText(SOURCE_LABEL_MESSAGE, {
        provider: translateText(provider.label),
        sourceType: translateText(SCOPE_KIND_LABELS[source.scopeKind]),
      })
    : getSourceLabel(source.source);
  return source.host ? translateText(SOURCE_ON_HOST_MESSAGE, { sourceLabel, host: source.host }) : sourceLabel;
}

/** Get the provider icon for a source type. Returns the icon at its default size. */
export function getSourceIcon(source: ExternalSource, size?: number): React.ReactNode {
  const provider = getProviderForSource(source);
  if (!provider) return <GitHubIcon size={size ?? 18} />;
  if (size !== undefined) {
    return React.cloneElement(provider.icon as React.ReactElement<{ size: number }>, { size });
  }
  return provider.icon;
}

/**
 * Get the provider's display label (e.g., "GitHub", "Azure DevOps"). Takes any
 * string, since a stored item's source may predate today's list; an unknown
 * source shows its raw id.
 */
export function getProviderLabel(source: string): string {
  for (const provider of PROVIDERS) {
    for (const sourceType of provider.sourceTypes) {
      if (sourceType.value === source) return translateText(provider.label);
    }
  }
  return source;
}
