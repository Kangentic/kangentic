import { BOARD_PROMPT_NAME_MAX_CHARS } from '../../../../shared/board/board-prompts';

/**
 * A name not yet taken: "Name copy", then "Name copy 2" and on. The base is cut
 * so the whole name stays within the name limit, or the copy could never be saved.
 */
export function copyName(base: string, taken: readonly string[], suffix: string): string {
  const used = new Set(taken.map((name) => name.trim().toLocaleLowerCase()));
  const fit = (tail: string): string => `${base.slice(0, Math.max(0, BOARD_PROMPT_NAME_MAX_CHARS - tail.length)).trimEnd()}${tail}`;
  const first = fit(` ${suffix}`);
  if (!used.has(first.toLocaleLowerCase())) return first;
  for (let number = 2; ; number += 1) {
    const candidate = fit(` ${suffix} ${number}`);
    if (!used.has(candidate.toLocaleLowerCase())) return candidate;
  }
}
