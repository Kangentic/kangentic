import path from 'node:path';
import which from 'which';
import { msg } from '@lingui/core/runtime-macro';
import { translateText } from '../../../i18n/main-i18n';
import { execFileAsync } from '../../../utility-process/off-main-exec';
import type { ExternalIssue } from '../../../../shared/types';
import { convertHtmlToMarkdown, extractInlineImageUrls, formatCommentsSection } from '../../shared';
import { AZURE_CLOSED_STATES, buildWiqlQuery, buildWorkItemIdsWiql } from './wiql';
import { RefusalError } from '../../../../shared/error-reporting/refusal';
import { UserConfigurationError } from '../../../../shared/error-reporting/user-configuration-error';
import { execFailureWithoutCommandLine, isEmptyCliAnswer, reportUnclassifiedDefect, startPrReadRun, type PrReadRun } from '../../shared/unclassified-defect';
import type { PRLookupCaller } from '../../../pr/shared/pr-connector';


/** Raw work item shape from az boards query. */
interface AzureDevOpsWorkItemRaw {
  id: number;
  fields?: {
    'System.Title'?: string;
    'System.Description'?: string;
    'System.State'?: string;
    'System.Tags'?: string;
    'System.AssignedTo'?: string | { displayName: string; uniqueName: string };
    'System.CreatedDate'?: string;
    'System.ChangedDate'?: string;
    'System.WorkItemType'?: string;
    'Microsoft.VSTS.Common.Priority'?: number;
    'Microsoft.VSTS.TCM.ReproSteps'?: string;
    'Microsoft.VSTS.TCM.SystemInfo'?: string;
    'Microsoft.VSTS.Common.AcceptanceCriteria'?: string;
  };
  relations?: Array<{
    rel: string;
    url: string;
    attributes: { name?: string; resourceSize?: number; comment?: string };
  }>;
  url: string;
}

/** Comment shape from the Azure DevOps work item comments API. */
export interface AzureDevOpsComment {
  id: number;
  text: string;
  createdBy: { displayName: string };
  createdDate: string;
}

/** File attachment extracted from a work item relation. */
export interface AzureDevOpsFileAttachment {
  url: string;
  filename: string;
  sizeBytes: number;
}

/** Cache key for paginated results. */
interface QueryCacheEntry {
  items: AzureDevOpsWorkItemRaw[];
  timestamp: number;
}

const COMMAND_TIMEOUT = 30_000;
const QUERY_CACHE_TTL = 60_000; // 1 minute
const COMMENT_FETCH_CONCURRENCY = 5;
const AZURE_DEVOPS_RESOURCE_ID = '499b84ac-1321-427f-aa17-267ca6975798';
const TOKEN_REFRESH_BUFFER = 5 * 60_000; // Refresh token 5 minutes before expiry

// On Windows, `az` is a .cmd batch script. execFile cannot spawn .cmd files
// directly (EINVAL). We spawn `cmd.exe /c az ...` instead, which properly
// handles .cmd scripts and double-quotes arguments to protect special chars
// (parentheses, pipes) from cmd.exe interpretation.
const IS_WINDOWS = process.platform === 'win32';

/** Run an az CLI command, handling Windows .cmd wrapper transparently. */
function execAz(
  args: string[],
  options: { timeout?: number; maxBuffer?: number; cwd?: string },
): Promise<{ stdout: string; stderr: string }> {
  const fullOptions = { ...options, encoding: 'utf-8' as const };
  if (IS_WINDOWS) {
    return execFileAsync('cmd.exe', ['/c', 'az', ...args], fullOptions);
  }
  return execFileAsync('az', args, fullOptions);
}

// --- Pull requests ---------------------------------------------------------
// The PR resolvers live here, in the board importer, for the same reason the
// GitHub ones live in `github-common/gh-client.ts`: `az` detection and error
// classification are shared with the import path rather than duplicated, and
// `src/main/pr/adapters/azure-devops/` deep-imports them.

/** Azure DevOps answered and refused to create a pull request. `output` is what az printed. */
export class AzPrCreateError extends Error {
  constructor(readonly output: string) {
    super('Azure DevOps refused to create the pull request');
    this.name = 'AzPrCreateError';
  }
}

/** A create waits on the server's merge preview being queued, so it gets longer than a read. */
const CREATE_PR_TIMEOUT = 60_000;
const CREATE_PR_API_VERSION = '7.1';

/** Azure's own PR states, before normalization to the app-wide `PRState`. */
export type AzurePrStatus = 'active' | 'completed' | 'abandoned';

/**
 * Azure's `mergeStatus` (its `PullRequestAsyncStatus`), the server-side merge
 * preview. Cast at the parse boundary like `AzurePrStatus`; the connector's
 * fold keeps a default branch because the wire can carry a value newer than
 * this list.
 */
export type AzurePrMergeStatus = 'succeeded' | 'conflicts' | 'rejectedByPolicy' | 'failure' | 'queued' | 'notSet';

/**
 * Azure's `PolicyEvaluationStatus`, one per branch policy per PR, as the
 * policy evaluations API reports it. `queued` also covers "waiting for some
 * event", which is how a reviewer policy waits for approvals.
 */
export type AzurePolicyEvaluationStatus = 'queued' | 'running' | 'approved' | 'rejected' | 'notApplicable' | 'broken';

/**
 * One branch-policy evaluation for a PR, projected raw from
 * `_apis/policy/evaluations` and deliberately NOT folded here: this client is
 * shared with the board importer, so the PR connector decides what a queued
 * reviewer policy or a broken build means for merge readiness. `typeId` is the
 * policy type GUID (`configuration.type.id`), which is how the connector tells
 * a reviewer policy from a build.
 */
export interface AzurePolicyEvaluation {
  status: AzurePolicyEvaluationStatus;
  typeId: string;
  isBlocking: boolean;
  isEnabled: boolean;
  isDeleted: boolean;
  /** `evaluationId`, stable for one policy on one PR. */
  evaluationId?: string | null;
  /** The policy type's own name ("Build", "Status", "Minimum number of reviewers"). */
  typeName?: string | null;
  /** A build or status policy's display name, when its author gave one (`settings.displayName`). */
  displayName?: string | null;
  /** A status policy's genre and name (`settings.statusGenre` / `settings.statusName`). */
  statusGenre?: string | null;
  statusName?: string | null;
  /** The build a build policy ran (`context.buildId`); null before it queues one. */
  buildId?: number | null;
  /** The pipeline a build policy runs (`context.buildDefinitionName`). */
  buildDefinitionName?: string | null;
}

/**
 * A normalized Azure DevOps pull request, shaped to mirror `GhPrListItem` so
 * the connector's disambiguation logic reads identically for both providers.
 */
export interface AzurePrItem {
  number: number;
  state: AzurePrStatus;
  isDraft: boolean;
  /** BARE branch name: Azure returns `refs/heads/x`, and the prefix is stripped here, once. */
  headRefName: string;
  baseRefName: string;
  /**
   * `closedDate ?? creationDate`, because Azure exposes no `updatedAt` on ANY
   * tier. This is not a bug to "fix" back to `creationDate`: disambiguation
   * scores state first, so the timestamp only breaks ties WITHIN a state
   * bucket - where `closedDate` is the right recency key for completed and
   * abandoned PRs, and is null (so `creationDate` applies) for active ones.
   */
  updatedAt: string;
  /**
   * `forkSource != null`. Present on the branch and number tiers only: the
   * `pullrequestquery` payload carries no `forkSource` field at all, so this
   * stays undefined there and those candidates pass the falsy fork filter
   * exactly as GitHub's own optional `isCrossRepository` does.
   */
  isCrossRepository?: boolean;
  /**
   * Azure's `mergeStatus`, the server-side merge preview. Present on the branch
   * and number tiers, null when Azure returned none, and ABSENT on the commit
   * tier, whose `pullrequestquery` projection omits it (that tier only matches
   * completed PRs anyway). Raw vocabulary, deliberately NOT normalized here:
   * this client is shared with the board importer, so the PR connector maps it.
   */
  mergeStatus?: AzurePrMergeStatus | null;
  /**
   * The project GUID (`repository.project.id`), which the policy evaluations
   * artifact id needs and the git remote cannot supply (it carries the project
   * NAME). Present on the branch and number tiers, null when Azure returned
   * none, absent on the commit tier for the same reason as `mergeStatus`.
   */
  projectId?: string | null;
  /**
   * `lastMergeSourceCommit.commitId`, the source branch's tip as of Azure's last
   * merge preview, which runs on every push to it. Branch and number tiers only.
   */
  headSha?: string | null;
  /** A fork's repository and project names (`forkSource.repository`), when the PR is from one. */
  forkRepository?: { project: string; name: string } | null;
}

/** The raw projection each resolver's `--query` produces. */
interface AzurePrRaw {
  id?: number;
  status?: string;
  draft?: boolean;
  src?: string;
  tgt?: string;
  created?: string;
  closed?: string | null;
  fork?: unknown;
  merge?: string | null;
  projectId?: string | null;
  head?: string | null;
  forkName?: string | null;
  forkProject?: string | null;
}

/** The raw projection `resolvePolicyEvaluations`'s `--query` produces, one per evaluation record. */
interface AzurePolicyEvaluationRaw {
  status?: unknown;
  typeId?: unknown;
  isBlocking?: unknown;
  isEnabled?: unknown;
  isDeleted?: unknown;
  evaluationId?: unknown;
  typeName?: unknown;
  displayName?: unknown;
  statusGenre?: unknown;
  statusName?: unknown;
  buildId?: unknown;
  buildDefinitionName?: unknown;
}

/** A failed step of a build: its name and the id of its log (`log.id`). */
export interface AzureFailedBuildStep {
  name: string;
  logId: number;
}

/** `az` is missing, unauthenticated, or lacks the azure-devops extension. */
export class AzUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AzUnavailableError';
  }
}

/** Network / Azure 5xx / rate-limit / timeout - preserve the link, do not report not-found. */
export class AzTransientError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AzTransientError';
  }
}

/**
 * Azure DevOps answered that the source's project does not exist or cannot be
 * read: the user's configuration, not a defect, so it does not report. The
 * message carries az's own line for the Import dialog.
 */
export class AzProjectNotFoundError extends UserConfigurationError {
  constructor(message: string) {
    super(message);
    this.name = 'AzProjectNotFoundError';
  }
}

/**
 * Classify a failed `az` invocation, mirroring `classifyGhError`:
 *   - 'unavailable': az missing / unauthenticated / extension absent -> degrade.
 *   - 'transient':   network / 5xx / rate-limit / timeout -> preserve, retry later.
 *   - 'not-found':   az ran and the thing simply is not there.
 *
 * TF401180 (no such PR) and TF401019 (no such repo, or no permission on it)
 * both fall through to 'not-found' deliberately. A repo the org does not have
 * is indistinguishable from "not our repo", and classifying it 'unavailable'
 * would permanently suppress the confident-not-found clear for that project.
 *
 * ORDERING HAZARD: TF401019's text embeds "you do not have permissions", so the
 * auth patterns below must stay specific and must never gain a bare
 * `permission` alternative, or a missing repo reads as an auth failure.
 */
function classifyAzError(error: unknown): 'unavailable' | 'transient' | 'not-found' {
  // This classifies az's own answer. An answer this module could not read (a
  // SyntaxError from `JSON.parse`, a TypeError from `stripRefsHeads`) never
  // reaches it on a PR read: `azReadFailureToThrow` takes those first.
  const failure = error as { message?: string; stderr?: string; code?: string; killed?: boolean };
  const text = `${failure.message ?? ''}\n${failure.stderr ?? ''}`;
  // execFile kills on timeout (killed=true / ETIMEDOUT) -> transient.
  if (failure.killed || failure.code === 'ETIMEDOUT') return 'transient';
  if (failure.code === 'ENOENT' || /is not recognized as an internal or external command|command not found/i.test(text)) {
    return 'unavailable';
  }
  if (/az extension add|azure-devops.*extension|extension.*azure-devops|is misspelled or not recognized/i.test(text)) {
    return 'unavailable';
  }
  if (/az login|AADSTS\d+|refresh token|HTTP 401|Unauthorized|TF400813|VS30063|no subscription/i.test(text)) {
    return 'unavailable';
  }
  // The last four are Python's: az offline on Windows prints requests' own error, which names no network.
  if (/HTTP 4(03|29)|HTTP 5\d\d|ECONNRESET|ENOTFOUND|EAI_AGAIN|timed? ?out|network|temporar|ServiceUnavailable|Max retries exceeded|getaddrinfo failed|NameResolutionError|requests\.exceptions\.ConnectionError/i.test(text)) {
    return 'transient';
  }
  return 'not-found';
}

/**
 * The throw for a failed pull request create. Classified on az's own answer and
 * never on `message`, which opens with the command line: an organization, project
 * or repository named "network" must not read as a connection failure. A server
 * code means Azure DevOps answered, and its text echoes the user's names too.
 */
function createPrAzErrorToThrow(error: unknown): Error {
  const failure = readExecFailure(error);
  const stderrWithoutUrls = failure.stderr.replace(/https?:\/\/\S+/g, '');
  const serverCodes: string[] = stderrWithoutUrls.match(AZ_SERVER_CODE_PATTERN) ?? [];
  const refused = serverCodes.some((code) => !AZ_SIGN_IN_SERVER_CODES.has(code));
  if (!refused) {
    const judged = azErrorToThrow({ message: '', stderr: stderrWithoutUrls, code: failure.code, killed: failure.killed });
    const reason = describeAzFailure({ message: 'Azure DevOps did not answer.', stderr: failure.stderr });
    if (judged instanceof AzTransientError) return new AzTransientError(reason);
    if (judged) return new AzUnavailableError('Azure CLI is not ready. Check: az login, az extension add --name azure-devops');
  }
  return new AzPrCreateError(failure.stderr.trim() || 'az exited with no message');
}

/** Map a classified az failure to the throw the resolvers use (null = swallow as not-found). */
function azErrorToThrow(error: unknown): AzUnavailableError | AzTransientError | null {
  const message = error instanceof Error ? error.message : String(error);
  switch (classifyAzError(error)) {
    case 'unavailable':
      return new AzUnavailableError(`Azure CLI unavailable for PR lookup. Check: az login, az extension add --name azure-devops\n${message}`);
    case 'transient':
      return new AzTransientError(`Temporary Azure DevOps error - try again.\n${message}`);
    default:
      return null;
  }
}

/**
 * What a PR read throws when az's answer was unreadable. Fixed: the `SyntaxError` behind it
 * quotes az's output, and this message reaches the Refresh PR toast and an agent's paste.
 */
const AZ_OUTPUT_UNREADABLE = 'The Azure DevOps CLI answered with output Kangentic could not read. Try again.';

/** What a PR read throws when az exited cleanly and printed nothing. */
const AZ_OUTPUT_EMPTY = 'The Azure DevOps CLI answered with nothing. Try again.';

/**
 * The throw for a failed PR read (null = az ran cleanly and found nothing).
 *
 * An az that printed nothing at all is transient and not reported (`isEmptyCliAnswer`). The
 * reads where nothing means something (`parseAzWorkItemArray`, `resolvePolicyEvaluations`,
 * `resolveFailedBuildSteps`) never come here.
 *
 * What az never said comes next: non-JSON stdout throws SyntaxError out of
 * `JSON.parse`, and a projected field that is not the string this code assumes throws
 * TypeError out of `stripRefsHeads`. Such an error carries neither `stderr` nor `code`, so
 * `classifyAzError`'s not-found default would call it a CLEAN MISS from an owning, capable
 * connector, which is exactly what makes `pr-linking.ts` CLEAR the task's PR link. It is
 * reported (`unclassified-defect.ts`) and thrown as transient, the "could not check" the
 * GitHub client gives the same failure, so the link stays. Then az's own failure classifies
 * as before. `output` is the stdout the read tried to parse, when it got that far, and `run`
 * who asked and how long az ran.
 */
function azReadFailureToThrow(
  error: unknown,
  stage: string,
  output?: string,
  run?: PrReadRun,
): AzUnavailableError | AzTransientError | null {
  if (isEmptyCliAnswer(error, output)) return new AzTransientError(AZ_OUTPUT_EMPTY);
  if (reportUnclassifiedDefect(error, 'azure_devops', stage, output, run)) return new AzTransientError(AZ_OUTPUT_UNREADABLE);
  return azErrorToThrow(error);
}

/** The fields of a failed exec that the import classifier reads, checked rather than cast. */
interface ExecFailureFields {
  stderr: string;
  /** An errno string (`ENOENT`), the exit code as a number, or null after a kill. */
  code: string | number | null | undefined;
  killed: boolean;
}

function readExecFailure(error: unknown): ExecFailureFields {
  if (typeof error !== 'object' || error === null) return { stderr: '', code: undefined, killed: false };
  const { stderr, code, killed } = error as { stderr?: unknown; code?: unknown; killed?: unknown };
  return {
    stderr: typeof stderr === 'string' ? stderr : '',
    code: typeof code === 'string' || typeof code === 'number' || code === null ? code : undefined,
    killed: killed === true,
  };
}

/**
 * An Azure DevOps server code (`TF200016`, `VS402337`) in az's answer means the
 * server answered, so the failure is neither a sign-in nor the network. These
 * messages echo the user's own names ("The following project does not exist:
 * Network Ops"), which `classifyAzError`'s patterns would otherwise read. The
 * two sign-in codes stay with the classifier.
 */
const AZ_SERVER_CODE_PATTERN = /\b(?:TF|VS)\d{5,6}\b/g;
const AZ_SIGN_IN_SERVER_CODES = new Set(['TF400813', 'VS30063']);

/**
 * The answers that mean the source's project is gone or cannot be read. A WIQL
 * naming a project the organization does not have gets az's line "The project
 * specified is not found in hierarchy.", with no server code (measured on
 * extension 1.0.2, `docs/integrations/boards.md`). TF200016 is the coded form
 * other Azure DevOps calls give.
 */
const AZ_PROJECT_NOT_FOUND_SERVER_CODES = new Set(['TF200016']);
const AZ_PROJECT_NOT_FOUND_PATTERN = /The project specified is not found in hierarchy/i;

/** "Work item <id> does not exist, or you do not have permissions to read it." */
const AZ_WORK_ITEM_NOT_FOUND_SERVER_CODE = 'TF401232';

/**
 * The tail az adds to a refused WIQL: "The error is caused by «<the clause>»".
 * It quotes the user's own query (a search, a project name), so it is dropped
 * before any pattern reads the answer.
 */
const AZ_QUERY_ECHO_PATTERN = /The error is caused by.*$/gim;

/**
 * Put the server code that refused an import call or a work item title read on
 * the error it rethrows, or `none` when az's answer carried no code, so the
 * handled report can send it as the `az_server_code` tag (`azServerCodeOf` in
 * `analytics/handled-report.ts`).
 * The original error is marked rather than wrapped: a wrapper would change the
 * frames Sentry groups on.
 */
function withAzServerCode(error: unknown, serverCode: string): unknown {
  if (typeof error === 'object' && error !== null) {
    (error as { azServerCode?: string }).azServerCode = serverCode;
  }
  return error;
}

/**
 * The throw for a failed `az` call on the import path: the Import dialog's
 * sync, and the token its downloads use. Sentry DESKTOP-47: a signed-out az
 * escaped this path as a plain Error and reported as a code defect.
 *
 * Unlike `azErrorToThrow`, the default is the ORIGINAL error, not null. On
 * import a swallowed failure would read as an empty remote with no error
 * shown, and an unrecognized az failure (a WIQL field az refused) is a defect
 * that should still report.
 *
 * Classifies on az's own answer (stderr, errno, the timeout kill) and never on
 * `message`. execFile's message opens with the whole command line, which
 * carries the WIQL and the user's search text, so a search for "network" would
 * otherwise hide any failure. The reason shown is az's stderr line for the
 * same reason. URLs az echoes on stderr carry the organization and project
 * names, so they are dropped before it is classified. A server code returns
 * the original error before any pattern runs. The "caused by" tail a refused
 * WIQL adds quotes the query, so it is dropped as the URLs are. All of these
 * gates live here and not in `classifyAzError`, which the PR resolvers share.
 *
 * A project that is gone or cannot be read is the user's configuration and
 * throws `AzProjectNotFoundError`, which does not report. Every other refusal
 * reports, carrying its server code (or `none`) for the `az_server_code` tag.
 * Most WIQL refusals carry no code: the day-precision refusal behind Sentry
 * DESKTOP-47's recurrence read "You cannot supply a time with the date when
 * running a query using date precision." with none.
 */
function importAzErrorToThrow(error: unknown): unknown {
  const failure = readExecFailure(error);
  const reason = stderrReasonLine(failure.stderr);
  const detail = reason ? `\n${reason}` : '';
  const answer = failure.stderr.replace(/https?:\/\/\S+/g, '').replace(AZ_QUERY_ECHO_PATTERN, '');
  const serverCodes = answer.match(AZ_SERVER_CODE_PATTERN) ?? [];
  const projectIsGone = AZ_PROJECT_NOT_FOUND_PATTERN.test(answer)
    || serverCodes.some((serverCode) => AZ_PROJECT_NOT_FOUND_SERVER_CODES.has(serverCode));
  if (projectIsGone) {
    return new AzProjectNotFoundError(`Azure DevOps cannot find this project. Check the source's organization and project.${detail}`);
  }
  const refusingCode = serverCodes.find((serverCode) => !AZ_SIGN_IN_SERVER_CODES.has(serverCode));
  if (refusingCode) return withAzServerCode(error, refusingCode);
  const classification = classifyAzError({ stderr: answer, code: failure.code, killed: failure.killed });
  // Not `describeAzFailure`: with no stderr (a timeout, a missing binary) it
  // falls back to the message's first line, which is the command line.
  switch (classification) {
    case 'unavailable':
      return new AzUnavailableError(
        `Azure CLI is not signed in or lacks the azure-devops extension. Run: az login, or az extension add --name azure-devops${detail}`,
      );
    case 'transient':
      return new AzTransientError(`Azure DevOps did not answer. Try again.${detail}`);
    default:
      return withAzServerCode(error, 'none');
  }
}

/** az's `ERROR:` line, or its first line when there is none. az prints `WARNING:` lines ahead of the error. */
function stderrReasonLine(stderr: string): string | undefined {
  const lines = stderr.split('\n').map((line) => line.trim()).filter((line) => line.length > 0);
  return lines.find((line) => /^error\b/i.test(line)) ?? lines[0];
}

/**
 * `execAz` for the import fetch: an az failure leaves as the classified throw.
 * Wraps the exec only, so a `JSON.parse` failure on az's output (this module's
 * own read failing) still reaches the reporter.
 */
async function execAzForImport(
  args: string[],
  options: { timeout?: number; maxBuffer?: number },
): Promise<{ stdout: string; stderr: string }> {
  try {
    return await execAz(args, options);
  } catch (error: unknown) {
    throw importAzErrorToThrow(error);
  }
}

/** `refs/heads/feature/x` -> `feature/x`. Any other ref namespace is left intact so an oddity stays visible. */
function stripRefsHeads(ref: string): string {
  return ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
}

function normalizeAzurePr(raw: AzurePrRaw): AzurePrItem | null {
  if (typeof raw.id !== 'number' || !raw.status) return null;
  return {
    number: raw.id,
    state: raw.status as AzurePrStatus,
    isDraft: raw.draft === true,
    headRefName: stripRefsHeads(raw.src ?? ''),
    baseRefName: stripRefsHeads(raw.tgt ?? ''),
    updatedAt: raw.closed ?? raw.created ?? '',
    ...(raw.fork === undefined ? {} : { isCrossRepository: raw.fork != null }),
    // `--query` projects a null source as null, not absent, so the key is
    // present (string or null) wherever the projection asks for it and absent
    // only on the commit tier, whose projection does not.
    ...(raw.merge === undefined ? {} : { mergeStatus: raw.merge as AzurePrMergeStatus | null }),
    ...(raw.projectId === undefined ? {} : { projectId: raw.projectId }),
    ...(raw.head === undefined ? {} : { headSha: raw.head }),
    ...(raw.fork === undefined ? {} : {
      forkRepository: raw.forkName && raw.forkProject ? { project: raw.forkProject, name: raw.forkName } : null,
    }),
  };
}

/** Shared field projection; `az` applies --query in-process, so stdout stays small. */
const AZ_PR_FIELDS =
  '{id:pullRequestId,status:status,draft:isDraft,src:sourceRefName,tgt:targetRefName,created:creationDate,closed:closedDate,fork:forkSource,merge:mergeStatus,projectId:repository.project.id,'
  + 'head:lastMergeSourceCommit.commitId,forkName:forkSource.repository.name,forkProject:forkSource.repository.project.name}';
/**
 * The commit tier's payload has no forkSource, so its projection omits it. It
 * omits mergeStatus and projectId too: `pullrequestquery` matches completed
 * PRs only, so a verdict there is moot, and leaving the key absent is what
 * tells the PR connector "this tier cannot judge readiness" rather than "no
 * verdict yet".
 */
const AZ_PR_FIELDS_NO_FORK =
  '{id:pullRequestId,status:status,draft:isDraft,src:sourceRefName,tgt:targetRefName,created:creationDate,closed:closedDate}';

/**
 * The policy evaluations projection. Keys match `AzurePolicyEvaluation` so the
 * normalizer only has to type-check them.
 */
const AZ_POLICY_EVALUATION_FIELDS =
  '{status:status,typeId:configuration.type.id,isBlocking:configuration.isBlocking,isEnabled:configuration.isEnabled,isDeleted:configuration.isDeleted,'
  + 'evaluationId:evaluationId,typeName:configuration.type.displayName,displayName:configuration.settings.displayName,'
  + 'statusGenre:configuration.settings.statusGenre,statusName:configuration.settings.statusName,'
  + 'buildId:context.buildId,buildDefinitionName:context.buildDefinitionName}';

/** The build timeline and log calls: stable 7.1 (Microsoft Learn, Build Timeline Get / Get Build Log). */
const BUILD_API_VERSION = '7.1';

/** A failed step's log runs to a few hundred KB; 64 MB bounds an unusual one. */
const BUILD_LOG_MAX_BUFFER = 64 * 1024 * 1024;

const optionalString = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);

/**
 * Pinned separately from the `7.0` the other calls use: the evaluations API
 * rejects `api-version=7.0` with `VssInvalidPreviewVersionException`, and
 * `7.0-preview.1` is the version that works.
 */
const POLICY_EVALUATIONS_API_VERSION = '7.0-preview.1';

/** A project GUID as Azure returns it; the artifact id and URL path both embed it verbatim. */
const AZURE_GUID_PATTERN = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Azure PR payloads embed full descriptions; the projection shrinks stdout, this is the backstop. */
const PR_MAX_BUFFER = 10 * 1024 * 1024;

function normalizeAzurePolicyEvaluation(raw: AzurePolicyEvaluationRaw): AzurePolicyEvaluation | null {
  if (typeof raw.status !== 'string') return null;
  return {
    status: raw.status as AzurePolicyEvaluationStatus,
    typeId: typeof raw.typeId === 'string' ? raw.typeId : '',
    isBlocking: raw.isBlocking === true,
    isEnabled: raw.isEnabled === true,
    isDeleted: raw.isDeleted === true,
    evaluationId: optionalString(raw.evaluationId),
    typeName: optionalString(raw.typeName),
    displayName: optionalString(raw.displayName),
    statusGenre: optionalString(raw.statusGenre),
    statusName: optionalString(raw.statusName),
    buildId: typeof raw.buildId === 'number' && Number.isInteger(raw.buildId) ? raw.buildId : null,
    buildDefinitionName: optionalString(raw.buildDefinitionName),
  };
}

/**
 * Policy-evaluation failures are logged once per distinct message, not once per
 * PR per sweep: a permission failure on the policy API would otherwise print
 * twenty lines every five minutes. Bounded like `resolverUnavailableHintsShown`
 * in pr-linking.ts: insertion-ordered, evicting the oldest when full.
 */
const policyWarningsShown = new Set<string>();
const MAX_POLICY_WARNINGS = 32;

/**
 * The one line that names WHY an `az` call failed. An execFile rejection's
 * `message` opens with the whole command line, which embeds the PR id and so
 * would defeat the once-per-cause dedupe below; Azure's reason (`ERROR: Not
 * Found(...)`, `ERROR: Please run az login`) is the first non-empty line of
 * stderr. Falls back to the message's first line for errors this module
 * raised itself (a `JSON.parse` failure has no stderr).
 */
function describeAzFailure(error: unknown): string {
  const failure = error as { message?: string; stderr?: string };
  const stderrLine = failure.stderr?.split('\n').map((line) => line.trim()).find((line) => line.length > 0);
  if (stderrLine) return stderrLine;
  const message = error instanceof Error ? error.message : String(error);
  return message.split('\n')[0];
}

function warnPolicyEvaluationOnce(prNumber: number, message: string): void {
  // Keyed on the failure text alone, so one repo-wide cause (a revoked scope,
  // a rejected API version) prints once however many PRs it touches.
  if (policyWarningsShown.has(message)) return;
  if (policyWarningsShown.size >= MAX_POLICY_WARNINGS) {
    const oldest = policyWarningsShown.values().next().value;
    if (oldest !== undefined) policyWarningsShown.delete(oldest);
  }
  policyWarningsShown.add(message);
  console.warn(`[azure-devops] policy evaluations unavailable for PR #${prNumber}, merge readiness stays unknown: ${message}`);
}

function azureOrgUrl(organization: string): string {
  return `https://dev.azure.com/${encodeURIComponent(organization)}`;
}

/**
 * The most work items one `az boards query` returns: the extension fetches the
 * first 1000 of the query's ids and drops the rest ("Only retrieving the first
 * 1000 work items", `work_item.py` in azure-devops 1.0.2).
 */
const AZ_BOARDS_QUERY_MAX_ITEMS = 1000;

/**
 * A bound on the pages one paged query reads. Azure DevOps refuses a WIQL whose
 * result passes 20,000 ids (VS402337), so a real query never needs more than 20
 * pages of 1000; a pager past this bound is a defect, and it throws.
 */
const AZ_BOARDS_QUERY_MAX_PAGES = 25;

/**
 * Parse `az boards query` output. A query that matches nothing prints nothing at
 * all (exit 0), which `JSON.parse` would throw on, and an incremental reconcile
 * that finds no changes is the common case. Output that is not JSON still throws.
 */
function parseAzWorkItemArray(stdout: string): AzureDevOpsWorkItemRaw[] {
  if (stdout.trim() === '') return [];
  const parsed = JSON.parse(stdout) as AzureDevOpsWorkItemRaw[] | null;
  return parsed ?? [];
}

/** The argv of one `az boards query` page, shared by the fetch and the ids-only listing. */
function azBoardsQueryArgs(wiql: string, organizationUrl: string, project: string): string[] {
  return ['boards', 'query', '--wiql', wiql, '--organization', organizationUrl, '--project', project, '--output', 'json'];
}

const AZ_BOARDS_QUERY_EXEC_OPTIONS = { timeout: COMMAND_TIMEOUT, maxBuffer: 50 * 1024 * 1024 };

/**
 * Every work item a WIQL matches, read past az's 1000-item cap. Each query is
 * ordered by id (`buildWiqlQuery`), and a full page is followed by the query for
 * ids past its highest, until a page comes back short. Before this a project with
 * more than 1000 work items listed only its first 1000, and the prune listing,
 * cut the same way, deleted cached rows that were still live.
 */
async function queryAllWorkItemPages(
  runQuery: (wiql: string) => Promise<{ stdout: string }>,
  buildPage: (afterId: number | undefined) => string,
): Promise<AzureDevOpsWorkItemRaw[]> {
  const allItems: AzureDevOpsWorkItemRaw[] = [];
  let afterId: number | undefined;
  for (let pageNumber = 1; pageNumber <= AZ_BOARDS_QUERY_MAX_PAGES; pageNumber += 1) {
    const page = parseAzWorkItemArray((await runQuery(buildPage(afterId))).stdout);
    allItems.push(...page);
    if (page.length < AZ_BOARDS_QUERY_MAX_ITEMS) return allItems;
    const pageIds = page.map((item) => item?.id).filter((id): id is number => typeof id === 'number' && Number.isSafeInteger(id));
    const highestId = pageIds.length > 0 ? Math.max(...pageIds) : undefined;
    if (highestId === undefined || (afterId !== undefined && highestId <= afterId)) {
      throw new Error('az boards query paging did not advance past the last page');
    }
    afterId = highestId;
  }
  throw new Error(`az boards query paging passed ${AZ_BOARDS_QUERY_MAX_PAGES} pages`);
}

/** Parse a projected PR array, tolerating the `null` / non-array shapes a --query can yield. */
function parseAzurePrList(stdout: string): AzurePrItem[] {
  const parsed = JSON.parse(stdout) as AzurePrRaw[] | null;
  if (!Array.isArray(parsed)) return [];
  return parsed.map(normalizeAzurePr).filter((item): item is AzurePrItem => item !== null);
}

export class AzureDevOpsImporter {
  private azDetected = false;
  private detectPromise: Promise<boolean> | null = null;
  private queryCache = new Map<string, QueryCacheEntry>();
  private tokenCache: { token: string; expiresAt: number } | null = null;

  /** Check if the az CLI binary is available. */
  async detect(): Promise<boolean> {
    if (this.azDetected) return true;
    if (this.detectPromise) return this.detectPromise;

    this.detectPromise = this.performDetection();
    try {
      return await this.detectPromise;
    } finally {
      this.detectPromise = null;
    }
  }

  private async performDetection(): Promise<boolean> {
    try {
      await which('az');
      this.azDetected = true;
      return true;
    } catch {
      return false;
    }
  }

  /** Check if az CLI is authenticated. */
  async checkAuth(): Promise<{ authenticated: boolean; error?: string }> {
    const available = await this.detect();
    if (!available) {
      return { authenticated: false, error: translateText(msg`Azure CLI not found. Install it from https://aka.ms/azure-cli`) };
    }
    try {
      await execAz(['account', 'show'], { timeout: COMMAND_TIMEOUT });
      return { authenticated: true };
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      return { authenticated: false, error: `${translateText(msg`Azure CLI not authenticated. Run: az login`)}\n${message}` };
    }
  }

  /** Check if the azure-devops CLI extension is installed. */
  async checkDevOpsExtension(): Promise<{ installed: boolean; error?: string }> {
    const available = await this.detect();
    if (!available) return { installed: false, error: translateText(msg`Azure CLI not found`) };
    try {
      await execAz(['extension', 'show', '--name', 'azure-devops'], { timeout: COMMAND_TIMEOUT });
      return { installed: true };
    } catch {
      return {
        installed: false,
        error: translateText(msg`Azure DevOps CLI extension required. Run: az extension add --name azure-devops`),
      };
    }
  }

  /** Fetch all work items from an Azure DevOps project using WIQL. */
  async fetchWorkItems(
    organization: string,
    project: string,
    searchQuery?: string,
    state?: string,
    iterationPath?: string,
    changedSince?: string,
  ): Promise<{ items: AzureDevOpsWorkItemRaw[]; hasNextPage: boolean; totalCount: number }> {
    const available = await this.detect();
    if (!available) throw new RefusalError('Azure CLI not found');

    // Check cache to avoid re-fetching the full dataset on every page. changedSince
    // is part of the key so a full reconcile is never served a stale incremental
    // result cached under the same org/project/state.
    const cacheKey = `${organization}/${project}:${state ?? ''}:${searchQuery ?? ''}:${iterationPath ?? ''}:${changedSince ?? ''}`;
    const cached = this.queryCache.get(cacheKey);
    const now = Date.now();

    let allItems: AzureDevOpsWorkItemRaw[];

    if (cached && (now - cached.timestamp) < QUERY_CACHE_TTL) {
      allItems = cached.items;
    } else {
      const organizationUrl = `https://dev.azure.com/${organization}`;
      allItems = await queryAllWorkItemPages(
        (wiql) => execAzForImport(azBoardsQueryArgs(wiql, organizationUrl, project), AZ_BOARDS_QUERY_EXEC_OPTIONS),
        (afterId) => buildWiqlQuery(project, state, searchQuery, iterationPath, changedSince, afterId),
      );

      // az answers with every queried field. Ids alone would cache blank rows over good ones.
      if (allItems.length > 0 && !allItems[0].fields) {
        throw new Error('az boards query returned work items with no fields');
      }

      // Evict stale entries and cap cache size
      for (const [key, entry] of this.queryCache) {
        if (now - entry.timestamp >= QUERY_CACHE_TTL) {
          this.queryCache.delete(key);
        }
      }
      if (this.queryCache.size >= 10) {
        const oldestKey = this.queryCache.keys().next().value;
        if (oldestKey) this.queryCache.delete(oldestKey);
      }
      this.queryCache.set(cacheKey, { items: allItems, timestamp: now });
    }

    // All items at once: the az paging happened above, so the caller sees one page.
    return { items: allItems, hasNextPage: false, totalCount: allItems.length };
  }

  /**
   * List every current work item id in a project (all states) via an ids-only
   * WIQL. Cheap (one query, no fields, comments, or relations) and used by the
   * reconcile's auto-prune sweep to drop cache rows the remote no longer has.
   * Paged past az's 1000-item cap (`queryAllWorkItemPages`): a listing cut at
   * the cap holds the oldest ids only, and pruning against it deleted the
   * recently changed items the fetch had just cached.
   */
  async fetchWorkItemIds(
    organization: string,
    project: string,
    iterationPath?: string,
  ): Promise<number[]> {
    const available = await this.detect();
    if (!available) throw new RefusalError('Azure CLI not found');

    const organizationUrl = `https://dev.azure.com/${organization}`;
    const parsed = await queryAllWorkItemPages(
      (wiql) => execAz(azBoardsQueryArgs(wiql, organizationUrl, project), AZ_BOARDS_QUERY_EXEC_OPTIONS),
      (afterId) => buildWorkItemIdsWiql(project, iterationPath, afterId),
    );
    // The ids feed the reconcile's prune keep-list, where a stray undefined would
    // not match any cached row and would therefore delete a live item. Drop
    // anything that is not a real numeric id rather than passing it through.
    return parsed
      .map((item) => item?.id)
      .filter((id): id is number => typeof id === 'number' && Number.isFinite(id));
  }

  /**
   * Get an Azure DevOps access token for authenticated API calls.
   * Caches the token and refreshes it before expiry.
   */
  async getAccessToken(): Promise<string> {
    if (this.tokenCache && Date.now() < this.tokenCache.expiresAt - TOKEN_REFRESH_BUFFER) {
      return this.tokenCache.token;
    }

    // Called only by the import's image and attachment downloads, so a
    // signed-out az leaves as the classified throw, as on the sync.
    const { stdout } = await execAzForImport(
      ['account', 'get-access-token', '--resource', AZURE_DEVOPS_RESOURCE_ID, '--output', 'json'],
      { timeout: COMMAND_TIMEOUT },
    );

    const parsed = JSON.parse(stdout) as { accessToken: string; expiresOn: string };
    this.tokenCache = {
      token: parsed.accessToken,
      expiresAt: new Date(parsed.expiresOn).getTime(),
    };

    return this.tokenCache.token;
  }

  /** Throw the platform-neutral "cannot run at all" error when `az` is absent. */
  private async requireAz(): Promise<void> {
    if (await this.detect()) return;
    throw new AzUnavailableError('Azure CLI not found. Install it from https://aka.ms/azure-cli');
  }

  /**
   * Pull requests whose SOURCE branch is `sourceBranch`, in any state.
   *
   * Passes an explicit organization / project / repository plus `--detect
   * false` rather than letting `az` sniff them from the cwd, so this works from
   * ANY working directory - including after a task's worktree has been
   * reclaimed, which is the normal shape once a task reaches Done.
   */
  async resolvePRByBranch(
    organization: string,
    project: string,
    repository: string,
    sourceBranch: string,
    caller?: PRLookupCaller,
  ): Promise<AzurePrItem[]> {
    // `az` parses a leading dash as an option, so an option-shaped branch name
    // would rewrite the command. Same class of guard as `isShaContainedInRef`'s
    // option-shaped ref rejection in worktree-head.ts.
    if (!sourceBranch || sourceBranch.startsWith('-')) return [];
    await this.requireAz();
    let stdout: string | undefined;
    const readRun = startPrReadRun(caller);
    try {
      ({ stdout } = await execAz(
        [
          'repos', 'pr', 'list',
          '--organization', azureOrgUrl(organization),
          '--project', project,
          '--repository', repository,
          '--source-branch', sourceBranch,
          '--status', 'all',
          '--detect', 'false',
          '--output', 'json',
          '--query', `[].${AZ_PR_FIELDS}`,
        ],
        { timeout: COMMAND_TIMEOUT, maxBuffer: PR_MAX_BUFFER },
      ));
      return parseAzurePrList(stdout);
    } catch (error) {
      const toThrow = azReadFailureToThrow(error, 'pr_by_branch', stdout, readRun());
      if (toThrow) throw toThrow;
      return [];
    }
  }

  /**
   * One pull request by its id, which is unique across the organization (so no
   * project or repository is needed). A missing id exits 1 with TF401180, which
   * classifies as not-found and returns null rather than throwing.
   */
  async resolvePRByNumber(organization: string, prNumber: number, caller?: PRLookupCaller): Promise<AzurePrItem | null> {
    await this.requireAz();
    let stdout: string | undefined;
    const readRun = startPrReadRun(caller);
    try {
      ({ stdout } = await execAz(
        [
          'repos', 'pr', 'show',
          '--organization', azureOrgUrl(organization),
          '--id', String(prNumber),
          '--detect', 'false',
          '--output', 'json',
          '--query', AZ_PR_FIELDS,
        ],
        { timeout: COMMAND_TIMEOUT, maxBuffer: PR_MAX_BUFFER },
      ));
      const parsed = JSON.parse(stdout) as AzurePrRaw | null;
      return parsed ? normalizeAzurePr(parsed) : null;
    } catch (error) {
      const toThrow = azReadFailureToThrow(error, 'pr_by_number', stdout, readRun());
      if (toThrow) throw toThrow;
      return null;
    }
  }

  /**
   * A pull request's title, for a pull request linked as a task's issue link
   * (#1369). Its id is not a work item's, so it is read with `az repos pr show`.
   * Throws like `resolvePRByNumber`; null when the id does not resolve.
   */
  async viewPullRequestTitle(organization: string, pullRequestId: string): Promise<string | null> {
    if (!/^\d{1,9}$/.test(pullRequestId)) return null;
    await this.requireAz();
    let stdout: string | undefined;
    try {
      ({ stdout } = await execAz(
        [
          'repos', 'pr', 'show',
          '--organization', azureOrgUrl(organization),
          '--id', pullRequestId,
          '--detect', 'false',
          '--output', 'json',
          '--query', 'title',
        ],
        { timeout: COMMAND_TIMEOUT, maxBuffer: PR_MAX_BUFFER },
      ));
      const title: unknown = JSON.parse(stdout);
      return typeof title === 'string' ? title : null;
    } catch (error) {
      const toThrow = azReadFailureToThrow(execFailureWithoutCommandLine(error), 'pr_title_by_id', stdout);
      if (toThrow) throw toThrow;
      return null;
    }
  }

  /**
   * Work item `workItemId`'s title, for a task's issue link (#1317). Ids are
   * unique across the organization, so no project is needed. Throws like
   * `resolvePRByNumber`, plus az's own error for a refusal nothing here
   * recognizes, so `lookUpIssue` reports it and keeps the link. Null, which
   * refuses the link, only when Azure DevOps says the item does not exist.
   *
   * `--expand none` is required: az's default is `all`, and the service refuses
   * `fields` beside any other value.
   */
  async viewWorkItemTitle(organization: string, workItemId: string): Promise<string | null> {
    if (!/^\d{1,9}$/.test(workItemId)) return null;
    await this.requireAz();
    let stdout: string | undefined;
    try {
      ({ stdout } = await execAz(
        [
          'boards', 'work-item', 'show',
          '--organization', azureOrgUrl(organization),
          '--id', workItemId,
          '--fields', 'System.Title',
          '--expand', 'none',
          '--detect', 'false',
          '--output', 'json',
        ],
        { timeout: COMMAND_TIMEOUT, maxBuffer: PR_MAX_BUFFER },
      ));
      const parsed = JSON.parse(stdout) as { fields?: Record<string, unknown> } | null;
      const title = parsed?.fields?.['System.Title'];
      return typeof title === 'string' ? title : null;
    } catch (error) {
      const toThrow = azReadFailureToThrow(execFailureWithoutCommandLine(error), 'work_item_by_id', stdout);
      if (toThrow) throw toThrow;
      const serverCodes: string[] = readExecFailure(error).stderr.match(AZ_SERVER_CODE_PATTERN) ?? [];
      if (serverCodes.includes(AZ_WORK_ITEM_NOT_FOUND_SERVER_CODE)) return null;
      throw withAzServerCode(error, serverCodes[0] ?? 'none');
    }
  }

  /**
   * Create a pull request (`_apis/git/repositories/{repo}/pullrequests`). The
   * body travels in `bodyFile`, never on the command line: `execAz` goes through
   * cmd.exe on Windows, where newlines and `%NAME%` in a description would break
   * it. az runs in the file's folder and is given its bare name, so a temp folder
   * whose path holds `&` or `^` never reaches cmd.exe. Returns the new PR's id.
   */
  async createPullRequest(organization: string, project: string, repository: string, bodyFile: string): Promise<number> {
    await this.requireAz();
    let stdout: string;
    try {
      ({ stdout } = await execAz(
        [
          'rest', '--method', 'post',
          '--url', `${azureOrgUrl(organization)}/${encodeURIComponent(project)}/_apis/git/repositories/${encodeURIComponent(repository)}/pullrequests`,
          '--resource', AZURE_DEVOPS_RESOURCE_ID,
          '--url-parameters', `api-version=${CREATE_PR_API_VERSION}`,
          '--headers', 'Content-Type=application/json',
          '--body', `@${path.basename(bodyFile)}`,
          '--output', 'json',
          '--query', 'pullRequestId',
        ],
        { timeout: CREATE_PR_TIMEOUT, maxBuffer: PR_MAX_BUFFER, cwd: path.dirname(bodyFile) },
      ));
    } catch (error) {
      throw createPrAzErrorToThrow(error);
    }
    const pullRequestId = Number(stdout.trim());
    if (!Number.isInteger(pullRequestId) || pullRequestId <= 0) {
      throw new AzPrCreateError(stdout.trim() || 'Azure DevOps returned no pull request id');
    }
    return pullRequestId;
  }

  /**
   * Branch-policy evaluations for one PR (`_apis/policy/evaluations`), the
   * second `az rest` call in this client. The artifact id needs the project
   * GUID, which is why `AZ_PR_FIELDS` projects `repository.project.id`; the
   * GUID also serves as the URL's project segment, so no project name is
   * needed or encoded.
   *
   * Returns `[]` when the PR has no policy evaluations (nothing blocks it) and
   * `null` when Azure gave no readable answer, and the two are deliberately
   * distinct. EVERY failure is contained as `null`: this is an enrichment of a
   * PR row that was already read, and a throw here would fail the whole
   * resolve. The ladder remembers a degrade and rethrows it once no tier
   * resolves, so a persistently forbidden policy API (HTTP 403 classifies as
   * transient) would freeze the task's `pr_state` and a merged PR would never
   * show merged. A blank readiness chip is the smaller loss. The caller folds
   * `null` to `unknown`, which the linker's hold-and-re-poll already covers.
   * No `requireAz` either: the row fetch a moment earlier proved `az` runs.
   *
   * Both query parameters ride `--url-parameters`, never the URL: `execAz`
   * goes through `cmd.exe /c` on Windows, where `&` splits the command.
   */
  async resolvePolicyEvaluations(
    organization: string,
    projectId: string,
    prNumber: number,
  ): Promise<AzurePolicyEvaluation[] | null> {
    // Both values are embedded verbatim in the artifact id and the URL path.
    if (!AZURE_GUID_PATTERN.test(projectId) || !Number.isInteger(prNumber) || prNumber <= 0) return null;
    try {
      const { stdout } = await execAz(
        [
          'rest', '--method', 'get',
          '--url', `${azureOrgUrl(organization)}/${projectId}/_apis/policy/evaluations`,
          '--resource', AZURE_DEVOPS_RESOURCE_ID,
          '--url-parameters',
          `artifactId=vstfs:///CodeReview/CodeReviewId/${projectId}/${prNumber}`,
          `api-version=${POLICY_EVALUATIONS_API_VERSION}`,
          '--output', 'json',
          '--query', `value[].${AZ_POLICY_EVALUATION_FIELDS}`,
        ],
        { timeout: COMMAND_TIMEOUT, maxBuffer: PR_MAX_BUFFER },
      );
      // A payload without the `value` wrapper projects to nothing (empty
      // stdout, which JSON.parse rejects) or to null; neither is "zero
      // policies", so only a real array counts.
      const parsed = JSON.parse(stdout) as AzurePolicyEvaluationRaw[] | null;
      if (!Array.isArray(parsed)) return null;
      return parsed
        .map(normalizeAzurePolicyEvaluation)
        .filter((evaluation): evaluation is AzurePolicyEvaluation => evaluation !== null);
    } catch (error) {
      warnPolicyEvaluationOnce(prNumber, describeAzFailure(error));
      return null;
    }
  }

  /**
   * The failed STEPS of build `buildId`, from its timeline
   * (`_apis/build/builds/{id}/timeline`). Only `Task` records: a failed task
   * also fails its Job, Phase and Stage records, and those logs are the
   * runner's bookkeeping, not the error (measured on a real failed build: four
   * failed records, one of them the Task with the compiler output). Throws like
   * the PR reads, so a missing `az` surfaces; null when Azure gave no readable
   * answer.
   */
  async resolveFailedBuildSteps(organization: string, projectId: string, buildId: number): Promise<AzureFailedBuildStep[] | null> {
    if (!AZURE_GUID_PATTERN.test(projectId) || !Number.isInteger(buildId) || buildId <= 0) return null;
    // On Windows `execAz` runs through cmd.exe, and Node quotes an argument
    // only when it holds a space. The spaces around `&&` are what quote this
    // query, so cmd reads the `&&` as text: never write it without them.
    const stdout = await this.buildApiGet(organization, projectId, `${buildId}/timeline`, PR_MAX_BUFFER, [
      '--output', 'json',
      '--query', "records[?result=='failed' && type=='Task'].{name:name,logId:log.id}",
    ]);
    if (stdout === null) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(stdout);
    } catch {
      return null;
    }
    if (!Array.isArray(parsed)) return null;
    return parsed.flatMap((record: { name?: unknown; logId?: unknown }) =>
      typeof record.name === 'string' && typeof record.logId === 'number' ? [{ name: record.name, logId: record.logId }] : [],
    );
  }

  /**
   * One build log (`_apis/build/builds/{id}/logs/{logId}`), raw. Azure answers
   * plain text, which `az rest` prints as is (with a "Not a json response"
   * warning on stderr), one `<ISO timestamp> <text>` line each. Null when it
   * cannot be read.
   */
  async fetchBuildLog(organization: string, projectId: string, buildId: number, logId: number): Promise<string | null> {
    if (!AZURE_GUID_PATTERN.test(projectId) || !Number.isInteger(buildId) || !Number.isInteger(logId)) return null;
    return this.buildApiGet(organization, projectId, `${buildId}/logs/${logId}`, BUILD_LOG_MAX_BUFFER, []);
  }

  /**
   * One `az rest` GET under `{project}/_apis/build/builds/`, at the build API
   * version. Throws the az-unavailable errors so a missing `az` surfaces; null
   * on any other failure. The caller validates the ids it puts in `path`.
   */
  private async buildApiGet(
    organization: string,
    projectId: string,
    path: string,
    maxBuffer: number,
    extraArgs: string[],
  ): Promise<string | null> {
    try {
      const { stdout } = await execAz(
        [
          'rest', '--method', 'get',
          '--url', `${azureOrgUrl(organization)}/${projectId}/_apis/build/builds/${path}`,
          '--resource', AZURE_DEVOPS_RESOURCE_ID,
          '--url-parameters', `api-version=${BUILD_API_VERSION}`,
          ...extraArgs,
        ],
        { timeout: COMMAND_TIMEOUT, maxBuffer },
      );
      return stdout;
    } catch (error) {
      // Raw text, so nothing here parses: only a throw of ours is never az's answer.
      const toThrow = azReadFailureToThrow(error, 'build_read');
      if (toThrow) throw toThrow;
      return null;
    }
  }

  /**
   * Pull requests associated with a commit, via the `pullrequestquery` API.
   * There is no `az repos pr` verb for this, so it goes through `az rest`, and
   * this is the only POST in this client.
   *
   * IMPORTANT: Azure records a PR's commit associations at COMPLETION, so this
   * matches completed PRs only - active and abandoned ones are invisible to it
   * (verified against 8 real PRs). It also matches only a PR's own source
   * commits, never its merge product nor its base tip, which is why the GitHub
   * connector's two base-history filters have no Azure counterpart.
   */
  async resolvePRByCommit(
    organization: string,
    project: string,
    repository: string,
    commitSha: string,
    caller?: PRLookupCaller,
  ): Promise<AzurePrItem[]> {
    // Also the injection guard for the JSON body below.
    if (!/^[0-9a-f]{7,40}$/i.test(commitSha)) return [];
    await this.requireAz();
    // Unlike the work-item calls above, the query string is NOT passed via
    // --url-parameters: that workaround exists because cmd.exe treats `&` as a
    // command separator, and this URL has a single parameter. Any `&` inside a
    // project or repository name is encoded to %26 by encodeURIComponent.
    const url =
      `${azureOrgUrl(organization)}/${encodeURIComponent(project)}` +
      `/_apis/git/repositories/${encodeURIComponent(repository)}/pullrequestquery?api-version=7.0`;
    const body = JSON.stringify({ queries: [{ type: 'commit', items: [commitSha] }] });
    let stdout: string | undefined;
    const readRun = startPrReadRun(caller);
    try {
      ({ stdout } = await execAz(
        [
          'rest', '--method', 'post',
          '--resource', AZURE_DEVOPS_RESOURCE_ID,
          '--url', url,
          '--headers', 'Content-Type=application/json',
          '--body', body,
          '--output', 'json',
          // `results` is keyed by the sha itself, so the wildcard flattens the
          // dynamic key away. A clean miss is `results: [{}]`, which projects to [].
          '--query', `results[0].*[][].${AZ_PR_FIELDS_NO_FORK}`,
        ],
        { timeout: COMMAND_TIMEOUT, maxBuffer: PR_MAX_BUFFER },
      ));
      return parseAzurePrList(stdout);
    } catch (error) {
      const toThrow = azReadFailureToThrow(error, 'pr_by_commit', stdout, readRun());
      if (toThrow) throw toThrow;
      return [];
    }
  }

  /**
   * Batch fetch work items with relations expanded.
   * Uses az rest to call the Work Items API with $expand=relations.
   *
   * Query parameters are passed via --url-parameters (not in the URL) because
   * cmd.exe on Windows interprets & as a command separator, breaking URLs
   * with multiple query params.
   */
  async fetchWorkItemsWithRelations(
    organization: string,
    project: string,
    workItemIds: number[],
  ): Promise<Map<number, AzureDevOpsWorkItemRaw['relations']>> {
    const relationsMap = new Map<number, AzureDevOpsWorkItemRaw['relations']>();
    if (workItemIds.length === 0) return relationsMap;

    const batchSize = 200;
    const organizationUrl = `https://dev.azure.com/${organization}`;

    for (let batchStart = 0; batchStart < workItemIds.length; batchStart += batchSize) {
      const batchIds = workItemIds.slice(batchStart, batchStart + batchSize);

      // On the import fetch path: `adapter.fetch` runs this right after the
      // WIQL query, so a sign-in that lapses between the two fails here.
      const { stdout } = await execAzForImport(
        [
          'rest', '--method', 'get',
          '--url', `${organizationUrl}/${project}/_apis/wit/workitems`,
          '--resource', AZURE_DEVOPS_RESOURCE_ID,
          '--url-parameters', `ids=${batchIds.join(',')}`, '$expand=relations', 'api-version=7.0',
        ],
        { timeout: COMMAND_TIMEOUT, maxBuffer: 50 * 1024 * 1024 },
      );

      const parsed = JSON.parse(stdout) as { value: AzureDevOpsWorkItemRaw[] };
      for (const item of parsed.value) {
        if (item.relations) {
          relationsMap.set(item.id, item.relations);
        }
      }
    }

    return relationsMap;
  }

  /**
   * Fetch comments for multiple work items.
   * Uses az rest to call the Work Item Comments API, concurrency-limited.
   */
  async fetchCommentsForItems(
    organization: string,
    project: string,
    workItemIds: number[],
  ): Promise<Map<number, AzureDevOpsComment[]>> {
    const commentsMap = new Map<number, AzureDevOpsComment[]>();
    if (workItemIds.length === 0) return commentsMap;

    const organizationUrl = `https://dev.azure.com/${organization}`;

    for (let batchStart = 0; batchStart < workItemIds.length; batchStart += COMMENT_FETCH_CONCURRENCY) {
      const batch = workItemIds.slice(batchStart, batchStart + COMMENT_FETCH_CONCURRENCY);
      const results = await Promise.allSettled(
        batch.map(async (workItemId) => {
          const { stdout } = await execAz(
            [
              'rest', '--method', 'get',
              '--url', `${organizationUrl}/${project}/_apis/wit/workitems/${workItemId}/comments`,
              '--resource', AZURE_DEVOPS_RESOURCE_ID,
              '--url-parameters', 'api-version=7.0-preview.4',
            ],
            { timeout: COMMAND_TIMEOUT },
          );

          const parsed = JSON.parse(stdout) as { comments: AzureDevOpsComment[] };
          return { workItemId, comments: parsed.comments ?? [] };
        }),
      );

      for (const result of results) {
        if (result.status === 'fulfilled' && result.value.comments.length > 0) {
          commentsMap.set(result.value.workItemId, result.value.comments);
        }
      }
    }

    return commentsMap;
  }

  /**
   * Fetch and format comments as a markdown section per work item, for the import
   * hydration path. Comments are deferred from the list fetch (one `az rest` per
   * item is the dominant cost), so this runs only for the handful of items being
   * imported.
   */
  async fetchCommentSectionsForItems(
    organization: string,
    project: string,
    workItemIds: number[],
  ): Promise<Map<number, string>> {
    const commentsMap = await this.fetchCommentsForItems(organization, project, workItemIds);
    const sections = new Map<number, string>();
    for (const [workItemId, comments] of commentsMap) {
      if (comments.length > 0) sections.set(workItemId, formatWorkItemComments(comments));
    }
    return sections;
  }

  /** Extract file attachments from work item relations. */
  extractFileAttachments(
    relations: AzureDevOpsWorkItemRaw['relations'],
  ): AzureDevOpsFileAttachment[] {
    if (!relations) return [];

    return relations
      .filter((relation) => relation.rel === 'AttachedFile')
      .map((relation) => {
        // Azure DevOps attachment URLs require api-version to return file content
        const attachmentUrl = relation.url.includes('?')
          ? `${relation.url}&api-version=7.0`
          : `${relation.url}?api-version=7.0`;
        return {
          url: attachmentUrl,
          filename: relation.attributes.name ?? `attachment_${Date.now()}`,
          sizeBytes: relation.attributes.resourceSize ?? 0,
        };
      });
  }

  /** Map raw Azure DevOps work items to ExternalIssue format. */
  mapToExternalIssues(
    rawItems: AzureDevOpsWorkItemRaw[],
    organization: string,
    project: string,
    alreadyImportedIds: Set<string>,
    commentsMap?: Map<number, AzureDevOpsComment[]>,
    relationsMap?: Map<number, AzureDevOpsWorkItemRaw['relations']>,
  ): ExternalIssue[] {
    return rawItems.map((item) => {
      const externalId = String(item.id);
      const fields = item.fields ?? {};
      // Azure DevOps stores content in different HTML fields by work item type:
      // Bugs use ReproSteps + SystemInfo, User Stories use Description + AcceptanceCriteria, etc.
      // Combine all non-empty content fields with section labels.
      const contentFields: Array<{ label: string; value: string | undefined }> = [
        { label: 'Description', value: fields['System.Description'] },
        { label: 'Repro Steps', value: fields['Microsoft.VSTS.TCM.ReproSteps'] },
        { label: 'Acceptance Criteria', value: fields['Microsoft.VSTS.Common.AcceptanceCriteria'] },
        { label: 'System Info', value: fields['Microsoft.VSTS.TCM.SystemInfo'] },
      ];
      const populatedFields = contentFields.filter((field) => field.value);
      let htmlDescription: string;
      if (populatedFields.length === 1) {
        // Single field - no need for section headers
        htmlDescription = populatedFields[0].value ?? '';
      } else {
        // Multiple fields - add section headers for clarity
        htmlDescription = populatedFields
          .map((field) => `<h3>${field.label}</h3>\n${field.value}`)
          .join('\n');
      }
      let body = convertHtmlToMarkdown(htmlDescription);

      // Append work item comments to the body
      const comments = commentsMap?.get(item.id);
      if (comments && comments.length > 0) {
        const commentSection = formatWorkItemComments(comments);
        body = body ? `${body}\n\n${commentSection}` : commentSection;
      }

      // Tags only (work item type is a separate field)
      const tags = fields['System.Tags'] ?? '';
      const labels = tags ? tags.split(';').map((tag) => tag.trim()).filter(Boolean) : [];

      // AssignedTo can be a string or an object depending on API version
      const rawAssignee = fields['System.AssignedTo'];
      const assignee = resolveAssignee(rawAssignee);

      // Extract file attachments from relations
      const relations = relationsMap?.get(item.id);
      const fileAttachments = this.extractFileAttachments(relations);

      const state = fields['System.State'] ?? 'Unknown';

      return {
        externalId,
        externalSource: 'azure_devops' as const,
        externalUrl: `https://dev.azure.com/${organization}/${project}/_workitems/edit/${item.id}`,
        title: fields['System.Title'] ?? `Work Item ${item.id}`,
        body,
        labels,
        assignee,
        state,
        stateCategory: (AZURE_CLOSED_STATES as readonly string[]).includes(state) ? 'closed' : 'open',
        workItemType: fields['System.WorkItemType'],
        createdAt: fields['System.CreatedDate'] ?? new Date().toISOString(),
        updatedAt: fields['System.ChangedDate'] ?? new Date().toISOString(),
        alreadyImported: alreadyImportedIds.has(externalId),
        attachmentCount: extractInlineImageUrls(body).length + fileAttachments.length,
        fileAttachments: fileAttachments.length > 0 ? fileAttachments : undefined,
      };
    });
  }

  /** Clear the query cache (called when filters change or on refresh). */
  clearQueryCache(): void {
    this.queryCache.clear();
  }

  invalidateCache(): void {
    this.azDetected = false;
    this.detectPromise = null;
    this.queryCache.clear();
    this.tokenCache = null;
  }
}

/** Resolve AssignedTo field which can be a string or an object with displayName. */
function resolveAssignee(value: string | { displayName: string; uniqueName: string } | undefined | null): string | null {
  if (!value) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'object' && 'displayName' in value) return value.displayName;
  return null;
}

/** Format work item comments as the shared markdown Comments section. */
function formatWorkItemComments(comments: AzureDevOpsComment[]): string {
  return formatCommentsSection(comments.map((comment) => ({
    author: comment.createdBy?.displayName ?? null,
    createdAt: comment.createdDate,
    html: comment.text,
  })));
}

