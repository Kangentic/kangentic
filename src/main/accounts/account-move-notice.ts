/**
 * What an agent is told when Kangentic moves its session to another agent account (task #1248).
 * A moved session found out from failed publishes against an artifact it had made on the old
 * account, so every move says it: the mover's, the continuation's and the per-task switch's,
 * idle moves included for an agent that can be told as it starts.
 *
 * Agent text, so plain English (`i18n.md`). The full notice rides `sessionStartContext`, which
 * an adapter hands the model as the session starts with no turn of its own, and which lives only
 * in the session's own settings file. It names the account as Settings > Accounts does, which is
 * the name `kangentic_switch_account` takes to move back. For an agent that has no such channel,
 * the same notice with no account named goes in front of a prompt, so the notice itself puts no
 * email into a prompt a session row stores.
 */

/** The notice for a session moved to `accountName`, or to an account with no name. */
export function accountMoveNotice(accountName: string | null): string {
  const target = accountName ? `the agent account ${accountName}` : 'another agent account';
  return `Kangentic moved this session to ${target}. `
    + 'Artifacts, connectors and anything else made under the previous account cannot be reached from this session. '
    + 'If the work needs the previous account, call kangentic_switch_account to move back.';
}

/**
 * The notice put in front of a prompt, for an agent with no way to be told as it starts. It is
 * the full notice with no account named, so the two never drift apart.
 */
export const ACCOUNT_MOVE_PROMPT_NOTICE = accountMoveNotice(null);

/**
 * How a move tells `agent`'s session: `sessionStartContext` for an adapter that delivers it,
 * else the notice with no account named in front of `prompt` when there is one. An idle move of an agent with no
 * start channel sends nothing, since a prompt of its own would spend a turn.
 */
export function accountMoveDelivery(input: {
  deliversSessionStartContext: boolean;
  accountName: string | null;
  prompt: string | undefined;
}): { prompt: string | undefined; sessionStartContext?: string } {
  if (input.deliversSessionStartContext) {
    return { prompt: input.prompt, sessionStartContext: accountMoveNotice(input.accountName) };
  }
  if (!input.prompt) return { prompt: input.prompt };
  return { prompt: `${ACCOUNT_MOVE_PROMPT_NOTICE} ${input.prompt}` };
}
