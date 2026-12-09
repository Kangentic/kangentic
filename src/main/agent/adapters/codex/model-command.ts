import { compareVersions } from '../../../../shared/release/version-compare';
import type { SettingsChangeSpec } from '../../agent-adapter';
import { catalogAcceptsEffort, type CodexModelCatalog } from './model-catalog';

/**
 * Codex's `/model` with arguments: `/model [<model>] [--reasoning=<level>]`
 * (`codex-rs/tui/src/chatwidget/model_command.rs`, first shipped in
 * rust-v0.164.0; 0.163.0 has no such file and its `/model` only opens a
 * picker). It sets the model and effort "for this session only", which is
 * what a Command Terminal's picker means.
 *
 * What the source says, and a PTY run on 0.174.0 and 0.176.0-alpha.30 with
 * `scripts/capture-codex-pty.js` agreed (the next request named the model and
 * effort typed):
 *
 * - No model keeps the current one. A model with no `--reasoning` takes that
 *   model's default effort, not the session's.
 * - The model must be one its picker shows, and the level one that model
 *   lists. Anything else prints one error line and changes nothing.
 * - Before the thread exists it prints "Session is still starting; try /model
 *   again in a moment." and changes nothing.
 * - Typed as one burst, then Esc, then Enter, which is how the scheduler types
 *   a slash command, it runs. The Esc only closes the command popup.
 */

/** The first release whose `/model` takes arguments. */
export const MODEL_COMMAND_SINCE = '0.164.0';

/** Whether a Codex of `version` takes `/model` arguments. An unknown version does not. */
export function takesModelCommandArguments(version: string | null | undefined): boolean {
  const known = version?.trim();
  if (!known || !/^\d+\.\d+/.test(known)) return false;
  return compareVersions(known, MODEL_COMMAND_SINCE) >= 0;
}

/**
 * One typed argument: no whitespace or control character, which would split
 * or submit the line, and no leading dash, which Codex reads as a flag.
 */
const TYPED_ARGUMENT = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/;

/**
 * The one line that applies `spec` to a running Codex, or null when there is
 * nothing Codex would take.
 *
 * Everything typed is checked against Codex's own list first, so the line
 * never ends in an error the user did not cause: a model the picker does not
 * show and a level the model does not list type nothing. A model change
 * carries the session's effort along when the new model lists it, because
 * Codex would otherwise reset the effort to that model's default. A cleared
 * model types nothing, since `/model` has no argument for "the default".
 */
export function codexModelCommand(spec: SettingsChangeSpec, catalog: CodexModelCatalog): string | null {
  const model = spec.model?.trim() || null;
  const effort = spec.effort?.trim() || null;
  if (spec.modelChanged) {
    if (!model || !TYPED_ARGUMENT.test(model) || !catalog.models.includes(model)) return null;
    const keepsEffort = effort !== null && TYPED_ARGUMENT.test(effort) && catalogAcceptsEffort(catalog, effort, model);
    return keepsEffort ? `/model ${model} --reasoning=${effort}` : `/model ${model}`;
  }
  if (spec.effortChanged) {
    if (!effort || !TYPED_ARGUMENT.test(effort) || !catalogAcceptsEffort(catalog, effort, model)) return null;
    return `/model --reasoning=${effort}`;
  }
  return null;
}
