/**
 * What a provider CLI did NOT say, in a catch that sorts what it did.
 *
 * A PR read (`gh pr list`, `az repos pr list`, and the reads beside them) ends in a catch that
 * classifies the CLI's own failure: missing or signed out, a transient failure that keeps the
 * link, and everything else, which reads as an ordinary "no PR here" and returns empty. That
 * last branch is right for what the CLI says. The same catch also holds what it never said:
 * output that will not parse, and a throw from the client's own code. Read as "no PR", those
 * unlink a PR the task really has (Sentry DESKTOP-6J, DESKTOP-6H), or show a check list as
 * empty.
 *
 * So each PR read's failure path calls this before it classifies the CLI's own failure
 * (`ghReadFailureToThrow`, `azReadFailureToThrow`). It picks out the two classes that are
 * never the CLI's answer: a runtime defect (`TypeError`, `RangeError`, `ReferenceError`) and a
 * `SyntaxError` from parsing the output. It reports them, and returns true so the caller THROWS its
 * provider's transient error instead of returning empty: the linker then degrades to
 * "could not check" and keeps the link. The answer depends on the error's class alone, never
 * on whether the report was sent. The reporter latches once per key per run, and a later poll
 * that failed the same way must keep the link just as the first one did.
 *
 * One `SyntaxError` is not a defect: a `gh` or `az` that printed nothing at all
 * (`isEmptyCliAnswer`). Those two clients throw it as transient first, unreported.
 *
 * A non-zero exit with the provider's own refusal stays what it was, an expected outcome.
 * Reported as the PR subsystem's (`pr`), since every such read is one, with `provider` and the
 * read as `stage`: fixed words, never a repository, a branch, a number or the output. For a
 * `SyntaxError` the caller hands over the output it could not parse, and the report adds
 * `output_shape` and `output_length`, fixed words that say why it did not parse without
 * carrying any of it. They describe one occurrence, so they stay out of the latch key.
 */

import { isRuntimeDefect } from '../../../shared/error-reporting/handled-error-copy';
import { prReporter } from '../../pr/pr-report';
import { ranForBucket } from '../../analytics/handled-report';
import { classifyCliOutputShape, cliOutputLengthBucket } from '../../shared/cli-output-shape';
import type { PRLookupCaller } from '../../pr/shared/pr-connector';

export type PrReadProvider = 'github' | 'azure_devops' | 'gitlab' | 'bitbucket';

/**
 * A failed exec with its message cut to the CLI's own stderr, for a classifier
 * that reads the message. Node's message opens with the command line, so a name
 * passed on it (`--repo acme/oauth-app`, an organization called network-ops)
 * would read as a sign-in or network failure, and an issue that does not exist
 * would be linked with no title instead of refused. Anything that is not an exec
 * failure is returned as it is.
 */
export function execFailureWithoutCommandLine(error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  const { stderr, code, killed } = error as { stderr?: unknown; code?: unknown; killed?: unknown };
  if (typeof stderr !== 'string') return error;
  const trimmed = new Error(stderr);
  trimmed.name = error.name;
  return Object.assign(trimmed, { stderr, code, killed });
}

/**
 * One run of a PR read, for its report. `caller` is who asked (`PRResolveOptions.lookupCaller`),
 * and `ranForMs` how long the CLI ran before it failed, which tells a reply cut short at
 * once from one that ran into its timeout (Sentry DESKTOP-7M could say neither).
 */
export interface PrReadRun {
  caller?: PRLookupCaller;
  ranForMs?: number;
}

/**
 * Start timing one PR read. The function it returns is the read's `PrReadRun` at the
 * moment of its failure, so every client measures the same span: from just before the
 * CLI starts to the catch.
 */
export function startPrReadRun(caller?: PRLookupCaller): () => PrReadRun {
  const startedAt = performance.now();
  return () => ({ caller, ranForMs: performance.now() - startedAt });
}

/** A pass the app runs on its own, which keeps the link and shows nobody anything. */
const BACKGROUND_CALLERS: ReadonlySet<PRLookupCaller> = new Set(['refresh_poll', 'link_pass']);

/**
 * True for a CLI that exited cleanly and printed nothing, where the read wanted JSON (Sentry
 * DESKTOP-8N). That is no answer, not one that cannot be read, so the caller throws its
 * provider's transient error and reports nothing. Asked first in each client's failure path,
 * before `reportUnclassifiedDefect` would take the `SyntaxError` of the empty parse. A failed
 * exec never matches: it has no `output`.
 */
export function isEmptyCliAnswer(error: unknown, output: string | undefined): boolean {
  return error instanceof SyntaxError && output !== undefined && output.trim() === '';
}

/**
 * Reports an error the CLI never said, and returns whether `error` is one. True means the
 * caller throws its provider's transient error; false means the CLI's own answer stands.
 * `output` is the stdout the read tried to parse, when it got that far.
 *
 * A background pass reports at `warning` and anything else at `error`. `requested_by` says
 * which, and is a tag, so it is in the latch key: otherwise a poll's warning would spend the
 * key and a person's later failure of the same kind would never go out at `error`. The
 * warning's default fingerprint gains its `warning` word, so the two never share an issue.
 */
export function reportUnclassifiedDefect(
  error: unknown,
  provider: PrReadProvider,
  stage: string,
  output?: string,
  run: PrReadRun = {},
): boolean {
  if (!isRuntimeDefect(error) && !(error instanceof SyntaxError)) return false;
  const detailTags: Record<string, string> = error instanceof SyntaxError && output !== undefined
    ? { output_shape: classifyCliOutputShape(output), output_length: cliOutputLengthBucket(output) }
    : {};
  if (run.caller) detailTags.caller = run.caller;
  if (run.ranForMs !== undefined) detailTags.ran_for = ranForBucket(run.ranForMs);
  const background = run.caller !== undefined && BACKGROUND_CALLERS.has(run.caller);
  prReporter.report(error, {
    tags: { provider, stage, requested_by: background ? 'background' : 'person' },
    detailTags,
    // report-warning: a background pass keeps the link on this failure and shows nobody anything.
    level: background ? 'warning' : 'error',
  });
  return true;
}
