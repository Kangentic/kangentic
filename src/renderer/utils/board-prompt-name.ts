import { msg } from '@lingui/core/runtime-macro';
import { BUILT_IN_BOARD_PROMPT_ID, type BoardPrompt } from '../../shared/board-prompts';
import { translateText } from '../i18n/translate';

const builtInName = msg`Plan a workflow`;

export function boardPromptName(prompt: BoardPrompt): string {
  return prompt.id === BUILT_IN_BOARD_PROMPT_ID ? translateText(builtInName) : prompt.name;
}
