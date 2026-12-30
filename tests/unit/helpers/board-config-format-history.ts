/**
 * What `kangentic.json` looks like at each file format version: the sorted
 * signature (`path:jsonType`, array indices collapsed) of a maximal board the
 * serializer writes. `tests/unit/board-config-format-version.test.ts` holds the
 * serializer to the entry for `CURRENT_VERSION`.
 *
 * When the serializer's output changes shape, an older build reading the new
 * file cannot read all of it, and would write it back without what it could
 * not read. So the change bumps `CURRENT_VERSION` and records a NEW entry here.
 * Never edit an entry that has shipped: a build that reads that version is out
 * there, and the entry is what it reads.
 *
 * Version 1 was recorded on 2026-11-16 from the format that `688e12f1b` wrote:
 * the nested `condition`, the long form of `condition.text` (#1078), and no
 * `finalLine`.
 */
const VERSION_1_SIGNATURE: readonly string[] = [
    '_modifiedBy:string',
    'columns[].agentOverride:string',
    'columns[].archived:boolean',
    'columns[].autoSpawn:boolean',
    'columns[].automations.onEnter[].body:string',
    'columns[].automations.onEnter[].headers.{key}:string',
    'columns[].automations.onEnter[].message:string',
    'columns[].automations.onEnter[].method:string',
    'columns[].automations.onEnter[].mode:string',
    'columns[].automations.onEnter[].name:string',
    'columns[].automations.onEnter[].promptTemplate:string',
    'columns[].automations.onEnter[].script:string',
    'columns[].automations.onEnter[].timeoutMinutes:number',
    'columns[].automations.onEnter[].title:string',
    'columns[].automations.onEnter[].type:string',
    'columns[].automations.onEnter[].url:string',
    'columns[].automations.onExit[].body:string',
    'columns[].automations.onExit[].headers.{key}:string',
    'columns[].automations.onExit[].message:string',
    'columns[].automations.onExit[].method:string',
    'columns[].automations.onExit[].mode:string',
    'columns[].automations.onExit[].name:string',
    'columns[].automations.onExit[].promptTemplate:string',
    'columns[].automations.onExit[].script:string',
    'columns[].automations.onExit[].timeoutMinutes:number',
    'columns[].automations.onExit[].title:string',
    'columns[].automations.onExit[].type:string',
    'columns[].automations.onExit[].url:string',
    'columns[].automations.onTurnEnd[].body:string',
    'columns[].automations.onTurnEnd[].condition.agent:string',
    'columns[].automations.onTurnEnd[].condition.text.from:string',
    'columns[].automations.onTurnEnd[].condition.text.patterns:string',
    'columns[].automations.onTurnEnd[].condition.text.patterns[]:string',
    'columns[].automations.onTurnEnd[].condition.text:string',
    'columns[].automations.onTurnEnd[].condition.text[]:string',
    'columns[].automations.onTurnEnd[].enabled:boolean',
    'columns[].automations.onTurnEnd[].headers.{key}:string',
    'columns[].automations.onTurnEnd[].maxRuns:number',
    'columns[].automations.onTurnEnd[].message:string',
    'columns[].automations.onTurnEnd[].method:string',
    'columns[].automations.onTurnEnd[].mode:string',
    'columns[].automations.onTurnEnd[].name:string',
    'columns[].automations.onTurnEnd[].promptTemplate:string',
    'columns[].automations.onTurnEnd[].script:string',
    'columns[].automations.onTurnEnd[].targetColumn:string',
    'columns[].automations.onTurnEnd[].timeoutMinutes:number',
    'columns[].automations.onTurnEnd[].title:string',
    'columns[].automations.onTurnEnd[].type:string',
    'columns[].automations.onTurnEnd[].url:string',
    'columns[].color:string',
    'columns[].description:string',
    'columns[].effortOverride:string',
    'columns[].handoffContext:boolean',
    'columns[].icon:string',
    'columns[].id:string',
    'columns[].maxAgents:number',
    'columns[].modelOverride:string',
    'columns[].name:string',
    'columns[].permissionMode:string',
    'columns[].planApproval:string',
    'columns[].planExitTarget:string',
    'columns[].role:string',
    'columns[].sessionSpawnStrategy:string',
    'columns[].sessionTarget:string',
    'defaultBaseBranch:string',
    'profiles[].columns.{key}.agentOverride:string',
    'profiles[].columns.{key}.autoCommand:string',
    'profiles[].columns.{key}.autoCommandMode:string',
    'profiles[].columns.{key}.autoSpawn:boolean',
    'profiles[].columns.{key}.effortOverride:string',
    'profiles[].columns.{key}.handoffContext:boolean',
    'profiles[].columns.{key}.modelOverride:string',
    'profiles[].columns.{key}.permissionMode:string',
    'profiles[].columns.{key}.planExitTarget:string',
    'profiles[].columns.{key}.sessionSpawnStrategy:string',
    'profiles[].columns.{key}.sessionTarget:string',
    'profiles[].description:string',
    'profiles[].id:string',
    'profiles[].name:string',
    'shortcuts[].command:string',
    'shortcuts[].display:string',
    'shortcuts[].icon:string',
    'shortcuts[].id:string',
    'shortcuts[].label:string',
    'stopScript:string',
    'version:number',
];

/**
 * Version 2 was recorded on 2026-11-20 for #872: a row's `filter` (Task lines,
 * by priority level name and label), and a `condition` that holds both `text`
 * and `agent`. The only new shape lines are the two filter lists, since both
 * condition kinds were already in version 1's signature on their own.
 */
const VERSION_2_SIGNATURE: readonly string[] = [
  ...VERSION_1_SIGNATURE,
  'columns[].automations.onTurnEnd[].filter.labels[]:string',
  'columns[].automations.onTurnEnd[].filter.priorities[]:string',
].sort();

/**
 * Version 3 was recorded on 2026-11-29 for #965: a column's `automations` gains
 * `firstMessage`, the built-in "Send first message" row, written only where it
 * differs from the default (`enabled` only as false, `message` only when
 * reworded).
 */
const VERSION_3_SIGNATURE: readonly string[] = [
  ...VERSION_2_SIGNATURE,
  'columns[].automations.firstMessage.enabled:boolean',
  'columns[].automations.firstMessage.message:string',
].sort();

/**
 * Version 4 was recorded on 2026-12-06 for #1303: a filter kind may be
 * `{ with, without }` (a kind with no Without list is still the bare list), and
 * `firstMessage` gains the built-in row's Condition, `filter` and `condition`.
 */
const VERSION_4_SIGNATURE: readonly string[] = [
  ...VERSION_3_SIGNATURE,
  'columns[].automations.firstMessage.condition:string',
  'columns[].automations.firstMessage.filter.labels.with[]:string',
  'columns[].automations.firstMessage.filter.labels.without[]:string',
  'columns[].automations.firstMessage.filter.priorities.with[]:string',
  'columns[].automations.firstMessage.filter.priorities.without[]:string',
  'columns[].automations.onTurnEnd[].filter.labels.with[]:string',
  'columns[].automations.onTurnEnd[].filter.labels.without[]:string',
  'columns[].automations.onTurnEnd[].filter.priorities.with[]:string',
  'columns[].automations.onTurnEnd[].filter.priorities.without[]:string',
].sort();

/**
 * Version 5 was recorded on 2026-12-09 for #1403: the top-level `prompts` list
 * (a prompt of the user's own, or a starter holding only what differs from the
 * shipped one), and a shortcut's `display` retired (every shortcut shows in the
 * header and the menu).
 */
const VERSION_5_SIGNATURE: readonly string[] = [
  ...VERSION_4_SIGNATURE.filter((line) => line !== 'shortcuts[].display:string'),
  'prompts[].icon:string',
  'prompts[].id:string',
  'prompts[].message:string',
  'prompts[].name:string',
  'prompts[].removed:boolean',
  'prompts[].starter:string',
].sort();

/**
 * Version 6 was recorded on 2026-12-18 for #1495: the top-level `serve`, the
 * command Kangentic runs in a task's worktree and the URL it serves, for the
 * task's Design agent to capture.
 */
const VERSION_6_SIGNATURE: readonly string[] = [
  ...VERSION_5_SIGNATURE,
  'serve.command:string',
  'serve.url:string',
].sort();

/**
 * Version 7 was recorded on 2026-12-30 for #1075: `board`, the home board's
 * identity, and `boards`, the project's other boards with their own columns.
 */
const VERSION_7_SIGNATURE: readonly string[] = [
  ...VERSION_6_SIGNATURE,
  'board.id:string',
  'board.name:string',
  'board.position:number',
  ...VERSION_6_SIGNATURE.filter((line) => line.startsWith('columns[].')).map((line) => `boards[].${line}`),
  'boards[].id:string',
  'boards[].name:string',
].sort();

export const FORMAT_SIGNATURE_BY_VERSION: Record<number, readonly string[]> = {
  1: VERSION_1_SIGNATURE,
  2: VERSION_2_SIGNATURE,
  3: VERSION_3_SIGNATURE,
  4: VERSION_4_SIGNATURE,
  5: VERSION_5_SIGNATURE,
  6: VERSION_6_SIGNATURE,
  7: VERSION_7_SIGNATURE,
};
