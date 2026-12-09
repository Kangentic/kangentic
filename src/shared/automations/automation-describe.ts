import type { I18n } from '@lingui/core';
import { msg } from '@lingui/core/runtime-macro';
import { AUTOMATION_MANIFEST, automationFieldUnavailableReason, automationMoveTargetName } from './automation-manifest';
import { resolveText } from '../i18n/text';
import { parseTextMatch, patternCanMatch, textMatchCanMatch, textMatchLines } from './final-line-match';
import type { AutomationConfig, AutomationTaskFilter, AutomationTrigger, AutomationType, TextMatchSource } from '../types';
import { DEFAULT_PRIORITY_CONFIG } from '../types';
import { normalizeTaskFilter } from './automation-filter';

/**
 * The most of a value a row sentence carries.
 *
 * A bound for the run log, which writes the sentence too, and not the row's
 * look: the column panel ends a long value where the row ends, with CSS, and
 * no realistic row is wide enough to reach this. Tooltips and mark labels hold
 * the value whole.
 */
export const AUTOMATION_VALUE_MAX = 300;

/**
 * Every sentence, label and phrase below is its own message. They were built
 * by lower-casing a sentence's first letter and trimming its full stop, which
 * no translation can follow. Each function takes the `I18n` to speak with,
 * because the same sentence has two audiences: the Board Manager draws it in
 * the session's language, and the run log and the MCP list (an agent reads
 * both) write it in English through `englishI18n`.
 */
const SENTENCES = {
  sendsMessage: msg({ message: 'Sends "{message}"' }),
  noMessage: msg`No message yet.`,
  runsScript: msg({ message: 'Runs {script}' }),
  noScript: msg`No script yet.`,
  webhookTo: msg({ message: '{method} to {host}' }),
  noUrl: msg`No URL yet.`,
  notifies: msg({ message: 'Notifies "{title}"' }),
  showsNotification: msg`Notifies you on the desktop and your phone.`,
  movesTo: msg({ message: 'Moves the task to {column}' }),
  movesToNext: msg`Moves the task to the next column`,
  startsWithPrompt: msg({ message: 'Starts the agent with "{prompt}"' }),
  startsAgent: msg`Starts the agent.`,
};

const GUARDS = {
  onlyIf: msg({ message: 'Only if {condition}.' }),
  onlyIfPhrase: msg({ message: 'only if {condition}' }),
  textMatch: msg({ message: 'Only if the last line {rule}.' }),
  textMatchPhrase: msg({ message: 'only if the last line {rule}' }),
  // A Text match on the user's message (#1078). The rule reads the same.
  userTextMatch: msg({ message: 'Only if your message {rule}.' }),
  userTextMatchPhrase: msg({ message: 'only if your message {rule}' }),
  // The Condition's one mark (#872): its lines, each a phrase below or above.
  conditionLabel: msg({ message: 'Condition: {clauses}.' }),
  priorityPhrase: msg({ message: 'for priority {levels}' }),
  labelsPhrase: msg({ message: 'for label {labels}' }),
  // A Without line (#1303): the task has none of these.
  priorityWithoutPhrase: msg({ message: 'for priority without {levels}' }),
  labelsWithoutPhrase: msg({ message: 'for label without {labels}' }),
  frequency: msg({ message: '{maxRuns, plural, =1 {At most once until you move the task.} other {At most # times until you move the task.}}' }),
  frequencyLabel: msg({ message: '{maxRuns, plural, =1 {Frequency: at most once until you move the task.} other {Frequency: at most # times until you move the task.}}' }),
  frequencyPhrase: msg({ message: '{maxRuns, plural, =1 {at most once until you move the task} other {at most # times until you move the task}}' }),
};

/**
 * What a Text match asks of the last line, continuing "Only if the last line".
 * Each pattern is quoted whole and as written, its wildcards included, and a
 * list is joined in the reader's language (`Intl.ListFormat`).
 */
const TEXT_MATCH_RULES = {
  reads: msg({ message: 'reads {patterns}' }),
  doesNotRead: msg({ message: 'does not read {pattern}' }),
  readsNeither: msg({ message: 'reads neither {first} nor {second}' }),
  readsNoneOf: msg({ message: 'reads none of {patterns}' }),
  readsButNot: msg({ message: 'reads {patterns}, but not {excluded}' }),
};

const ACTION_MARKS = {
  deliveryLabel: msg`Delivery: waits for the current turn to end.`,
  deliveryPhrase: msg`waits for the current turn to end`,
  messageLabel: msg({ message: 'Message: {message}' }),
  messagePhrase: msg`with a message`,
};

/** A row's second line, its tooltip, and whether the value it quotes is code. */
export interface AutomationSentence {
  text: string;
  /**
   * The same sentence with its value whole, every line kept: the row's
   * tooltip, since the row shows a multi-line message or script's first line
   * only. Equal to `text` for a one-line value, and always for a webhook, whose
   * URL is never printed in full.
   */
  tooltip: string;
  /** The value is a script's first line, which the column panel sets in the mono font. */
  code: boolean;
}

/**
 * The one-line sentence an automation's row shows: the verb and the type's one
 * required value, and nothing optional. Timing and the other options are marks
 * beside the row's name (`describeAutomationMarks`), not words here.
 *
 * Shared rather than per-adapter because BOTH sides need it: the main process
 * writes it into a run's log line, and the renderer draws it on every row in
 * Board setup. The plan called for the renderer to keep its own copy pinned
 * equal by a test, which is a worse version of just having one function.
 *
 * Renderer-safe by contract: no Node imports. Every adapter's `describe`
 * delegates here.
 *
 * Must never throw, on any input including `{}` and a config full of
 * unsubstituted `{{variables}}`. A half-built draft renders through it: the
 * picker adds an automation before it has a name or a value.
 */
export function describeAutomation(type: AutomationType, config: AutomationConfig, i18n: I18n): string {
  return describeAutomationSentence(type, config, i18n).text;
}

/** `describeAutomation`'s sentence, plus its tooltip and whether it quotes code, for the column panel. */
export function describeAutomationSentence(type: AutomationType, config: AutomationConfig, i18n: I18n): AutomationSentence {
  switch (type) {
    case 'send_message': {
      // `command` is the legacy `send_command` key a migrated row may carry.
      const message = (config.message ?? config.command ?? '').trim();
      return message
        ? prose(
          resolveText(i18n, SENTENCES.sendsMessage, { message: wholeFirstLine(message) }),
          resolveText(i18n, SENTENCES.sendsMessage, { message: wholeValue(message) }),
        )
        : prose(resolveText(i18n, SENTENCES.noMessage));
    }

    case 'run_script': {
      const script = (config.script ?? '').trim();
      // Only a script is code. The empty state is prose, so it keeps the prose font.
      return script
        ? {
          text: resolveText(i18n, SENTENCES.runsScript, { script: wholeFirstLine(script) }),
          tooltip: resolveText(i18n, SENTENCES.runsScript, { script: wholeValue(script) }),
          code: true,
        }
        : prose(resolveText(i18n, SENTENCES.noScript));
    }

    case 'webhook': {
      // Host only, in the tooltip too: a signed URL is a secret.
      const url = (config.url ?? '').trim();
      return prose(url
        ? resolveText(i18n, SENTENCES.webhookTo, { method: config.method ?? 'POST', host: hostOf(url) })
        : resolveText(i18n, SENTENCES.noUrl));
    }

    case 'notify': {
      const title = (config.title ?? '').trim();
      return title
        ? prose(
          resolveText(i18n, SENTENCES.notifies, { title: wholeFirstLine(title) }),
          resolveText(i18n, SENTENCES.notifies, { title: wholeValue(title) }),
        )
        : prose(resolveText(i18n, SENTENCES.showsNotification));
    }

    case 'move_to_column': {
      // The Message is optional, so it is a mark, not part of the sentence.
      const column = automationMoveTargetName(type, config) ?? '';
      return prose(column
        ? resolveText(i18n, SENTENCES.movesTo, { column: wholeFirstLine(column) })
        : resolveText(i18n, SENTENCES.movesToNext));
    }

    case 'spawn_agent': {
      const prompt = (config.promptTemplate ?? '').trim();
      return prompt
        ? prose(
          resolveText(i18n, SENTENCES.startsWithPrompt, { prompt: wholeFirstLine(prompt) }),
          resolveText(i18n, SENTENCES.startsWithPrompt, { prompt: wholeValue(prompt) }),
        )
        : prose(resolveText(i18n, SENTENCES.startsAgent));
    }
  }
}

function prose(text: string, tooltip: string = text): AutomationSentence {
  return { text, tooltip, code: false };
}

/**
 * What a row's mark stands for, in the Edit automation dialog's section
 * order. The Condition is one mark, Condition's funnel, whatever lines it
 * holds; its tip lists them (#872, canvas board F1a).
 */
export type AutomationRowMarkKind = 'condition' | 'frequency' | 'delivery' | 'message';

/** One mark beside a row's name: an option that is switched on. */
export interface AutomationRowMark {
  kind: AutomationRowMarkKind;
  /**
   * "<card or field name>: <value>", the mark's tooltip and its accessible
   * name. A Message or a Condition is whole here, every line kept: the mark is
   * the one place the row names it.
   */
  label: string;
  /**
   * The option as words that follow the row's sentence, on one line: "with a
   * message", "only if the review is clean". For a listing that prints one row
   * per line, such as the MCP list (`describeAutomationMarksInWords`).
   */
  phrase: string;
  /** What the mark prints beside its icon: the Frequency's run limit. */
  count?: number;
}

/**
 * The marks a row shows after its name, the guards first: the Condition, the
 * Frequency, then the action's own options. Each says an option is on,
 * and its label says which card and what value: "Condition: only if the review
 * is clean."
 *
 * Here rather than in the column panel for the reason the sentence is: what a
 * type marks is a question about the type, and this module is where the row's
 * words already switch on it, so the renderer never branches on a type name.
 */
export function describeAutomationMarks(row: {
  type: AutomationType;
  trigger: AutomationTrigger;
  config: AutomationConfig;
  condition: string | null;
  final_line: string | null;
  /** Whose message the Text match reads. Absent reads as the agent's line. */
  text_match_source?: TextMatchSource;
  /** The Condition's Task lines. Absent reads as none. */
  filter?: AutomationTaskFilter | null;
  max_runs: number | null;
}, i18n: I18n, priorityLevels: readonly { label: string }[] = DEFAULT_PRIORITY_CONFIG): AutomationRowMark[] {
  const marks: AutomationRowMark[] = [];
  // One Condition mark for every line it holds, in the dialog's menu order:
  // Task lines, then the Text match, then the Evaluation. A Text match is
  // matched only at a turn end, so a draft that still holds one on another
  // trigger earns no clause: it would promise a check that never runs.
  const fullClauses: string[] = taskLineClauses(row.filter ?? null, i18n, priorityLevels);
  const oneLineClauses: string[] = [...fullClauses];
  const rule = row.trigger === 'turn_end' ? textMatchRule(row.final_line, i18n) : null;
  if (rule !== null) {
    // The words say whose message.
    const user = row.text_match_source === 'user';
    const clause = resolveText(i18n, user ? GUARDS.userTextMatchPhrase : GUARDS.textMatchPhrase, { rule });
    fullClauses.push(clause);
    oneLineClauses.push(clause);
  }
  const condition = conditionText(row.condition, 'keep-lines');
  const conditionOneLine = conditionText(row.condition, 'one-line');
  if (condition !== null && conditionOneLine !== null) {
    fullClauses.push(resolveText(i18n, GUARDS.onlyIfPhrase, { condition }));
    oneLineClauses.push(resolveText(i18n, GUARDS.onlyIfPhrase, { condition: conditionOneLine }));
  }
  if (fullClauses.length > 0) {
    marks.push({
      kind: 'condition',
      label: resolveText(i18n, GUARDS.conditionLabel, { clauses: fullClauses.join('; ') }),
      phrase: oneLineClauses.join('; '),
    });
  }
  if (row.max_runs !== null) {
    marks.push({
      kind: 'frequency',
      label: resolveText(i18n, GUARDS.frequencyLabel, { maxRuns: row.max_runs }),
      phrase: resolveText(i18n, GUARDS.frequencyPhrase, { maxRuns: row.max_runs }),
      count: row.max_runs,
    });
  }
  marks.push(...actionMarks(row.type, row.trigger, row.config, i18n));
  return marks;
}

/**
 * The Task lines as Condition clauses, in the dialog's order: Priority With,
 * Priority Without, Labels With, Labels Without. A With list joins its values
 * with "or" (any of them), a Without list with "or" too ("without bug or
 * feature": none of them).
 */
function taskLineClauses(
  rawFilter: AutomationTaskFilter | null,
  i18n: I18n,
  priorityLevels: readonly { label: string }[],
): string[] {
  const filter = normalizeTaskFilter(rawFilter);
  if (filter === null) return [];
  const clauses: string[] = [];
  const levelNames = (levels: number[]): string => joinPatterns(
    levels.map((level) => priorityLevels[level]?.label ?? `P${level}`),
    'disjunction',
    i18n,
  );
  if (filter.priorities.with.length > 0) {
    clauses.push(resolveText(i18n, GUARDS.priorityPhrase, { levels: levelNames(filter.priorities.with) }));
  }
  if (filter.priorities.without.length > 0) {
    clauses.push(resolveText(i18n, GUARDS.priorityWithoutPhrase, { levels: levelNames(filter.priorities.without) }));
  }
  if (filter.labels.with.length > 0) {
    clauses.push(resolveText(i18n, GUARDS.labelsPhrase, { labels: joinPatterns(filter.labels.with, 'disjunction', i18n) }));
  }
  if (filter.labels.without.length > 0) {
    clauses.push(resolveText(i18n, GUARDS.labelsWithoutPhrase, { labels: joinPatterns(filter.labels.without, 'disjunction', i18n) }));
  }
  return clauses;
}

/**
 * The Condition mark of a column's built-in "Send first message" row
 * (#1303), or null when it has none: the same words a row's Condition mark
 * uses, for its Task lines and its Evaluation.
 */
export function describeFirstMessageConditionMark(
  guard: { filter: AutomationTaskFilter | null; condition: string | null },
  i18n: I18n,
  priorityLevels: readonly { label: string }[] = DEFAULT_PRIORITY_CONFIG,
): AutomationRowMark | null {
  const marks = describeAutomationMarks({
    type: 'send_message',
    trigger: 'enter',
    config: {},
    condition: guard.condition,
    final_line: null,
    filter: guard.filter,
    max_runs: null,
  }, i18n, priorityLevels);
  return marks.find((mark) => mark.kind === 'condition') ?? null;
}

/**
 * A row's marks as words after its sentence, or null when it has none: "with a
 * message; only if the review is clean; at most 3 times until you move the task". The
 * MCP list prints this, since an agent reads text and cannot hover a mark.
 *
 * The action's own options lead, unlike the marks, which put the guards first, because they
 * finish the sentence's verb ("Moves the task to Executing, with a message")
 * and the guards then say when it runs.
 */
export function describeAutomationMarksInWords(
  row: Parameters<typeof describeAutomationMarks>[0],
  i18n: I18n,
  priorityLevels: readonly { label: string }[] = DEFAULT_PRIORITY_CONFIG,
): string | null {
  const marks = describeAutomationMarks(row, i18n, priorityLevels);
  const isGuard = (mark: AutomationRowMark): boolean => mark.kind === 'condition' || mark.kind === 'frequency';
  const ordered = [...marks.filter((mark) => !isGuard(mark)), ...marks.filter(isGuard)];
  return ordered.length > 0 ? ordered.map((mark) => mark.phrase).join('; ') : null;
}

/** The marks an action's own options earn. */
function actionMarks(type: AutomationType, trigger: AutomationTrigger, config: AutomationConfig, i18n: I18n): AutomationRowMark[] {
  switch (type) {
    case 'send_message': {
      // Run immediately is the default, so only waiting is marked, and only
      // where Delivery applies. The manifest says where it does not (at a turn
      // end the turn is already over and the message goes at once), and a mark
      // there would promise a wait that never happens.
      const delivery = AUTOMATION_MANIFEST.send_message.fields.find((field) => field.key === 'mode');
      const applies = delivery !== undefined && automationFieldUnavailableReason(delivery, trigger) === null;
      return applies && config.mode === 'deferred'
        ? [{
          kind: 'delivery',
          label: resolveText(i18n, ACTION_MARKS.deliveryLabel),
          phrase: resolveText(i18n, ACTION_MARKS.deliveryPhrase),
        }]
        : [];
    }

    case 'move_to_column': {
      const message = typeof config.message === 'string' ? config.message.trim() : '';
      return message
        ? [{
          kind: 'message',
          label: resolveText(i18n, ACTION_MARKS.messageLabel, { message: wholeValue(message) }),
          phrase: resolveText(i18n, ACTION_MARKS.messagePhrase),
        }]
        : [];
    }

    // A webhook's body and headers and a notification's body only shape what is
    // sent, so they earn no mark: open the row for those.
    case 'run_script':
    case 'webhook':
    case 'notify':
    case 'spawn_agent':
      return [];
  }
}

/**
 * A value whole, every line kept: trimmed, with Windows line breaks made plain.
 * What a tooltip holds where the row shows only the first line.
 */
export function wholeValue(text: string): string {
  return text.replace(/\r\n?/g, '\n').trim();
}

/**
 * A value's first line, whole: everything before its first line break, with
 * inner whitespace collapsed, bounded only by `AUTOMATION_VALUE_MAX`. A row is
 * one line, so a multi-line script or message shows its first line.
 */
export function wholeFirstLine(text: string): string {
  const [first = ''] = text.trim().split(/\r?\n/, 1);
  return firstLine(first, AUTOMATION_VALUE_MAX);
}

/**
 * A row's Condition as one sentence on one line, or null when it has none:
 * "Only if the review is clean." Never cut short. The Condition mark's tooltip
 * keeps the condition's own line breaks instead (`describeAutomationMarks`).
 */
export function describeAutomationCondition(condition: string | null, i18n: I18n): string | null {
  const text = conditionText(condition, 'one-line');
  return text === null ? null : resolveText(i18n, GUARDS.onlyIf, { condition: text });
}

/**
 * The user's condition as it continues "Only if": its line breaks kept for a
 * tooltip, or folded into one line for a sentence or a listing, with its own
 * closing punctuation dropped, or null when it has none. The text is the
 * user's, so it keeps the English rule it always had: a first letter that
 * starts a word is lower-cased, one that starts an acronym or a name ("CI is
 * green") stays.
 */
function conditionText(condition: string | null, lines: 'keep-lines' | 'one-line'): string | null {
  const plain = (condition ?? '').replace(/\r\n?/g, '\n');
  const sentence = lines === 'one-line'
    ? plain.replace(/\s+/g, ' ').trim()
    : plain.split('\n').map((line) => line.replace(/\s+/g, ' ').trim()).filter((line) => line !== '').join('\n');
  if (!sentence) return null;
  const continued = /^[A-Z][a-z]/.test(sentence) ? sentence[0].toLowerCase() + sentence.slice(1) : sentence;
  return continued.replace(/[.!?]+$/, '');
}

/** One pattern as a rule quotes it: whole and as written, its runs of spaces one space. */
function quotePattern(pattern: string): string {
  return `"${pattern.replace(/\s+/g, ' ')}"`;
}

/** A list of quoted patterns joined in the reader's language: in English, "A" or "B", and "A", "B", and "C". */
function joinPatterns(patterns: string[], type: 'conjunction' | 'disjunction', i18n: I18n): string {
  const quoted = patterns.map(quotePattern);
  try {
    return new Intl.ListFormat(i18n.locale || 'en', { style: 'long', type }).format(quoted);
  } catch {
    return new Intl.ListFormat('en', { style: 'long', type }).format(quoted);
  }
}

/**
 * What a Text match asks of the last line, continuing "Only if the last
 * line", or null when it has no pattern:
 *
 * - plain only: reads "A", reads "A" or "B"
 * - one `!`: does not read "A"
 * - two `!`: reads neither "A" nor "B"
 * - three or more `!`: reads none of "A", "B", and "C"
 * - both: reads "A" or "B", but not "C"
 *
 * It says what the matcher does, never more. A `!` pattern no line can match
 * (a bare `!`) rules nothing out, so it is left out. A Text match that can
 * never run is quoted as stored ("reads "!""), a guard no line meets, rather
 * than dropped: with no mark the row would read as one that always runs.
 */
export function textMatchRule(finalLine: string | null, i18n: I18n): string | null {
  const { plain, negated: written } = parseTextMatch(finalLine);
  if (plain.length === 0 && written.length === 0) return null;
  if (!textMatchCanMatch(finalLine)) {
    return resolveText(i18n, TEXT_MATCH_RULES.reads, { patterns: joinPatterns(textMatchLines(finalLine), 'disjunction', i18n) });
  }
  const negated = written.filter(patternCanMatch);
  if (negated.length === 0) {
    return resolveText(i18n, TEXT_MATCH_RULES.reads, { patterns: joinPatterns(plain, 'disjunction', i18n) });
  }
  if (plain.length > 0) {
    return resolveText(i18n, TEXT_MATCH_RULES.readsButNot, {
      patterns: joinPatterns(plain, 'disjunction', i18n),
      excluded: joinPatterns(negated, 'disjunction', i18n),
    });
  }
  if (negated.length === 1) {
    return resolveText(i18n, TEXT_MATCH_RULES.doesNotRead, { pattern: joinPatterns(negated, 'disjunction', i18n) });
  }
  if (negated.length === 2) {
    const [first, second] = negated.map(quotePattern);
    return resolveText(i18n, TEXT_MATCH_RULES.readsNeither, { first, second });
  }
  return resolveText(i18n, TEXT_MATCH_RULES.readsNoneOf, { patterns: joinPatterns(negated, 'conjunction', i18n) });
}

/**
 * A row's Text match as one sentence, or null when it has none: "Only if the
 * last line reads "Verdict: Ready"." Each pattern is quoted whole and as
 * written, its wildcards included, since the exact text is the whole point.
 */
export function describeAutomationTextMatch(finalLine: string | null, i18n: I18n, source: TextMatchSource = 'agent'): string | null {
  const rule = textMatchRule(finalLine, i18n);
  if (rule === null) return null;
  return resolveText(i18n, source === 'user' ? GUARDS.userTextMatch : GUARDS.textMatch, { rule });
}

/**
 * A row's Frequency as one sentence, or null when it has none: "At most 3 times
 * until you move the task." The tooltip of the Frequency mark, whose visible
 * part is the bare count. "You" is the rule: the owner's move starts the count
 * over (a drag, the phone, or an agent asked to move it, a Command Terminal's
 * included), and the board's own moves do not, in either direction, except a
 * move out of Done, which starts it over whoever makes it
 * (`AutomationRunRepository.countRuns`).
 */
export function describeAutomationFrequency(maxRuns: number | null, i18n: I18n): string | null {
  return maxRuns === null ? null : resolveText(i18n, GUARDS.frequency, { maxRuns });
}

/**
 * A row's guards as one string, or null when it has none, read in the order
 * the rule runs: "Only if the review is clean. At most 3 times until you move the task."
 * A row holds one Condition kind, so a Text match stands in for the prose, on
 * a turn end only, as `describeAutomationMarks` reads it. Built from the
 * sentences above, so the wording lives in one place.
 */
export function describeAutomationGuards(guards: {
  trigger: AutomationTrigger;
  condition: string | null;
  final_line: string | null;
  text_match_source?: TextMatchSource;
  max_runs: number | null;
}, i18n: I18n): string | null {
  const textMatch = guards.trigger === 'turn_end'
    ? describeAutomationTextMatch(guards.final_line, i18n, guards.text_match_source ?? 'agent')
    : null;
  const condition = textMatch ?? describeAutomationCondition(guards.condition, i18n);
  const parts = [condition, describeAutomationFrequency(guards.max_runs, i18n)]
    .filter((part): part is string => part !== null);
  return parts.length > 0 ? parts.join(' ') : null;
}

/** Collapse to one line and cut at `max`, so a multi-line script stays a row. */
export function firstLine(text: string, max = 60): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= max) return collapsed;
  return `${collapsed.slice(0, max - 1).trimEnd()}...`;
}

/** The host of a URL, so a row does not print a signed webhook URL in full. */
export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    // A URL carrying an unsubstituted template variable is not parseable, and a
    // half-built draft renders through describeAutomation, so this must not throw.
    return firstLine(url, 40);
  }
}
