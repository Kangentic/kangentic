/**
 * One-time read of a design guide saved as one full copy (`artifacts.designGuide`, 0.73.0 and 0.73.1).
 *
 * A copy froze the default it was edited from, so no later default reached its owner. It becomes the
 * owner's changes (`artifacts.designGuideChanges`, #1510), read against the shipped default it is
 * closest to and not against today's: rules the default gained since would otherwise all read as rules
 * the owner dropped. They carry no time, because none was recorded.
 *
 * Changes already stored win over a copy beside them. Both are there only after a return to 0.73.x,
 * which edits its own copy and never sees the changes, so what was edited there is dropped.
 */
import { DEFAULT_DESIGN_GUIDE_RULES, type DesignGuideRule } from '../../shared/artifacts/design-guide';
import { guideChangesFromText, guideParagraphs, settledGuideChanges } from '../../shared/artifacts/design-guide-changes';
import type { DesignGuideChange } from '../../shared/types';
import { SHIPPED_DESIGN_GUIDES } from './shipped-design-guides';

/** The default a copy was edited from: the one it shares the most rules with, the newest on a tie. */
function closestDefault(paragraphs: readonly string[]): readonly DesignGuideRule[] {
  const inCopy = new Set(paragraphs);
  let closest: readonly DesignGuideRule[] = DEFAULT_DESIGN_GUIDE_RULES;
  let mostShared = -1;
  for (const rules of [DEFAULT_DESIGN_GUIDE_RULES, ...[...SHIPPED_DESIGN_GUIDES].reverse()]) {
    // Compared by share of the default, since a longer default has more rules to match.
    const shared = rules.filter((rule) => inCopy.has(rule.text)).length / rules.length;
    if (shared > mostShared) {
      closest = rules;
      mostShared = shared;
    }
  }
  return closest;
}

/** The owner's changes in a saved full copy. */
export function changesInSavedGuide(copy: string): DesignGuideChange[] {
  const editedFrom = closestDefault(guideParagraphs(copy));
  return settledGuideChanges(DEFAULT_DESIGN_GUIDE_RULES, guideChangesFromText(editedFrom, copy, [], null));
}

/**
 * Turn a saved copy into changes in `artifacts`, in place. Returns whether anything changed, so the
 * caller knows to persist the result.
 */
export function migrateLegacyDesignGuide(artifacts: Record<string, unknown>): boolean {
  if (!('designGuide' in artifacts)) return false;
  const copy = artifacts.designGuide;
  // A hand edit can leave something that is not a list there. It reads as no changes, so the copy is kept.
  if (typeof copy === 'string' && copy.trim() !== '' && !Array.isArray(artifacts.designGuideChanges)) {
    const changes = changesInSavedGuide(copy);
    if (changes.length > 0) artifacts.designGuideChanges = changes;
  }
  delete artifacts.designGuide;
  return true;
}
