import { judgeDeedReplies, type ReplyVerdict } from '../../../src/main/running-work-approval/judge-reply';
import type { ApprovalDeed } from '../../../src/main/running-work-approval/pending-asks';

/**
 * What a plain "Yes" to a tool's own question comes to, picked in a question
 * box and typed under a message. The judge matches the question's wording, so a
 * reworded one could never be approved, and a tool test that fakes the approval
 * would not notice.
 */
export function verdictsOfYes(deed: ApprovalDeed): ReplyVerdict[] {
  return [
    judgeDeedReplies([{ kind: 'answer', question: deed.question, shown: deed.question, text: 'Yes' }], deed),
    judgeDeedReplies([{ kind: 'message', shown: deed.question, text: 'yes' }], deed),
  ];
}
