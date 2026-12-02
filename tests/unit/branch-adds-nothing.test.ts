/**
 * Pins the memo, the in-flight sharing and the base resolution of
 * branchAddsNothing (src/main/git/branch-adds-nothing.ts) against a scripted
 * git reader. The memo is module-level, so every test uses its own sha pair.
 */

import { describe, it, expect, vi } from 'vitest';
import { branchAddsNothing, type ReadGit } from '../../src/main/git/branch-adds-nothing';

const hex = (digit: string): string => digit.repeat(40);
const pairOutput = (baseSha: string, headSha: string): string => `${baseSha}\n${headSha}\n`;
const mergeBaseCalls = (reader: ReturnType<typeof vi.fn>) =>
  reader.mock.calls.filter(([args]) => (args as string[])[0] === 'merge-base');
const mergeTreeCalls = (reader: ReturnType<typeof vi.fn>) =>
  reader.mock.calls.filter(([args]) => (args as string[])[0] === 'merge-tree');

/** A reader that answers by command: the commit pair, then a tree-equal check unless overridden. */
function scriptedReader(
  baseSha: string,
  headSha: string,
  overrides: { mergeBase?: string | null; mergeTree?: string | null; trees?: string } = {},
) {
  return vi.fn<ReadGit>(async (args) => {
    switch (args[0]) {
      case 'rev-parse':
        return args[1] === 'HEAD^{tree}'
          ? (overrides.trees ?? 'tree-a\ntree-a\ntree-a\n')
          : pairOutput(baseSha, headSha);
      case 'merge-base':
        return overrides.mergeBase === undefined ? 'fork\n' : overrides.mergeBase;
      case 'merge-tree':
        return overrides.mergeTree === undefined ? 'unrelated-tree\n' : overrides.mergeTree;
      default:
        return null;
    }
  });
}

describe('branchAddsNothing', () => {
  it('reads an option-shaped base as adding something without asking git', async () => {
    const reader = vi.fn<ReadGit>(async () => null);
    expect(await branchAddsNothing(reader, '--output=x')).toBe(false);
    expect(reader).not.toHaveBeenCalled();
  });

  it('falls back to the local base when origin/<base> does not exist', async () => {
    const reader = vi.fn<ReadGit>(async (args) => {
      if (args[0] === 'rev-parse' && args[1] === 'origin/main^{commit}') return null;
      if (args[0] === 'rev-parse' && args[1] === 'main^{commit}') return pairOutput(hex('1'), hex('2'));
      if (args[0] === 'merge-base') return 'fork\n';
      if (args[0] === 'rev-parse') return 'tree-a\ntree-a\ntree-a\n';
      return null;
    });
    expect(await branchAddsNothing(reader, 'main')).toBe(true);
    expect(mergeBaseCalls(reader)).toEqual([[['merge-base', 'main', 'HEAD']]]);
  });

  it('remembers a merge git refused, so a repeat read never runs the merge again', async () => {
    const reader = scriptedReader(hex('3'), hex('4'), { trees: 'head-tree\nbase-tree\nfork-tree\n', mergeTree: null });
    expect(await branchAddsNothing(reader, 'main')).toBe(false);
    expect(mergeTreeCalls(reader)).toHaveLength(1);
    reader.mockClear();

    expect(await branchAddsNothing(reader, 'main')).toBe(false);
    expect(reader).toHaveBeenCalledTimes(1);
    expect(reader.mock.calls[0][0][0]).toBe('rev-parse');
    expect(mergeTreeCalls(reader)).toHaveLength(0);
  });

  it('does not remember a refusal earlier in the check, so a repeat read asks again', async () => {
    const reader = scriptedReader(hex('5'), hex('6'), { mergeBase: null });
    expect(await branchAddsNothing(reader, 'main')).toBe(false);
    expect(await branchAddsNothing(reader, 'main')).toBe(false);
    expect(mergeBaseCalls(reader)).toHaveLength(2);
  });

  it('drops the oldest answer past 256 pairs and keeps the newest', async () => {
    const pairFor = (index: number) => ({
      baseSha: index.toString(16).padStart(40, '0'),
      headSha: (index + 100000).toString(16).padStart(40, 'f'),
    });
    const askFor = async (index: number) => {
      const { baseSha, headSha } = pairFor(index);
      const reader = scriptedReader(baseSha, headSha);
      const answer = await branchAddsNothing(reader, 'main');
      return { answer, merges: mergeBaseCalls(reader).length };
    };

    for (let index = 0; index < 257; index++) {
      const { answer, merges } = await askFor(index);
      expect(answer).toBe(true);
      expect(merges).toBe(1);
    }
    expect((await askFor(0)).merges).toBe(1);
    expect((await askFor(256)).merges).toBe(0);
  });

  it('shares one running check between concurrent reads of the same pair', async () => {
    let releaseMergeBase: (value: string) => void = () => undefined;
    const mergeBaseAnswer = new Promise<string>((resolve) => { releaseMergeBase = resolve; });
    const reader = vi.fn<ReadGit>(async (args) => {
      if (args[0] === 'merge-base') return mergeBaseAnswer;
      if (args[0] === 'rev-parse') return args[1] === 'HEAD^{tree}' ? 'tree-a\ntree-a\ntree-a\n' : pairOutput(hex('7'), hex('8'));
      return null;
    });

    const first = branchAddsNothing(reader, 'main');
    const second = branchAddsNothing(reader, 'main');
    // Both resolve their pair, then the second finds the first's check in flight.
    await vi.waitFor(() => expect(mergeBaseCalls(reader)).toHaveLength(1));
    await vi.waitFor(() => expect(reader.mock.calls.filter(([args]) => args[1] === 'origin/main^{commit}')).toHaveLength(2));
    releaseMergeBase('fork\n');

    expect(await Promise.all([first, second])).toEqual([true, true]);
    expect(mergeBaseCalls(reader)).toHaveLength(1);
  });
});
