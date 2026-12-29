import { SHELL_ID_PATTERN_SOURCE } from '../../../shared/agent/background-command-spec';
import type { SessionEvent } from '../../../shared/types';

const SHELL_ID_PATTERN = new RegExp(SHELL_ID_PATTERN_SOURCE);

/**
 * Returns true if `value` plausibly identifies one specific bg shell.
 * Constraints: non-empty string, ≤64 chars, only word chars / hyphens.
 *
 * The shape alone does not say that a start's detail is an id: a one-word
 * command has it too. Ask `namedShellIdOf` about a start.
 */
export function looksLikeShellId(value: string | undefined): value is string {
  return typeof value === 'string' && SHELL_ID_PATTERN.test(value);
}

/**
 * The id of the shell a `background_shell_start` names, or undefined when it
 * names none and the shell is counted anonymously.
 *
 * Claude's PreToolUse has no id yet and reports the command in its place.
 * Taken for an id, a command would join the named set, where nothing ever ends
 * it. Most commands fail the id's shape, and `detailIsCommand` settles the ones
 * that do not.
 */
export function namedShellIdOf(event: Pick<SessionEvent, 'detail' | 'detailIsCommand'>): string | undefined {
  if (event.detailIsCommand === true) return undefined;
  return looksLikeShellId(event.detail) ? event.detail : undefined;
}
