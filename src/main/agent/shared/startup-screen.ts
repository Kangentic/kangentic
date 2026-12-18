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
 *
 * Read in any case, as `screenEndsWithPrompt` is. Claude Code 2.1.352 draws both
 * its startup screens' footer as "enter to confirm · esc to cancel" where earlier
 * versions drew "Enter to confirm · Esc to cancel", and a case-exact read named
 * neither, so a Design agent stalled at the bypass warning reported `other`
 * (Sentry DESKTOP-2J on 0.73.1).
 */
export function namedStartupScreen(finalOutput: string, screens: readonly StartupScreenWords[]): AgentStartupScreen | null {
  const text = withoutSpaces(readableTerminalText(finalOutput.slice(-FINAL_OUTPUT_TAIL_CHARACTERS))).toLowerCase();
  let newest: { screen: AgentStartupScreen; titleIndex: number } | null = null;
  for (const { screen, words } of screens) {
    const [title, ...rest] = words.map((word) => withoutSpaces(word).toLowerCase());
    const titleIndex = text.lastIndexOf(title);
    if (titleIndex === -1 || !containsInOrder(text, rest, titleIndex + title.length)) continue;
    if (newest === null || titleIndex > newest.titleIndex) newest = { screen, titleIndex };
  }
  return newest?.screen ?? null;
}

/**
 * Whether `screen`, a terminal's serialized grid, ends with a prompt: its title,
 * then each of `words` in order, the last of them the last text on the screen
 * (`AgentAdapter.promptHoldingKeys`). Read with the spaces removed, as
 * `namedStartupScreen` does, so a narrow terminal's wraps do not matter, and in
 * any case, since a CLI draws one footer as "Enter to confirm" and the next as
 * "enter to confirm".
 *
 * The ending is what tells a prompt on screen from a conversation that quotes
 * one: a TUI draws its input box and status line under the conversation.
 */
export function screenEndsWithPrompt(screen: string, words: readonly string[]): boolean {
  const text = withoutSpaces(readableTerminalText(screen)).toLowerCase();
  const [title, ...rest] = words.map((word) => withoutSpaces(word).toLowerCase());
  const titleIndex = text.lastIndexOf(title);
  if (titleIndex === -1 || !containsInOrder(text, rest, titleIndex + title.length)) return false;
  return text.endsWith(rest.at(-1) ?? title);
}
