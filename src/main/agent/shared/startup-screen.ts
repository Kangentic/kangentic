import { readableTerminalText } from '../../../shared/terminal/ansi-strip';
import { FINAL_OUTPUT_TAIL_CHARACTERS } from './user-setup-failure';
import type { AgentStartupScreen } from '../../../shared/types';

/** One screen a CLI draws before it starts and then waits on: its title, then words it draws after it, in order. */
export interface StartupScreenWords {
  screen: AgentStartupScreen;
  words: readonly string[];
}

/** Text with every space removed. */
function withoutSpaces(text: string): string {
  return text.replace(/\s+/g, '');
}

/** Whether every word appears in `text`, in order, at or after `startIndex`. */
function containsInOrder(text: string, words: readonly string[], startIndex: number): boolean {
  let searchFrom = startIndex;
  for (const word of words) {
    const foundIndex = text.indexOf(word, searchFrom);
    if (foundIndex === -1) return false;
    searchFrom = foundIndex + word.length;
  }
  return true;
}

/**
 * The newest of `screens` whose words all appear, in order, in the output's tail
 * (`AgentAdapter.namesStartupScreen`), or null.
 *
 * Read with the spaces removed. A TUI places words with column moves, which
 * `readableTerminalText` drops, and under ConPTY each row arrives as a move to its
 * column, so a row and the words on it run together either way, and so do the
 * rows a long sentence wraps onto. The order of the parts is what keeps a typed
 * prompt that quotes a title from matching.
 */
export function namedStartupScreen(finalOutput: string, screens: readonly StartupScreenWords[]): AgentStartupScreen | null {
  const text = withoutSpaces(readableTerminalText(finalOutput.slice(-FINAL_OUTPUT_TAIL_CHARACTERS)));
  let newest: { screen: AgentStartupScreen; titleIndex: number } | null = null;
  for (const { screen, words } of screens) {
    const [title, ...rest] = words.map(withoutSpaces);
    const titleIndex = text.lastIndexOf(title);
    if (titleIndex === -1 || !containsInOrder(text, rest, titleIndex + title.length)) continue;
    if (newest === null || titleIndex > newest.titleIndex) newest = { screen, titleIndex };
  }
  return newest?.screen ?? null;
}
