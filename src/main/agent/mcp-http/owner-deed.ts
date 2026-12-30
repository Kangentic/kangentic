import { resolveDeedApproval, type ApprovalDeed } from '../../running-work-approval/owner-approval';
import type { IpcContext } from '../../ipc/ipc-context';
import { RefusalError } from '../../../shared/error-reporting/refusal';

export const IN_THE_LEFT_PANEL = 'Tell them they can do it in Kangentic\'s left panel.';

/**
 * Do something only the user may decide, such as deleting a board, once their
 * yes is in the conversation the call came from (`running-work-approval/`).
 * Until then it changes nothing and the refusal tells the agent what to ask.
 *
 * `describe` reads what would happen now, and throws a refusal when it may not
 * happen at all. It runs again after the yes, since reading the answer takes
 * seconds: what would go then has to be what the user was told about, or they
 * are asked again.
 *
 * `otherwise` is what a caller whose user cannot be asked tells them instead.
 */
export async function withOwnersYes<Deed extends ApprovalDeed, Result>(
  context: Pick<IpcContext, 'sessionManager'>,
  callerSessionId: string | null,
  otherwise: string,
  describe: () => Promise<Deed>,
  act: (deed: Deed) => Promise<Result>,
): Promise<Result> {
  const deed = await describe();
  await requireOwnersYes(context, callerSessionId, otherwise, deed);
  const now = await describe();
  // The yes was used by the first ask, so this one always refuses, with the new question.
  if (now.key !== deed.key) await requireOwnersYes(context, callerSessionId, otherwise, now);
  return act(now);
}

async function requireOwnersYes(
  context: Pick<IpcContext, 'sessionManager'>,
  callerSessionId: string | null,
  otherwise: string,
  deed: ApprovalDeed,
): Promise<void> {
  const approval = callerSessionId
    ? await resolveDeedApproval(context.sessionManager, callerSessionId, deed)
    : { kind: 'refused' as const };
  if (approval.kind === 'approved') return;
  if (approval.kind === 'unapproved') throw new RefusalError(approval.reply);
  throw new RefusalError(
    'Nothing has changed. Only the user can decide this, and Kangentic cannot read their answer from this session. '
    + `${otherwise} Do not retry this or work around it.`,
  );
}
