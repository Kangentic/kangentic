import { i18n } from '@lingui/core';
import { msg, plural } from '@lingui/core/runtime-macro';
import type { AgentAccountPlanCheckResult, AgentAccountSwitched, AgentAccountSwitchResult, AgentAccountsAllFull, AgentAccountsFollowing } from '../../shared/agent/agent-accounts';
import { agentDisplayName } from '../utils/agent-display-name';
import { formatDuration } from '../utils/format-session';
import { formatMonthDayTime } from './datetime';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The toast for a session that reached its usage limit, or whose account has no subscription the
 * provider takes (task #1278), and continues on another account. The title says which: a limit and
 * a lapsed plan no longer read the same.
 */
export function describeAccountSwitched(switched: AgentAccountSwitched, taskTitle: string | null): { title: string; message: string } {
  const accountName = switched.accountName ?? agentDisplayName(switched.agent);
  return {
    title: switched.reason === 'no-subscription'
      ? i18n._(msg({ message: 'No subscription', context: 'an account with no plan the agent can use' }))
      : i18n._(msg`Switched account`),
    message: taskTitle
      ? i18n._(msg`"${{ taskTitle }}" continues on ${{ accountName }}.`)
      : i18n._(msg`A session continues on ${{ accountName }}.`),
  };
}

/**
 * The toast for a task session whose account has no subscription and no other account can take
 * it (task #1278): it waits where it is until one can, the same account included once its plan is
 * back.
 */
export function describeAccountRefusedWaiting(taskTitle: string | null): { title: string; message: string } {
  return {
    title: i18n._(msg({ message: 'No subscription', context: 'an account with no plan the agent can use' })),
    message: taskTitle
      ? i18n._(msg`"${{ taskTitle }}" waits until an account can take it.`)
      : i18n._(msg`A session waits until an account can take it.`),
  };
}

/** Try again on an account found it still refused (task #1278). */
export function describePlanStillRefused(result: AgentAccountPlanCheckResult): { title: string; message: string } {
  const agentName = result.agent ? agentDisplayName(result.agent) : '';
  const accountName = result.accountName ?? agentName;
  return {
    title: i18n._(msg`Still no subscription`),
    message: agentName
      ? i18n._(msg`${{ agentName }} still refuses ${{ accountName }}.`)
      : i18n._(msg`The agent still refuses this account.`),
  };
}

/**
 * The toast for a Switch to. The row moving to the top is on screen; what it did to the agent's
 * running sessions happens on the board behind the panel, so the toast says that: how many
 * moved, how many could not be, or that new sessions start on the account when none was running.
 */
export function describeAccountSwitchResult(result: AgentAccountSwitchResult): { title: string; message: string; variant: 'success' | 'error' } {
  if (!result.ok) {
    // Main refuses an account that is gone, signed out, or at its limit (task #1247). A usage read
    // can mark it full between the row drawing Switch to and the click.
    return { title: i18n._(msg`Couldn't switch account`), message: i18n._(msg`That account can't take a session now.`), variant: 'error' };
  }
  const agentName = result.agent ? agentDisplayName(result.agent) : '';
  const accountName = result.accountName ?? agentName;
  const failed = result.failed;
  if (failed > 0) {
    return {
      title: i18n._(msg`Couldn't move every session`),
      // Not "stays on its account": a Command Terminal or workflow agent whose start failed after
      // its stop is ended or paused, with its conversation kept.
      message: i18n._(msg`${plural({ failed }, { one: '# running session could not move.', other: '# running sessions could not move.' })}`),
      variant: 'error',
    };
  }
  const moved = result.moved;
  // A session mid-tool, or with a draft, moves at its next safe point (task #1200).
  const pending = result.pending ?? 0;
  if (pending > 0) {
    return {
      title: i18n._(msg`Switched account`),
      message: moved > 0
        ? i18n._(msg`${plural({ moved }, { one: '# session moved', other: '# sessions moved' })} to ${{ accountName }}, ${{ pending }} more at the next pause.`)
        : i18n._(msg`${plural({ pending }, { one: '# working session moves', other: '# working sessions move' })} to ${{ accountName }} at the next pause.`),
      variant: 'success',
    };
  }
  return {
    title: i18n._(msg`Switched account`),
    message: moved > 0
      ? i18n._(msg`${plural({ moved }, { one: '# running session', other: '# running sessions' })} moved to ${{ accountName }}.`)
      : i18n._(msg`New ${{ agentName }} sessions start on ${{ accountName }}.`),
    variant: 'success',
  };
}

/**
 * The toast for Automatic order putting another account first (task #1200): the agent's running
 * sessions follow it, each at its next safe point. Which account a session runs on is not on its
 * card, so the move would otherwise go unseen. One per order change.
 */
export function describeAccountsFollowing(following: AgentAccountsFollowing): { title: string; message: string } {
  const agentName = agentDisplayName(following.agent);
  const accountName = following.accountName ?? agentName;
  return {
    title: i18n._(msg`Switching account`),
    message: i18n._(msg`Running ${{ agentName }} sessions move to ${{ accountName }}.`),
  };
}

/** The toast for an agent whose every account is at its limit: when its sessions continue. */
export function describeAccountsAllFull(allFull: AgentAccountsAllFull, nowMs: number): { title: string; message: string } {
  const agentName = agentDisplayName(allFull.agent);
  const title = i18n._(msg`All accounts at their limit`);
  const untilResetMs = allFull.resetsAt === null ? null : allFull.resetsAt * 1000 - nowMs;
  if (untilResetMs === null || untilResetMs <= 0) {
    return { title, message: i18n._(msg`${{ agentName }} sessions continue when the first account resets.`) };
  }
  if (untilResetMs < DAY_MS) {
    const duration = formatDuration(untilResetMs);
    return { title, message: i18n._(msg`${{ agentName }} sessions continue in ${{ duration }}, when the first account resets.`) };
  }
  const resetMoment = formatMonthDayTime((allFull.resetsAt ?? 0) * 1000);
  return { title, message: i18n._(msg`${{ agentName }} sessions continue ${{ resetMoment }}, when the first account resets.`) };
}
