import { useMemo } from 'react';
import { useLabelUsage } from './useLabelUsage';

/**
 * Every label the open project knows, sorted alphabetically, for label
 * autocomplete suggestions. What counts as known is `useLabelUsage`'s.
 */
export function useAllExistingLabels(): string[] {
  const labelUsage = useLabelUsage();
  return useMemo(() => [...labelUsage.keys()].sort(), [labelUsage]);
}
