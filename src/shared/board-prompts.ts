export const BUILT_IN_BOARD_PROMPT_ID = 'built-in-plan-workflow';
export const DEFAULT_BOARD_PROMPT_ICON = 'message-square-text';

export type BoardPromptPin = 'off' | 'icon' | 'label';

type BoardPromptPresentation = { icon: string; pin: BoardPromptPin };

export interface BoardPrompt extends BoardPromptPresentation {
  id: string;
  name: string;
  body: string;
}

/** Only presentation is stored for the built-in prompt. */
export interface BoardPromptLibrary {
  custom: BoardPrompt[];
  builtIn?: BoardPromptPresentation;
}

const BUILT_IN_BOARD_PROMPT: BoardPrompt = {
  id: BUILT_IN_BOARD_PROMPT_ID,
  name: 'Plan a workflow',
  body: `Help me plan a workflow for this Kangentic project. First ask what I want to deliver, then clarify the outcome and any requirements.

Discover the Kangentic tools and inspect this project's columns and relevant existing cards. Propose the fewest tasks that can deliver the goal. Explain each task's route, acceptance criteria and any dependencies that require another task to finish first. Let independent work run in parallel.

Show me the proposed workflow and wait for my approval before saving it. Once I approve, use kangentic_save_workflow in this project to save a new draft. Tell me where to find it in Workflows. Leave starting the workflow to me. If the workflow tools are unavailable or the save fails, show me the plan and say it stayed in this conversation.`,
  icon: 'workflow',
  pin: 'off',
};

const IDENTIFIER = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

export function isValidBoardPromptContent(name: unknown, body: unknown): name is string {
  // Newlines and tabs belong in the prompt body, but other terminal controls do not.
  return typeof name === 'string' && name.trim().length > 0 && !/[\x00-\x1f\x7f]/.test(name)
    && typeof body === 'string' && body.trim().length > 0 && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(body);
}

function presentation(value: Record<string, unknown>, defaultIcon: string): BoardPromptPresentation {
  return {
    icon: typeof value.icon === 'string' && IDENTIFIER.test(value.icon) ? value.icon : defaultIcon,
    pin: value.pin === 'icon' || value.pin === 'label' ? value.pin : 'off',
  };
}

function customPrompt(value: unknown): BoardPrompt | null {
  const prompt = record(value);
  const { id, name, body } = prompt;
  if (typeof id !== 'string' || !IDENTIFIER.test(id) || id === BUILT_IN_BOARD_PROMPT_ID
    || typeof body !== 'string' || !isValidBoardPromptContent(name, body)) return null;
  return { id, name: name.trim(), body, ...presentation(prompt, DEFAULT_BOARD_PROMPT_ICON) };
}

export function normalizeBoardPromptLibrary(value: unknown): BoardPromptLibrary {
  const saved = record(value);
  const custom: BoardPrompt[] = [];
  const seen = new Set<string>();
  if (Array.isArray(saved.custom)) {
    for (const item of saved.custom) {
      const prompt = customPrompt(item);
      if (!prompt || seen.has(prompt.id)) continue;
      seen.add(prompt.id);
      custom.push(prompt);
    }
  }
  return saved.builtIn === undefined
    ? { custom }
    : { custom, builtIn: presentation(record(saved.builtIn), BUILT_IN_BOARD_PROMPT.icon) };
}

export function resolveBoardPrompts(value: unknown): BoardPrompt[] {
  const library = normalizeBoardPromptLibrary(value);
  return [{ ...BUILT_IN_BOARD_PROMPT, ...library.builtIn }, ...library.custom];
}

export type BoardPromptChange =
  | { kind: 'create' | 'update'; prompt: BoardPrompt }
  | { kind: 'delete'; id: string };

/** Apply one edit to the current library. Refuse stale edits rather than recreating deleted items. */
export function applyBoardPromptChange(value: unknown, change: BoardPromptChange): BoardPromptLibrary | null {
  const library = normalizeBoardPromptLibrary(value);
  if (change.kind === 'delete') {
    if (!library.custom.some(({ id }) => id === change.id)) return null;
    return { ...library, custom: library.custom.filter(({ id }) => id !== change.id) };
  }
  if (change.kind === 'update' && change.prompt.id === BUILT_IN_BOARD_PROMPT_ID) {
    return { ...library, builtIn: presentation(record(change.prompt), BUILT_IN_BOARD_PROMPT.icon) };
  }
  const prompt = customPrompt(change.prompt);
  if (!prompt) return null;
  const exists = library.custom.some(({ id }) => id === prompt.id);
  if (change.kind === 'create') {
    return exists ? null : { ...library, custom: [...library.custom, prompt] };
  }
  return exists ? { ...library, custom: library.custom.map((item) => item.id === prompt.id ? prompt : item) } : null;
}
