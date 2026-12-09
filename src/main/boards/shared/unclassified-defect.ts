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
 * A non-zero exit with the provider's own refusal stays what it was, an expected outcome.
 * Reported as the PR subsystem's (`pr`), since every such read is one, with `provider` and the
 * read as `stage`: fixed words, never a repository, a branch, a number or the output. For a
 * `SyntaxError` the caller hands over the output it could not parse, and the report adds
 * `output_shape` and `output_length`, fixed words that say why it did not parse without
 * carrying any of it. They describe one occurrence, so they stay out of the latch key.
 */

import { isRuntimeDefect } from '../../../shared/error-reporting/handled-error-copy';
import { prReporter } from '../../pr/pr-report';

export type PrReadProvider = 'github' | 'azure_devops' | 'gitlab' | 'bitbucket';

/** Why a CLI's output did not parse, as one fixed word. */
export type CliOutputShape =
  | 'empty'
  | 'ansi_escape'
  | 'leading_text'
  | 'truncated_json'
  | 'trailing_text'
  | 'other';

export type CliOutputLengthBucket = '0' | '<100' | '<10k' | '10k+';

/**
 * Where a JSON value that opens at `start` closes: the index just past its closing bracket,
 * or -1 when the output ends first. Reads strings so a bracket inside one does not count.
 */
function jsonValueEnd(output: string, start: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < output.length; index += 1) {
    const character = output[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') inString = true;
    else if (character === '[' || character === '{') depth += 1;
    else if (character === ']' || character === '}') {
      depth -= 1;
      if (depth === 0) return index + 1;
    }
  }
  return -1;
}

/**
 * The shape of output that `JSON.parse` refused. Read on this machine; only the word leaves.
 * `ansi_escape` comes first because gh colors its `--json` output when it believes it writes
 * to a terminal (`GH_FORCE_TTY`, `CLICOLOR_FORCE`), and that output opens with an escape.
 */
export function classifyCliOutputShape(output: string): CliOutputShape {
  const trimmed = output.trim();
  if (trimmed === '') return 'empty';
  if (output.includes('\u001b[')) return 'ansi_escape';
  const start = output.search(/\S/);
  const opening = output[start];
  if (opening !== '[' && opening !== '{') return 'leading_text';
  const end = jsonValueEnd(output, start);
  if (end === -1) return 'truncated_json';
  if (output.slice(end).trim() !== '') return 'trailing_text';
  return 'other';
}

/** The length of output that `JSON.parse` refused, as a range: never the length itself. */
export function cliOutputLengthBucket(output: string): CliOutputLengthBucket {
  if (output.length === 0) return '0';
  if (output.length < 100) return '<100';
  if (output.length < 10_000) return '<10k';
  return '10k+';
}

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
 * Reports an error the CLI never said, and returns whether `error` is one. True means the
 * caller throws its provider's transient error; false means the CLI's own answer stands.
 * `output` is the stdout the read tried to parse, when it got that far.
 */
export function reportUnclassifiedDefect(
  error: unknown,
  provider: PrReadProvider,
  stage: string,
  output?: string,
): boolean {
  if (!isRuntimeDefect(error) && !(error instanceof SyntaxError)) return false;
  const detailTags: Record<string, string> | undefined = error instanceof SyntaxError && output !== undefined
    ? { output_shape: classifyCliOutputShape(output), output_length: cliOutputLengthBucket(output) }
    : undefined;
  prReporter.report(error, { tags: { provider, stage }, detailTags });
  return true;
}
