import { msg } from '@lingui/core/runtime-macro';
import { isBuiltInBoardPromptNameDefault, type BoardPrompt } from '../../shared/board/board-prompts';
import { translateText } from '../i18n/translate';

const builtInName = msg`Plan a workflow`;

/** A prompt's name as the UI shows it: the built-in one translated until the user renames it. */
export function boardPromptName(prompt: BoardPrompt): string {
  return isBuiltInBoardPromptNameDefault(prompt) ? translateText(builtInName) : prompt.name;
}
