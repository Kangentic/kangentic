/**
 * The icon names a saved prompt may carry: every icon the installed lucide-react
 * draws, from the committed `icon-names.json` (`scripts/generate-icon-names.mjs`).
 * An agent's prompt tools check an icon here, and an unknown one is refused with
 * the closest names, so the agent can pick again in one more call.
 */

import iconNameList from '../../shared/icon-names.json';

const ICON_NAMES: ReadonlySet<string> = new Set(iconNameList);

/**
 * The longest icon name an agent may send. Lucide's longest is under 40, and the
 * closest-name search runs an edit distance against every name, so a longer
 * input is refused before that search runs on main's thread.
 */
export const ICON_NAME_MAX_CHARS = 64;

export function isKnownIconName(name: string): boolean {
  return ICON_NAMES.has(name);
}

function editDistance(left: string, right: string): number {
  let previousRow = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let leftIndex = 1; leftIndex <= left.length; leftIndex++) {
    const currentRow = [leftIndex];
    for (let rightIndex = 1; rightIndex <= right.length; rightIndex++) {
      const substitution = previousRow[rightIndex - 1] + (left[leftIndex - 1] === right[rightIndex - 1] ? 0 : 1);
      currentRow.push(Math.min(previousRow[rightIndex] + 1, currentRow[rightIndex - 1] + 1, substitution));
    }
    previousRow = currentRow;
  }
  return previousRow[right.length];
}

/**
 * Up to `limit` known names nearest to `name`. A name that contains the query,
 * or the query's words, ranks first ("rocket" finds "rocket"; "notebook pen"
 * finds "notebook-pen"), then the rest by edit distance.
 */
export function closestIconNames(name: string, limit = 5): string[] {
  const query = name.trim().toLowerCase().replace(/[\s_]+/g, '-');
  const words = query.split('-').filter((word) => word.length > 1);
  const scored = iconNameList.map((candidate) => {
    const wordHits = words.filter((word) => candidate.includes(word)).length;
    const contains = query.length > 1 && candidate.includes(query);
    // Lower is better: containment and shared words pull a name ahead of raw distance.
    const score = editDistance(query, candidate) - (contains ? 100 : 0) - wordHits * 10;
    return { candidate, score };
  });
  scored.sort((left, right) => left.score - right.score || left.candidate.length - right.candidate.length);
  return scored.slice(0, limit).map(({ candidate }) => candidate);
}
