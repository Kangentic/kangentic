import type {
  ExternalIssue,
  ExternalSource,
  FileAttachmentRef,
  ImportCheckCliResult,
  ImportExecuteInput,
  ImportFetchInput,
  ImportFetchResult,
  ImportSource,
  Task,
} from '../../../shared/types';
import type { ParsedIssueLink } from '../../../shared/issue-links/issue-reference';

export type { FileAttachmentRef } from '../../../shared/types';

/** Downloaded attachment from a board adapter. */
export interface DownloadedAttachment {
  filename: string;
  data: string;
  mediaType: string;
  sizeBytes: number;
  sourceUrl: string;
}

/** What `BoardAdapter.prepareSource` resolved for a source before it is saved. */
export interface PreparedSource {
  label: string;
  /** The repository completed or canonicalized (typed JQL gains its site). Absent keeps the parsed one. */
  repository?: string;
  scopeKind?: ImportSource['scopeKind'];
  host?: string;
}

/**
 * The project a source belongs to, for a provider that runs in the project's
 * folder (a Script source) rather than reading a remote. The backlog handlers
 * pass it on every call; a provider with a remote of its own ignores it.
 */
export interface SourceProject {
  /** The project's folder here (a stand-in for a remote project, whose script runs on its host). */
  path: string;
}

/** Opaque per-adapter credential bag. Each adapter owns its shape. */
export type Credentials = Record<string, string>;

/** Adapter implementation maturity. Used by IPC handlers to short-circuit stub calls. */
export type AdapterStatus = 'stable' | 'stub';

/** Reuses existing ExternalIssue shape rather than defining a parallel type. */
export type RemoteIssue = ExternalIssue;

/** Minimal shape for a remote project/board the user can select from. */
export interface RemoteProject {
  id: string;
  name: string;
  url: string;
  description?: string;
}

/** Opaque per-adapter project reference (e.g. 'owner/repo' for GitHub, 'org/project' for ADO). */
export interface ProjectRef {
  id: string;
  namespace?: string;
}

/** Optional filter applied by listIssues. */
export interface IssueFilter {
  searchQuery?: string;
  state?: string;
  page?: number;
  perPage?: number;
}

/** Prerequisite check result: CLI availability and auth are separate concerns. */
export interface PrerequisiteResult {
  cliOk: boolean;
  authOk: boolean;
  message?: string;
}

export interface AuthInput {
  method: string;
  credentials?: Credentials;
}

export interface AuthResult {
  ok: boolean;
  credentials?: Credentials;
  message?: string;
}

/**
 * What `BoardAdapter.getIssue` found for one linked issue (#1317). `unavailable`
 * covers everything that is not an answer about the issue: no CLI, no sign-in
 * for that site, a provider that did not answer. The link is then kept without
 * a title, and a later pass fills it in.
 */
export type IssueLookupResult =
  | { status: 'found'; title: string }
  | { status: 'not-found' }
  | { status: 'unavailable' };

export interface SyncResult {
  updated: number;
  failed: number;
  message?: string;
}

/**
 * Interface that every board integration adapter must implement.
 *
 * The adapter is the single source of truth for how Kangentic talks to a
 * remote issue tracker or project management board. All auth, fetching,
 * mapping, and download logic lives behind this interface.
 *
 * Required methods form the current "import to backlog" surface that the
 * IPC handler at `src/main/ipc/handlers/backlog.ts` calls. Optional methods
 * are future expansion points (discovery, write-back) that no provider
 * implements yet.
 */
export interface BoardAdapter {
  /** Unique identifier for this provider. Matches the ExternalSource union. */
  readonly id: ExternalSource;

  /** Human-readable product name (e.g. 'GitHub Issues', 'Azure DevOps'). */
  readonly displayName: string;

  /** lucide-react icon name for the UI picker. */
  readonly icon: string;

  /**
   * Implementation maturity. IPC handlers short-circuit stub adapters with
   * a structured `not_implemented` response before calling their methods.
   */
  readonly status: AdapterStatus;

  /**
   * Structured check of CLI availability and authentication status. Used by
   * settings UI to show actionable messages ("install gh CLI" vs "run gh auth login").
   * `repository` is the saved source's repository, for a provider whose sign-ins
   * are per site (Jira); others ignore it.
   */
  checkPrerequisites(repository?: string): Promise<PrerequisiteResult>;

  /**
   * Legacy check used by the current import IPC flow. Wraps checkPrerequisites()
   * into the older `{available, authenticated, error}` shape. Kept for IPC
   * back-compat during the refactor.
   *
   * `repository` is passed when a saved source is opened, so a provider whose
   * source can disappear on its own (a vault folder that moved) can say so before
   * the list loads. Providers that check only a CLI or a sign-in ignore it.
   */
  checkCli(repository?: string, project?: SourceProject): Promise<ImportCheckCliResult>;

  /**
   * True when `ExternalIssue.workItemType` is the item's type (a Jira issue type,
   * an ADO work item type), so the import stores it as the backlog item's type.
   * Asana uses the field for its section, which is not a type, and leaves this off.
   */
  readonly workItemTypeIsItemType?: boolean;

  /**
   * Validate a parsed source before it is saved, and return its label. A refusal
   * thrown here is the line the Add Source popover shows ("No board 12 that this
   * account can open."), and nothing is saved. Providers without it keep the
   * best-effort `resolveLabel`. `scopeKind` and `host` describe the source for
   * its saved row's subtitle (a GitLab group on a self-managed server).
   */
  prepareSource?(repository: string, project?: SourceProject): Promise<PreparedSource>;

  /**
   * Fetch a page of issues from the remote source. Receives the original
   * IPC input and a callback to determine which external IDs are already
   * imported so the UI can mark duplicates.
   */
  fetch(
    input: ImportFetchInput,
    findAlreadyImported: (source: ExternalSource, externalIds: string[]) => Set<string>,
    project?: SourceProject,
  ): Promise<ImportFetchResult>;

  /**
   * Fetch per-item detail (e.g. Azure DevOps comments) for the SELECTED import
   * set and fold it into each item's body, returning the enriched issues. Called
   * only at import time, so expensive per-item work is deferred off the list
   * render. Providers whose list body is already complete (GitHub) omit this.
   */
  hydrateForImport?(
    repository: string,
    issues: ImportExecuteInput['issues'],
  ): Promise<ImportExecuteInput['issues']>;

  /**
   * List every current external id for a source, cheaply (ids only). The
   * reconcile uses it to prune cache rows the remote no longer has. Providers
   * with no cheap id listing omit this; their deletions clear on a full reconcile.
   */
  listExternalIds?(input: { source: ExternalSource; repository: string }, project?: SourceProject): Promise<string[]>;

  /** Download inline images referenced in a markdown body. */
  downloadImages(markdownBody: string): Promise<{
    attachments: DownloadedAttachment[];
    skippedCount: number;
  }>;

  /**
   * Download authenticated file attachments. Only implemented by providers
   * that expose explicit file attachments (e.g. Azure DevOps AttachedFile).
   */
  downloadFileAttachments?(
    attachments: Array<FileAttachmentRef>,
  ): Promise<{
    attachments: DownloadedAttachment[];
    skippedCount: number;
  }>;

  /**
   * Resolve a human-readable label from a repository identifier. Called by
   * the backlog handler after a source is added so providers that can fetch
   * a nicer display name (e.g. Asana: project GID -> project name) get one
   * persisted. Best-effort: returning null keeps the sync label built by
   * the URL parser.
   */
  resolveLabel?(repository: string): Promise<string | null>;

  /**
   * Renew every saved browser sign-in that is due (`isSignInRenewalDue`), so its
   * refresh token does not lapse while the user imports nothing. Called by the
   * keep-alive pass (`../sign-in-keep-alive.ts`) shortly after launch and once a
   * day. A pasted token or key, a recent sign-in and no sign-in are left alone. A
   * renewal the provider refuses or does not answer resolves like any other: the
   * next import shows it. Only a failure nobody expected rejects. A provider whose
   * sign-in never lapses (Trello), or that has no browser sign-in, omits this.
   */
  keepSignInAlive?(now?: number): Promise<void>;

  /**
   * Look up one issue a task is linked to, for its title (#1317). It reads with
   * the provider's own sign-in (a CLI's, or the site's saved one), so a link
   * needs no Backlog source. A provider with no single-issue read omits it, and
   * its links are kept without a title.
   */
  getIssue?(link: ParsedIssueLink): Promise<IssueLookupResult>;

  /** Future: initiate an auth flow (PAT, OAuth, CLI). Not wired up yet. */
  authenticate?(input: AuthInput): Promise<AuthResult>;

  /** Future: list projects/boards the user can pick from. Not wired up yet. */
  listProjects?(credentials: Credentials): Promise<RemoteProject[]>;

  /** Future: list issues for a specific project with filtering. Not wired up yet. */
  listIssues?(credentials: Credentials, projectRef: ProjectRef, filter?: IssueFilter): Promise<RemoteIssue[]>;

  /** Future: push local task updates back to the remote. Not wired up yet. */
  pushUpdates?(tasks: Task[], credentials: Credentials): Promise<SyncResult>;
}

/**
 * Convert a PrerequisiteResult to the legacy ImportCheckCliResult shape.
 * Shared so adapters don't duplicate the conversion in their checkCli() shim.
 */
export function prerequisiteToCheckCli(result: PrerequisiteResult): ImportCheckCliResult {
  return {
    available: result.cliOk,
    authenticated: result.authOk,
    error: result.message,
  };
}
