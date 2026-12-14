import { AUTOMATION_MANIFEST } from '../../../../shared/automations/automation-manifest';
import type { AutomationConfig } from '../../../../shared/types';
import { describeAutomation } from '../../../../shared/automations/automation-describe';
import { englishI18n } from '../../../../shared/i18n/english';
import type { AutomationAdapter, PendingPrompt } from '../../shared/automation-adapter';

/**
 * Send message to agent. This is what the column's `auto_command` field used to
 * be: the migration moves every existing message into one of these, so the
 * setting did not disappear, it became a row you can reorder, switch off, and
 * put more than one of.
 *
 * It is the only stable type that `needs` the agent, which is what makes the
 * engine start the agent before the first row that needs it, and what makes the
 * picker show it disabled on a column whose "Start an agent here" is off.
 */
export const sendMessageAdapter: AutomationAdapter = {
  id: 'send_message',
  manifest: AUTOMATION_MANIFEST.send_message,

  // Delegated so the row sentence has ONE definition: the renderer draws it
  // on every row in Board setup and cannot import this file.
  describe(config: AutomationConfig): string {
    // The run log's line, which an agent reads: English.
    return describeAutomation('send_message', config, englishI18n);
  },

  /**
   * When this row is the one that starts the agent, the message is better as
   * the agent's opening prompt than as keystrokes typed at a CLI that has not
   * spoken yet. `deliverToAgent` is told whether the slot was taken, so the
   * message is never delivered twice.
   */
  pendingPrompt(config: AutomationConfig): PendingPrompt | undefined {
    const message = readMessage(config);
    return message ? { message, mode: config.mode ?? 'immediate' } : undefined;
  },

  async execute(config, context) {
    const message = readMessage(config);
    // A row with no message is not a failure. The picker adds an automation
    // before it has one, and a user can save a draft they came back to later.
    if (!message) return { detail: 'No message to send.' };

    const deliveryDetail = await context.deliverToAgent(message, config.mode ?? 'immediate', context.signal, context.runId);
    // A delivery that did something other than send says what: on exit, a move
    // that restarts the agent holds the message for its resume instead of
    // typing it into a session about to be cut off (kangentic.com #145).
    if (deliveryDetail) return { detail: deliveryDetail };
    // Two words, because the two triggers earn different ones and the run log is
    // where someone checks whether a message actually landed.
    //
    // On EXIT the engine awaits the burst, so this line is reached only once the
    // keystrokes have gone out; a burst that was cancelled or failed throws and
    // the row records that instead. "Delivered" is a fact there.
    //
    // On ENTER the promise resolves as soon as delivery is SCHEDULED. Awaiting
    // is not available: Phase 3 holds the task lock across the enter group, and
    // a deferred message waits for the agent's current turn to end, so awaiting
    // would hold that lock for up to the scheduler's own 120s. "Sent" is what is
    // true at that point, and saying "Delivered" cost this feature once already
    // - the exit path reported it in ONE millisecond while the agent received
    // nothing but the burst's leading Ctrl+U.
    //
    // On TURN END the group runs outside the task lock, so it awaits the burst
    // the way exit does, and "Delivered" is a fact there too.
    //
    // Neither word is "Confirmed". Only Claude implements a submission verifier,
    // so on every other agent even the exit case is unconfirmed, and the
    // scheduler reports that outcome on its own channel.
    return { detail: context.trigger === 'enter' ? 'Sent' : 'Delivered' };
  },
};

/** `command` is the legacy `send_command` key, read so a migrated row still runs. */
function readMessage(config: AutomationConfig): string {
  return (config.message ?? config.command ?? '').trim();
}
