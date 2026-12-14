import {
  BOARD_PROMPT_IDENTIFIER, DEFAULT_BOARD_PROMPT_ICON, PROMPT_STARTER_IDS, asRecord, isValidBoardPromptBody,
  isValidBoardPromptContent, isValidBoardPromptIcon, isValidBoardPromptName, type BoardPromptEntry,
} from './board-prompts';

/**
 * Prompts saved before #1403, in this computer's project settings
 * (`.kangentic/config.json`, `boardPrompts`). They are read as the user's
 * Personal prompts until the next prompt edit moves them into
 * `kangentic.local.json` and clears this key. Nothing writes this shape again.
 */
export interface LegacyBoardPrompt {
  id: string;
  name: string;
  body: string;
  icon: string;
}

export interface LegacyBoardPromptLibrary {
  custom: LegacyBoardPrompt[];
  /** What the user changed on the old built-in, Plan a workflow. */
  builtIn?: { icon?: string; name?: string; body?: string };
  order?: string[];
}

const LEGACY_BUILT_IN_ID = 'built-in-plan-workflow';
const LEGACY_BUILT_IN_NAME = 'Plan a workflow';
const LEGACY_BUILT_IN_ICON = 'workflow';
const LEGACY_BUILT_IN_BODY = `Help me plan a workflow for this Kangentic project. First ask what I want to deliver, then clarify the outcome and any requirements.

Discover the Kangentic tools and inspect this project's columns and relevant existing cards. Propose the fewest tasks that can deliver the goal. Explain each task's route, acceptance criteria and any dependencies that require another task to finish first. Let independent work run in parallel.

Show me the proposed workflow and wait for my approval before saving it. Once I approve, use kangentic_save_workflow in this project to save a new draft. Tell me where to find it in Workflows. Leave starting the workflow to me. If the workflow tools are unavailable or the save fails, show me the plan and say it stayed in this conversation.`;

/** The saved library, cleaned: invalid prompts dropped and a duplicate id kept once. */
export function normalizeLegacyBoardPromptLibrary(value: unknown): LegacyBoardPromptLibrary {
  const saved = asRecord(value);
  const custom: LegacyBoardPrompt[] = [];
  const seen = new Set<string>();
  if (Array.isArray(saved.custom)) {
    for (const item of saved.custom) {
      const prompt = asRecord(item);
      const { id, name, body } = prompt;
      if (typeof id !== 'string' || !BOARD_PROMPT_IDENTIFIER.test(id) || id === LEGACY_BUILT_IN_ID || seen.has(id)
        || typeof name !== 'string' || typeof body !== 'string' || !isValidBoardPromptContent(name, body)) continue;
      seen.add(id);
      custom.push({ id, name: name.trim(), body, icon: isValidBoardPromptIcon(prompt.icon) ? prompt.icon : DEFAULT_BOARD_PROMPT_ICON });
    }
  }
  const library: LegacyBoardPromptLibrary = { custom };
  const builtIn = asRecord(saved.builtIn);
  const customization: NonNullable<LegacyBoardPromptLibrary['builtIn']> = {};
  if (isValidBoardPromptIcon(builtIn.icon) && builtIn.icon !== LEGACY_BUILT_IN_ICON) customization.icon = builtIn.icon;
  if (typeof builtIn.name === 'string' && isValidBoardPromptName(builtIn.name) && builtIn.name.trim() !== LEGACY_BUILT_IN_NAME) {
    customization.name = builtIn.name.trim();
  }
  if (typeof builtIn.body === 'string' && isValidBoardPromptBody(builtIn.body) && builtIn.body !== LEGACY_BUILT_IN_BODY) {
    customization.body = builtIn.body;
  }
  if (Object.keys(customization).length > 0) library.builtIn = customization;
  if (Array.isArray(saved.order)) {
    const known = new Set([LEGACY_BUILT_IN_ID, ...seen]);
    const order = saved.order.filter((id, index, all): id is string =>
      typeof id === 'string' && known.has(id) && all.indexOf(id) === index);
    if (order.length > 0) library.order = order;
  }
  return library;
}

/**
 * The Personal prompt list a legacy library becomes, or null when it holds
 * nothing the user wrote. Each saved prompt keeps its words and its place; a
 * customized Plan a workflow becomes a prompt of their own with the default
 * text filled in for what they left alone. A project that had prompts starts
 * from them rather than from the starters, so the starters are listed removed
 * (Presets puts any of them back).
 */
export function legacyLibraryToEntries(value: unknown): BoardPromptEntry[] | null {
  const library = normalizeLegacyBoardPromptLibrary(value);
  if (library.custom.length === 0 && !library.builtIn) return null;
  const prompts = new Map<string, BoardPromptEntry>();
  for (const prompt of library.custom) {
    prompts.set(prompt.id, { id: prompt.id, name: prompt.name, icon: prompt.icon, message: prompt.body });
  }
  if (library.builtIn) {
    // A saved prompt of the user's own may already hold the id; two entries with
    // one id would leave only the first, and the customized one would be lost.
    let id = 'plan-a-workflow';
    for (let suffix = 2; prompts.has(id); suffix++) id = `plan-a-workflow-${suffix}`;
    prompts.set(LEGACY_BUILT_IN_ID, {
      id,
      name: library.builtIn.name ?? LEGACY_BUILT_IN_NAME,
      icon: library.builtIn.icon ?? LEGACY_BUILT_IN_ICON,
      message: library.builtIn.body ?? LEGACY_BUILT_IN_BODY,
    });
  }
  const order = library.order ?? [];
  const ordered = [
    ...order.flatMap((id) => prompts.has(id) ? [prompts.get(id)!] : []),
    ...[...prompts.entries()].filter(([id]) => !order.includes(id)).map(([, entry]) => entry),
  ];
  return [...ordered, ...PROMPT_STARTER_IDS.map((starter): BoardPromptEntry => ({ starter, removed: true }))];
}
