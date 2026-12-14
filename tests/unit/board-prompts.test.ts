/**
 * The saved prompt rules (src/shared/board/board-prompts.ts): which prompts a project
 * lists and in what order, and the one function Settings and the MCP tools both
 * write through. What a user loses if this goes: a starter that vanishes or
 * duplicates, a prompt written to the wrong board file, a delete that does not
 * stick, or a reorder that scrambles the menu.
 */
import { describe, expect, it } from 'vitest';
import {
  applyBoardPromptChange, isBoardPromptChange, BOARD_PROMPT_MESSAGE_MAX_CHARS, BOARD_PROMPT_NAME_MAX_CHARS, DEFAULT_BOARD_PROMPT_ICON,
  normalizeBoardPromptEntries, PROMPT_STARTERS, PROMPT_STARTER_IDS, removedPromptStarters, resolveBoardPrompts,
  starterPromptId,
  type BoardPromptChange, type BoardPromptChangeResult, type BoardPromptFiles, type BoardPromptInput, type OwnPromptEntry,
} from '../../src/shared/board/board-prompts';
import { legacyLibraryToEntries } from '../../src/shared/board/board-prompts-legacy';
import { englishText } from '../../src/shared/i18n/english';
import { MOVE_MESSAGE_MAX_CHARS } from '../../src/main/agent/commands/move-message-limit';

const NONE: BoardPromptFiles = { team: [], local: [] };
const STARTER_IDS = PROMPT_STARTER_IDS.map((starterId) => starterPromptId(starterId));

function entry(id: string, name = `Prompt ${id}`, message = `Body ${id}`): OwnPromptEntry {
  return { id, name, icon: DEFAULT_BOARD_PROMPT_ICON, message };
}

function input(id: string, name = `Prompt ${id}`, body = `Body ${id}`, icon = DEFAULT_BOARD_PROMPT_ICON): BoardPromptInput {
  return { id, name, body, icon };
}

function apply(files: BoardPromptFiles, change: BoardPromptChange): BoardPromptChangeResult {
  return applyBoardPromptChange(files, change, englishText);
}

function filesOf(result: BoardPromptChangeResult): BoardPromptFiles {
  if (!result.ok) throw new Error(`refused: ${result.reason}`);
  return result.files;
}

function idsOf(files: BoardPromptFiles): string[] {
  return resolveBoardPrompts(files, englishText).map((prompt) => prompt.id);
}

describe('resolving the prompt list', () => {
  it('lists the four starters in shipped order, tagged built-in, when nothing is saved', () => {
    const prompts = resolveBoardPrompts(NONE, englishText);
    expect(prompts.map((prompt) => prompt.id)).toEqual(STARTER_IDS);
    expect(prompts.map((prompt) => prompt.name)).toEqual(PROMPT_STARTERS.map((starter) => englishText(starter.name)));
    for (const prompt of prompts) expect(prompt).toMatchObject({ tag: 'built-in', file: null });
  });

  it('puts untouched starters first, then the Team file in file order, then the Personal file', () => {
    const files: BoardPromptFiles = { team: [entry('t1'), entry('t2')], local: [entry('l1')] };
    expect(idsOf(files)).toEqual([...STARTER_IDS, 't1', 't2', 'l1']);
    const tags = resolveBoardPrompts(files, englishText).slice(4).map((prompt) => [prompt.tag, prompt.file]);
    expect(tags).toEqual([['team', 'team'], ['team', 'team'], ['personal', 'personal']]);
  });

  it('takes a changed starter from its entry, in the entry place, and tags it by file', () => {
    const files: BoardPromptFiles = {
      team: [entry('t1'), { starter: 'review-backlog', name: 'Triage' }],
      local: [],
    };
    const prompts = resolveBoardPrompts(files, englishText);
    // The other three starters are untouched and still lead; the changed one follows the first own prompt.
    expect(prompts.map((prompt) => prompt.id)).toEqual([
      starterPromptId('review-board'), starterPromptId('right-size-models'), starterPromptId('suggest-prompts'),
      't1', starterPromptId('review-backlog'),
    ]);
    const changed = prompts[4];
    expect(changed).toMatchObject({ name: 'Triage', tag: 'team', file: 'team', starterId: 'review-backlog' });
    expect(changed.body).toBe(englishText(PROMPT_STARTERS[2].message));
  });

  it('keeps a bare Team starter entry built-in and a Personal one personal', () => {
    const prompts = resolveBoardPrompts({
      team: [{ starter: 'review-board' }],
      local: [{ starter: 'suggest-prompts' }],
    }, englishText);
    expect(prompts.find((prompt) => prompt.starterId === 'review-board')).toMatchObject({ tag: 'built-in', file: 'team' });
    expect(prompts.find((prompt) => prompt.starterId === 'suggest-prompts')).toMatchObject({ tag: 'personal', file: 'personal' });
    expect(prompts.at(-1)?.starterId).toBe('suggest-prompts');
  });

  it('hides a removed starter and reports it as removed', () => {
    const files: BoardPromptFiles = { team: [{ starter: 'right-size-models', removed: true }], local: [] };
    expect(idsOf(files)).not.toContain(starterPromptId('right-size-models'));
    expect(idsOf(files)).toHaveLength(3);
    expect(removedPromptStarters(files)).toEqual(['right-size-models']);
    expect(removedPromptStarters(NONE)).toEqual([]);
  });

  it('drops malformed entries, unknown starters and repeats when it reads a hand-edited list', () => {
    const cleaned = normalizeBoardPromptEntries([
      { id: 'ok', name: ' Fine ', message: 'Body' },
      { id: 'ok', name: 'Repeat id', message: 'Other' },
      { id: 'blank', name: '   ', message: 'Body' },
      { id: 'unsafe', name: 'Unsafe', message: '\u001b[201~' },
      { starter: 'no-such-starter' },
      { starter: 'review-board' },
      { starter: 'review-board', name: 'Second' },
      'a string',
      null,
    ]);
    expect(cleaned).toEqual([{ id: 'ok', name: 'Fine', message: 'Body' }, { starter: 'review-board' }]);
    expect(normalizeBoardPromptEntries({})).toEqual([]);
  });

  it('gives a hand-written prompt with no id a stable one, so a held send can still name it', () => {
    const [first] = normalizeBoardPromptEntries([{ name: 'No id', message: 'Body' }]) as OwnPromptEntry[];
    const [again] = normalizeBoardPromptEntries([{ name: ' no id ', message: 'Different' }]) as OwnPromptEntry[];
    expect(first.id).toMatch(/^p-/);
    expect(again.id).toBe(first.id);
  });
});

describe('changing prompts', () => {
  it('creates in the scope picked, last in its file, and the Personal file never gets a Team copy', () => {
    const team = filesOf(apply(NONE, { kind: 'create', prompt: input('a'), scope: 'team' }));
    expect(team).toEqual({ team: [entry('a')], local: [] });
    const both = filesOf(apply(team, { kind: 'create', prompt: input('b'), scope: 'personal' }));
    expect(both).toEqual({ team: [entry('a')], local: [entry('b')] });
    expect(idsOf(both)).toEqual([...STARTER_IDS, 'a', 'b']);
  });

  it('places a create by 1-based position, clamping zero and past the end', () => {
    const base = filesOf(apply(NONE, { kind: 'create', prompt: input('a'), scope: 'team' }));
    const first = filesOf(apply(base, { kind: 'create', prompt: input('b'), scope: 'team', position: 1 }));
    expect(idsOf(first)[0]).toBe('b');
    const clamped = filesOf(apply(base, { kind: 'create', prompt: input('c'), scope: 'team', position: 0 }));
    expect(idsOf(clamped)[0]).toBe('c');
    for (const position of [99, Number.NaN, Number.POSITIVE_INFINITY]) {
      const last = filesOf(apply(base, { kind: 'create', prompt: input('d'), scope: 'team', position }));
      expect(idsOf(last).at(-1)).toBe('d');
    }
  });

  it('refuses a create for an id that is taken or names a starter, as stale', () => {
    const base = filesOf(apply(NONE, { kind: 'create', prompt: input('a'), scope: 'team' }));
    expect(apply(base, { kind: 'create', prompt: input('a', 'Another name'), scope: 'personal' })).toEqual({ ok: false, reason: 'stale' });
    expect(apply(NONE, { kind: 'create', prompt: input(starterPromptId('review-board'), 'Mine'), scope: 'team' }))
      .toEqual({ ok: false, reason: 'stale' });
  });

  it('refuses a name another prompt holds, case-insensitively, a starter included, naming it', () => {
    const base = filesOf(apply(NONE, { kind: 'create', prompt: input('one', 'Ship it'), scope: 'team' }));
    expect(apply(base, { kind: 'create', prompt: input('two', ' ship IT '), scope: 'personal' }))
      .toEqual({ ok: false, reason: 'duplicate-name', existingId: 'one' });
    expect(apply(base, { kind: 'create', prompt: input('two', 'REVIEW my board'), scope: 'team' }))
      .toEqual({ ok: false, reason: 'duplicate-name', existingId: starterPromptId('review-board') });
  });

  it('refuses an empty name, an empty message, control characters and a bad icon as invalid', () => {
    const refused = (prompt: BoardPromptInput) => apply(NONE, { kind: 'create', prompt, scope: 'team' });
    expect(refused(input('x', '   '))).toEqual({ ok: false, reason: 'invalid' });
    expect(refused(input('x', 'Name', '\n \t'))).toEqual({ ok: false, reason: 'invalid' });
    expect(refused(input('x', 'Name', '\u001b[201~'))).toEqual({ ok: false, reason: 'invalid' });
    expect(refused(input('x', 'Name', 'Body', '@bad'))).toEqual({ ok: false, reason: 'invalid' });
    // Newlines and tabs belong in a message.
    expect(refused(input('x', 'Name', 'Line one\n\tLine two')).ok).toBe(true);
  });

  it('accepts a name of 80 characters and a message of 20000, and refuses one more of either', () => {
    const create = (name: string, body: string) => apply(NONE, { kind: 'create', prompt: input('edge', name, body), scope: 'team' });
    expect(BOARD_PROMPT_NAME_MAX_CHARS).toBe(80);
    expect(BOARD_PROMPT_MESSAGE_MAX_CHARS).toBe(20_000);
    expect(create('n'.repeat(80), 'Body').ok).toBe(true);
    expect(create('n'.repeat(81), 'Body')).toEqual({ ok: false, reason: 'invalid' });
    expect(create('Name', 'b'.repeat(20_000)).ok).toBe(true);
    expect(create('Name', 'b'.repeat(20_001))).toEqual({ ok: false, reason: 'invalid' });
  });

  it('caps a message at the held message cap, so any prompt sent to an idle task can be held', () => {
    expect(BOARD_PROMPT_MESSAGE_MAX_CHARS).toBe(MOVE_MESSAGE_MAX_CHARS);
  });

  it('writes a starter update as only the fields that differ from the shipped starter', () => {
    const shipped = resolveBoardPrompts(NONE, englishText)[0];
    const renamed = filesOf(apply(NONE, { kind: 'update', prompt: { ...shipped, name: 'My review' } }));
    expect(renamed).toEqual({ team: [{ starter: 'review-board', name: 'My review' }], local: [] });
    const reworded = filesOf(apply(renamed, { kind: 'update', prompt: { ...shipped, name: 'My review', body: 'Own text', icon: 'rocket' } }));
    expect(reworded.team).toEqual([{ starter: 'review-board', name: 'My review', message: 'Own text', icon: 'rocket' }]);
    expect(idsOf(reworded)[0]).toBe(starterPromptId('review-board'));
  });

  it('leaves a starter untouched again once an update puts every field back, with nothing in either file', () => {
    const shipped = resolveBoardPrompts(NONE, englishText)[0];
    const renamed = filesOf(apply(NONE, { kind: 'update', prompt: { ...shipped, name: 'My review' } }));
    const restored = filesOf(apply(renamed, { kind: 'update', prompt: shipped }));
    expect(restored).toEqual(NONE);
    expect(resolveBoardPrompts(restored, englishText)).toEqual(resolveBoardPrompts(NONE, englishText));
  });

  it('holds a reverted starter in a reordered place with a bare entry rather than dropping it to shipped order', () => {
    const shippedIds = resolveBoardPrompts(NONE, englishText).map((prompt) => prompt.id);
    const reordered = filesOf(apply(NONE, { kind: 'reorder', ids: [...shippedIds].reverse() }));
    const last = resolveBoardPrompts(reordered, englishText)[0];
    const renamed = filesOf(apply(reordered, { kind: 'update', prompt: { ...last, name: 'My pick' } }));
    const restored = filesOf(apply(renamed, { kind: 'update', prompt: last }));
    expect(idsOf(restored)).toEqual([...shippedIds].reverse());
    expect(resolveBoardPrompts(restored, englishText).every((prompt) => prompt.tag === 'built-in')).toBe(true);
  });

  it('moves a prompt between the board files with Scope, taking it out of the other', () => {
    const team = filesOf(apply(NONE, { kind: 'create', prompt: input('a'), scope: 'team' }));
    const personal = filesOf(apply(team, { kind: 'update', prompt: input('a'), scope: 'personal' }));
    expect(personal).toEqual({ team: [], local: [entry('a')] });
    const back = filesOf(apply(personal, { kind: 'update', prompt: input('a'), scope: 'team' }));
    expect(back).toEqual({ team: [entry('a')], local: [] });
  });

  it('moves a starter to Personal as a bare entry that keeps its shipped text, and back to Team without moving it in the menu', () => {
    const shipped = resolveBoardPrompts(NONE, englishText)[1];
    const personal = filesOf(apply(NONE, { kind: 'update', prompt: shipped, scope: 'personal' }));
    expect(personal).toEqual({ team: [], local: [{ starter: 'right-size-models' }] });
    expect(resolveBoardPrompts(personal, englishText).find((prompt) => prompt.starterId === 'right-size-models'))
      .toMatchObject({ tag: 'personal', body: englishText(PROMPT_STARTERS[1].message) });
    const resolved = resolveBoardPrompts(personal, englishText).find((prompt) => prompt.starterId === 'right-size-models')!;
    const backInTeam = filesOf(apply(personal, { kind: 'update', prompt: resolved, scope: 'team' }));
    expect(backInTeam.local).toEqual([]);
    expect(idsOf(backInTeam)).toEqual(idsOf(personal));
    expect(resolveBoardPrompts(backInTeam, englishText).find((prompt) => prompt.starterId === 'right-size-models')).toMatchObject({ tag: 'built-in', file: 'team' });
  });

  it('keeps a prompt in the same menu place when it is edited, and refuses an edit to a deleted one', () => {
    const files = filesOf(apply(filesOf(apply(NONE, { kind: 'create', prompt: input('a'), scope: 'team' })),
      { kind: 'create', prompt: input('b'), scope: 'team' }));
    const edited = filesOf(apply(files, { kind: 'update', prompt: input('a', 'Prompt a', 'New body') }));
    expect(idsOf(edited)).toEqual(idsOf(files));
    const remaining = filesOf(apply(files, { kind: 'delete', id: 'a' }));
    expect(apply(remaining, { kind: 'update', prompt: input('a', 'Prompt a', 'Again') })).toEqual({ ok: false, reason: 'stale' });
  });

  it('deletes an own prompt outright and refuses a second delete as stale', () => {
    const files = filesOf(apply(NONE, { kind: 'create', prompt: input('a'), scope: 'personal' }));
    const gone = filesOf(apply(files, { kind: 'delete', id: 'a' }));
    expect(gone).toEqual(NONE);
    expect(apply(gone, { kind: 'delete', id: 'a' })).toEqual({ ok: false, reason: 'stale' });
  });

  it('writes removed: true when a starter is deleted, and add-starter brings it back', () => {
    const removed = filesOf(apply(NONE, { kind: 'delete', id: starterPromptId('review-backlog') }));
    expect(removed).toEqual({ team: [{ starter: 'review-backlog', removed: true }], local: [] });
    expect(idsOf(removed)).not.toContain(starterPromptId('review-backlog'));
    expect(removedPromptStarters(removed)).toEqual(['review-backlog']);

    const back = filesOf(apply(removed, { kind: 'add-starter', starterId: 'review-backlog' }));
    expect(back).toEqual(NONE);
    expect(idsOf(back)).toEqual(STARTER_IDS);
  });

  it('deletes a Personal starter in the Personal file', () => {
    const personal = filesOf(apply(NONE, { kind: 'update', prompt: resolveBoardPrompts(NONE, englishText)[0], scope: 'personal' }));
    expect(filesOf(apply(personal, { kind: 'delete', id: starterPromptId('review-board') }))).toEqual({
      team: [], local: [{ starter: 'review-board', removed: true }],
    });
  });

  it('refuses add-starter as stale when the starter is already listed', () => {
    expect(apply(NONE, { kind: 'add-starter', starterId: 'review-board' })).toEqual({ ok: false, reason: 'stale' });
    const bare: BoardPromptFiles = { team: [{ starter: 'review-board' }], local: [] };
    expect(apply(bare, { kind: 'add-starter', starterId: 'review-board' })).toEqual({ ok: false, reason: 'stale' });
  });

  it('reorders with every id, and refuses a list that is missing, extra or repeating an id', () => {
    const files = filesOf(apply(filesOf(apply(NONE, { kind: 'create', prompt: input('a'), scope: 'team' })),
      { kind: 'create', prompt: input('b'), scope: 'team' }));
    const ids = idsOf(files);
    const reversedOwn = ['b', 'a', ...STARTER_IDS];
    const reordered = filesOf(apply(files, { kind: 'reorder', ids: reversedOwn }));
    expect(idsOf(reordered)).toEqual(reversedOwn);

    expect(apply(files, { kind: 'reorder', ids: ids.slice(1) })).toEqual({ ok: false, reason: 'stale' });
    expect(apply(files, { kind: 'reorder', ids: [...ids, 'ghost'] })).toEqual({ ok: false, reason: 'stale' });
    expect(apply(files, { kind: 'reorder', ids: [...ids.slice(1), ids[1]] })).toEqual({ ok: false, reason: 'stale' });
  });

  it('holds a reordered starter in its place with a bare entry, and still reads back in that order', () => {
    const files = filesOf(apply(NONE, { kind: 'create', prompt: input('a'), scope: 'team' }));
    const wanted = [STARTER_IDS[1], STARTER_IDS[0], STARTER_IDS[2], STARTER_IDS[3], 'a'];
    const reordered = filesOf(apply(files, { kind: 'reorder', ids: wanted }));
    expect(idsOf(reordered)).toEqual(wanted);
    expect(reordered.team.some((item) => 'starter' in item)).toBe(true);
  });

  it('keeps Personal prompts after Team ones even when a reorder asks otherwise', () => {
    const files = filesOf(apply(filesOf(apply(NONE, { kind: 'create', prompt: input('t'), scope: 'team' })),
      { kind: 'create', prompt: input('p'), scope: 'personal' }));
    const reordered = filesOf(apply(files, { kind: 'reorder', ids: ['p', 't', ...STARTER_IDS] }));
    expect(idsOf(reordered)).toEqual(['t', ...STARTER_IDS, 'p']);
  });
});

describe('prompts saved before #1403', () => {
  it('becomes a Personal list in its saved order, a customized Plan a workflow as a prompt of its own, and the starters removed', () => {
    const entries = legacyLibraryToEntries({
      custom: [
        { id: 'one', name: 'One', body: 'First', icon: 'rocket' },
        { id: 'two', name: 'Two', body: 'Second', icon: 'layers' },
      ],
      builtIn: { name: 'Plan work' },
      order: ['two', 'built-in-plan-workflow', 'one'],
    });
    expect(entries?.slice(0, 3).map((item) => ('id' in item ? item.name : null))).toEqual(['Two', 'Plan work', 'One']);
    const planned = entries?.[1] as OwnPromptEntry;
    expect(planned.message).toContain('wait for my approval before saving it');
    expect(planned.icon).toBe('workflow');
    expect(entries?.slice(3)).toEqual(PROMPT_STARTER_IDS.map((starter) => ({ starter, removed: true })));
    // The Personal list resolves to exactly the user's own prompts, with no starter listed.
    const resolved = resolveBoardPrompts({ team: [], local: entries! }, englishText);
    expect(resolved.map((prompt) => prompt.name)).toEqual(['Two', 'Plan work', 'One']);
  });

  it('is null when the old library held nothing the user wrote', () => {
    expect(legacyLibraryToEntries(undefined)).toBeNull();
    expect(legacyLibraryToEntries({ custom: [] })).toBeNull();
    expect(legacyLibraryToEntries({ custom: [{ id: 'x', name: '  ', body: 'x' }] })).toBeNull();
  });

  it('keeps both a user prompt holding the id plan-a-workflow and the converted built-in, which takes plan-a-workflow-2', () => {
    const entries = legacyLibraryToEntries({
      custom: [{ id: 'plan-a-workflow', name: 'My plan', body: 'Mine', icon: 'rocket' }],
      builtIn: { name: 'Plan work' },
    });
    const own = (entries ?? []).filter((item): item is OwnPromptEntry => 'id' in item);
    expect(own.map((item) => item.id).sort()).toEqual(['plan-a-workflow', 'plan-a-workflow-2']);
    expect(own.find((item) => item.id === 'plan-a-workflow')?.name).toBe('My plan');
    expect(own.find((item) => item.id === 'plan-a-workflow-2')?.name).toBe('Plan work');
  });

  it('keeps counting up when plan-a-workflow-2 is taken too', () => {
    const entries = legacyLibraryToEntries({
      custom: [
        { id: 'plan-a-workflow', name: 'One', body: 'a', icon: 'rocket' },
        { id: 'plan-a-workflow-2', name: 'Two', body: 'b', icon: 'rocket' },
      ],
      builtIn: { name: 'Plan work' },
    });
    const ids = (entries ?? []).flatMap((item) => ('id' in item ? [item.id] : []));
    expect(ids.sort()).toEqual(['plan-a-workflow', 'plan-a-workflow-2', 'plan-a-workflow-3']);
  });
});

describe('isBoardPromptChange', () => {
  const prompt = input('daily');

  it('accepts every well-formed kind', () => {
    expect(isBoardPromptChange({ kind: 'create', prompt, scope: 'team' })).toBe(true);
    expect(isBoardPromptChange({ kind: 'create', prompt, scope: 'personal', position: 2 })).toBe(true);
    expect(isBoardPromptChange({ kind: 'update', prompt })).toBe(true);
    expect(isBoardPromptChange({ kind: 'update', prompt, scope: 'personal', position: 1 })).toBe(true);
    expect(isBoardPromptChange({ kind: 'delete', id: 'daily' })).toBe(true);
    expect(isBoardPromptChange({ kind: 'reorder', ids: ['a', 'b'] })).toBe(true);
    expect(isBoardPromptChange({ kind: 'reorder', ids: [] })).toBe(true);
    expect(isBoardPromptChange({ kind: 'add-starter', starterId: 'review-board' })).toBe(true);
  });

  it('refuses a non-object, an unknown kind and a missing kind', () => {
    for (const value of [null, undefined, 'create', 7, [], { kind: 'rename' }, {}]) {
      expect(isBoardPromptChange(value)).toBe(false);
    }
  });

  it('refuses a create with no or an unknown scope, or a prompt missing a field', () => {
    expect(isBoardPromptChange({ kind: 'create', prompt })).toBe(false);
    expect(isBoardPromptChange({ kind: 'create', prompt, scope: 'local' })).toBe(false);
    expect(isBoardPromptChange({ kind: 'create', prompt: { id: 'x', name: 'X', body: 'b' }, scope: 'team' })).toBe(false);
    expect(isBoardPromptChange({ kind: 'create', prompt: { ...prompt, name: 5 }, scope: 'team' })).toBe(false);
    expect(isBoardPromptChange({ kind: 'create', scope: 'team' })).toBe(false);
  });

  it('refuses an update with an unknown scope or a prompt that is not whole', () => {
    expect(isBoardPromptChange({ kind: 'update', prompt, scope: 'local' })).toBe(false);
    expect(isBoardPromptChange({ kind: 'update', prompt: { id: 'x' } })).toBe(false);
    expect(isBoardPromptChange({ kind: 'update' })).toBe(false);
  });

  it('refuses a position that is not a number', () => {
    expect(isBoardPromptChange({ kind: 'create', prompt, scope: 'team', position: '2' })).toBe(false);
    expect(isBoardPromptChange({ kind: 'update', prompt, position: null })).toBe(false);
  });

  it('refuses a delete with no string id, a reorder whose ids are not all strings, and an unknown starter', () => {
    expect(isBoardPromptChange({ kind: 'delete' })).toBe(false);
    expect(isBoardPromptChange({ kind: 'delete', id: 3 })).toBe(false);
    expect(isBoardPromptChange({ kind: 'reorder' })).toBe(false);
    expect(isBoardPromptChange({ kind: 'reorder', ids: 'a,b' })).toBe(false);
    expect(isBoardPromptChange({ kind: 'reorder', ids: ['a', 2] })).toBe(false);
    expect(isBoardPromptChange({ kind: 'add-starter', starterId: 'not-a-starter' })).toBe(false);
    expect(isBoardPromptChange({ kind: 'add-starter' })).toBe(false);
  });
});
