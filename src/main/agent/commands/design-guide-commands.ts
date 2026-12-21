/**
 * `kangentic_design_guide` (#1510): an agent keeps what the owner said about how designs are presented as a
 * rule in the design guide, on top of the default (`design-guide-changes.ts`).
 *
 * Only the owner's words make a rule. A Design agent, or a task's agent where no Design agent is set, names
 * the note the owner sent on its own task. A Command Terminal has no notes, so its conversation has to hold
 * a message they typed this turn (`design-guide-source.ts`). A note another agent relayed makes none.
 *
 * Every refusal says how to correct the call.
 */

import type { DesignGuideChange, LocalArtifact } from '../../../shared/types';
import { DEFAULT_DESIGN_GUIDE_RULES, GUIDE_RULE_SEPARATOR, type DesignGuideRule } from '../../../shared/artifacts/design-guide';
import { guideRulesInEffect, withGuideRule } from '../../../shared/artifacts/design-guide-changes';
import { RefusalError } from '../../../shared/error-reporting/refusal';
import { DESIGN_GUIDE_TOOL } from '../../artifacts/design-roles';
import { noteIdOf } from '../../artifacts/design-note-id';
import { answering, storeOf, taskOf } from './artifact-commands';
import type { CommandContext, CommandResponse } from './types';

/** One rule, in characters. Longer is a design brief, not a rule. */
export const MAX_GUIDE_RULE_CHARS = 1_200;
/** All the owner's changes together, in characters. The default's own length never counts. */
export const MAX_GUIDE_CHANGES_CHARS = 12_000;
/** The toast's one line. */
export const MAX_GUIDE_SUMMARY_CHARS = 60;

/** How many words name a rule when a refusal lists them. */
const OPENING_WORDS = 8;

type GuideAction = 'add' | 'replace' | 'drop';

function isGuideAction(value: unknown): value is GuideAction {
  return value === 'add' || value === 'replace' || value === 'drop';
}

const oneLine = (value: unknown): string => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '');
const compared = (text: string): string => oneLine(text).toLowerCase();

function openingWords(text: string): string {
  const words = oneLine(text).split(' ');
  return words.length > OPENING_WORDS ? `${words.slice(0, OPENING_WORDS).join(' ')}...` : words.join(' ');
}

/** The rule as it is kept: one paragraph on one line. */
function checkedRule(value: unknown): string {
  const given = typeof value === 'string' ? value.replace(/\r\n?/g, '\n').trim() : '';
  if (given === '') throw new RefusalError('Pass rule. It is the whole rule, written so an agent that never saw the note can follow it.');
  if (/\n[ \t]*\n/.test(given)) throw new RefusalError('A rule is one paragraph. Take the blank line out, or add each paragraph in a call of its own.');
  if (/<\/?design_guide\b/i.test(given)) throw new RefusalError('A rule cannot hold a <design_guide> tag, because the guide is sent to agents inside one. Write the rule without it.');
  const rule = oneLine(given);
  if (rule.length > MAX_GUIDE_RULE_CHARS) {
    throw new RefusalError(`That rule is ${rule.length} characters, and one holds at most ${MAX_GUIDE_RULE_CHARS}. Shorten it. To change part of a longer default rule, add a short rule that says what differs.`);
  }
  return rule;
}

/** The one rule whose opening words `target` is. */
function targetRule(rules: readonly DesignGuideRule[], value: unknown): DesignGuideRule {
  const target = compared(oneLine(value));
  if (target === '') throw new RefusalError(`Pass target, the opening words of the rule to change. ${DESIGN_GUIDE_TOOL} with action "read" prints the rules.`);
  const matches = rules.filter((rule) => compared(rule.text).startsWith(target));
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    throw new RefusalError(`${matches.length} rules start with those words. Pass more of the one you mean:\n${matches.map((rule) => `- ${oneLine(rule.text).slice(0, target.length + 60)}`).join('\n')}`);
  }
  throw new RefusalError(`No rule in the guide starts with those words. The rules start:\n${rules.map((rule) => `- ${openingWords(rule.text)}`).join('\n')}`);
}

const changesLength = (changes: readonly DesignGuideChange[]): number => changes.reduce((total, change) => total + (change.text?.length ?? 0), 0);

/** The changes after one call, or a refusal. `current` is read and written in one step by the caller. */
export function changedGuide(
  current: readonly DesignGuideChange[],
  call: { action: GuideAction; rule: unknown; target: unknown },
  at: string,
): DesignGuideChange[] {
  const rules = guideRulesInEffect(DEFAULT_DESIGN_GUIDE_RULES, current);
  const target = call.action === 'add' ? null : targetRule(rules, call.target);
  const text = call.action === 'drop' ? null : checkedRule(call.rule);
  if (text !== null) {
    // The rule being replaced is compared as written, so its case can be corrected.
    const same = rules.some((rule) => (rule.key === target?.key ? rule.text === text : compared(rule.text) === compared(text)));
    if (same) throw new RefusalError('The guide already says exactly that, so there is nothing to change. Follow the rule.');
  }
  const next = withGuideRule(DEFAULT_DESIGN_GUIDE_RULES, current, target?.key ?? null, text, at);
  const length = changesLength(next);
  // A change that adds nothing always goes through, so a guide past the limit can be brought back under it.
  if (length > MAX_GUIDE_CHANGES_CHARS && length > changesLength(current)) {
    throw new RefusalError(`The owner's changes to the guide would hold ${length} characters, and they hold at most ${MAX_GUIDE_CHANGES_CHARS}. First merge two rules with action "replace" and drop the other, or drop one the guide no longer needs.`);
  }
  return next;
}

type NoteSource = 'owner' | 'relayed' | 'unknown' | 'missing';

/** Who sent the note `noteId` names, from every note the task's artifacts keep. */
function noteSource(artifacts: readonly LocalArtifact[], noteId: string): NoteSource {
  let found: NoteSource = 'missing';
  for (const artifact of artifacts) {
    const recorded = [
      { notes: artifact.pendingPrompt, from: artifact.pendingPromptFrom, unknown: artifact.pendingPromptFromUnknown },
      ...artifact.versions.map((version) => ({ notes: version.prompt, from: version.promptFrom, unknown: version.promptFromUnknown })),
    ];
    for (const { notes, from, unknown } of recorded) {
      for (const [index, text] of (notes ?? []).entries()) {
        if (noteIdOf(artifact.id, text) !== noteId) continue;
        if (unknown) {
          found = 'unknown';
        } else if (from?.[index] === 'task_agent') {
          found = 'relayed';
        } else {
          // The owner may have sent words an agent also relayed.
          return 'owner';
        }
      }
    }
  }
  return found;
}

const SEND_IT_THERE = 'Ask the owner to send it as a note on the design in the task\'s Artifacts view.';

/** Why this caller may not change the guide with this note, or null when it may. */
async function noteRefusal(params: Record<string, unknown>, context: CommandContext): Promise<CommandResponse | null> {
  const refused = (error: string): CommandResponse => ({ success: false, error });
  if (context.designRole === 'task_agent') {
    return refused(`Only this task's Design agent makes rules from the owner's notes, and a note you relay makes none. ${SEND_IT_THERE}`);
  }
  if (!context.callerTaskId) {
    return refused('A rule comes from the owner, in a note they sent on a design or a message they typed in a Kangentic Command Terminal. This session has neither. Ask the owner to add it from one of those.');
  }
  const noteId = oneLine(params.noteId);
  if (noteId === '') {
    return refused(`Pass noteId, the id of the owner's note this rule comes from. The message that brought the notes names each one. If no note says it, there is no rule to add yet. ${SEND_IT_THERE}`);
  }
  // Its own task, whatever it asks: a note on another task was not sent to this agent.
  const resolved = taskOf({}, context);
  if ('success' in resolved) return resolved;
  const source = noteSource(await storeOf(context).list(resolved.task.id), noteId);
  if (source === 'owner') return null;
  if (source === 'relayed') return refused(`The task's agent relayed that note, and only a note the owner sent makes a rule. ${SEND_IT_THERE}`);
  if (source === 'unknown') return refused(`The record of who sent that note is damaged, so it cannot make a rule. ${SEND_IT_THERE}`);
  return refused(`No note ${noteId} on task #${resolved.task.display_id}. Pass the id as the message that brought the notes gives it.`);
}

const DONE: Record<GuideAction, string> = {
  add: 'The design guide has the new rule.',
  replace: 'The design guide has the rule as you wrote it.',
  drop: 'The rule is out of the design guide.',
};

export async function handleDesignGuide(params: Record<string, unknown>, context: CommandContext): Promise<CommandResponse> {
  const { designGuide } = context;
  if (!designGuide) return { success: false, error: 'This connection cannot reach the design guide.' };
  const { action } = params;
  if (action === 'read') {
    const rules = guideRulesInEffect(DEFAULT_DESIGN_GUIDE_RULES, designGuide.changes());
    return { success: true, message: `The design guide in effect, one rule per paragraph:\n\n${rules.map((rule) => rule.text).join(GUIDE_RULE_SEPARATOR)}` };
  }
  if (!isGuideAction(action)) return { success: false, error: 'Pass action: "read", "add", "replace" or "drop".' };
  const summary = oneLine(params.summary);
  if (summary === '' || summary.length > MAX_GUIDE_SUMMARY_CHARS) {
    return { success: false, error: `Pass summary, what the change says in one line of at most ${MAX_GUIDE_SUMMARY_CHARS} characters${summary === '' ? '' : ` (yours is ${summary.length})`}. The owner reads it in a notification.` };
  }

  return answering(context, async () => {
    const source = context.callerSessionId ? await designGuide.sourceOf(context.callerSessionId) : 'not_terminal';
    if (source === 'not_owner') {
      return { success: false, error: 'The owner typed nothing in this turn, and a rule comes only from what they say. Ask them, and add the rule once they answer.' };
    }
    if (source === 'unreadable') {
      return { success: false, error: 'Kangentic cannot read this conversation, so it cannot tell that the owner asked for this. Ask them to add the rule in Settings, Artifacts, Design guide.' };
    }
    if (source === 'not_terminal') {
      const refusal = await noteRefusal(params, context);
      if (refusal) return refusal;
    }
    let persisted: boolean;
    try {
      persisted = designGuide.save(summary, (current) => changedGuide(current, { action, rule: params.rule, target: params.target }, new Date().toISOString()));
    } catch (error) {
      if (error instanceof RefusalError) return { success: false, error: error.message };
      throw error;
    }
    console.log(`[DESIGN-GUIDE] ${action} by session ${(context.callerSessionId ?? 'none').slice(0, 8)}`);
    const kept = persisted ? '' : ' Kangentic could not write its settings file, so the change is lost when it restarts. Tell the owner.';
    return {
      success: true,
      message: `${DONE[action]}${kept} The owner has been shown it and can undo it. New conversations get the changed guide. Yours keeps the one it has, so follow this change yourself from here.`,
      routing: 'own',
    };
  });
}
