import { useMemo } from 'react';
import { artifactAccountNameFor, useAccountsStore } from '../../stores/accounts-store';
import { artifactsSpanAccounts } from '../../../shared/artifacts/task-artifacts';
import type { TaskArtifact } from '../../../shared/types';

/**
 * The name each account of `artifacts` goes by (task #1248), for `listArtifacts`: the account as
 * Settings > Accounts names it, else the name a removed account had. The chip's menu, the actions
 * menu's flyout and the edit form all list through it, so the three agree.
 *
 * Undefined for links that do not span two accounts, which is nearly every task, so their lists
 * never read the accounts store. A task that does span them selects its own names as one string,
 * so an accounts list that names them the same (a usage refresh lists every card again) leaves
 * its card alone.
 */
export function useArtifactAccountNames(artifacts: readonly TaskArtifact[] | undefined): ((accountId: string) => string | null) | undefined {
  const accountIds = useMemo(
    () => (artifacts && artifactsSpanAccounts(artifacts) ? [...new Set(artifacts.flatMap((artifact) => (artifact.account_id ? [artifact.account_id] : [])))] : []),
    [artifacts],
  );
  const namesKey = useAccountsStore((state) => (accountIds.length === 0
    ? ''
    : JSON.stringify(accountIds.map((accountId) => artifactAccountNameFor(state.cards, state.removedNames, accountId)))));
  return useMemo(() => {
    if (accountIds.length === 0) return undefined;
    const names = JSON.parse(namesKey) as Array<string | null>;
    const nameById = new Map(accountIds.map((accountId, index) => [accountId, names[index] ?? null]));
    return (accountId: string) => nameById.get(accountId) ?? null;
  }, [accountIds, namesKey]);
}
