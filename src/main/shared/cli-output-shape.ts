/**
 * What a CLI's output looked like when Kangentic could not read an answer out of it, in fixed
 * words. A failed read's report sends these beside the CLI's version, so it can say why the read
 * failed without carrying any of the output: a pull request's list names a repository, and a
 * sign-in answer holds an email. Read on this machine. Only the words leave.
 */

/** Why a CLI's output did not parse, as one fixed word. */
export type CliOutputShape =
  | 'empty'
  | 'ansi_escape'
  | 'leading_text'
  | 'truncated_json'
  | 'trailing_text'
  | 'other';

export type CliOutputLengthBucket = '0' | '<100' | '<10k' | '10k+';

/** Every length bucket, for a report that checks a tag against the fixed words. */
export const CLI_OUTPUT_LENGTH_BUCKETS: readonly CliOutputLengthBucket[] = ['0', '<100', '<10k', '10k+'];

/**
 * The shape of output that gave no answer: why it did not parse, or `json_without_answer` for
 * JSON that parsed and does not hold the field the caller reads.
 */
export type CliAnswerShape = CliOutputShape | 'json_without_answer';

/** What a report says about output that gave no answer. */
export interface UnreadableCliOutput {
  shape: CliAnswerShape;
  length: CliOutputLengthBucket;
}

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
 * The shape of output that `JSON.parse` refused.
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

/** The length of a CLI's output, as a range: never the length itself. */
export function cliOutputLengthBucket(output: string): CliOutputLengthBucket {
  if (output.length === 0) return '0';
  if (output.length < 100) return '<100';
  if (output.length < 10_000) return '<10k';
  return '10k+';
}

/**
 * What to say about output a caller found no answer in. `classifyCliOutputShape` assumes the
 * parse failed, so whether it did is asked here first: JSON of another shape is a CLI that
 * changed its fields, and the classifier would name it `other` or `leading_text`.
 */
export function describeUnreadableCliOutput(output: string): UnreadableCliOutput {
  return {
    shape: parsesAsJson(output) ? 'json_without_answer' : classifyCliOutputShape(output),
    length: cliOutputLengthBucket(output),
  };
}

function parsesAsJson(output: string): boolean {
  try {
    JSON.parse(output);
    return true;
  } catch {
    // report-ok: whether the output parses is the question, and the caller reports the read
    // that found no answer in it.
    return false;
  }
}
