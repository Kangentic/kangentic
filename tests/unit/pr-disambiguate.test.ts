/**
 * `disambiguatePRCandidates`: which merge or pull request an inferred (branch or
 * commit) lookup links to a task. A wrong pick links a task to someone else's PR;
 * a refusal to pick leaves it unlinked.
 */
import { describe, expect, it } from 'vitest';
import { disambiguatePRCandidates, type DisambiguationCandidate } from '../../src/main/pr/shared/pr-disambiguate';

interface Candidate extends DisambiguationCandidate {
  id: string;
  open?: boolean;
}

const isOpen = (candidate: Candidate): boolean => candidate.open === true;

function pick(items: Candidate[], options: { baseBranch?: string; branchHint?: string } = {}): string | null {
  return disambiguatePRCandidates(items, { isOpen, ...options })?.id ?? null;
}

describe('disambiguatePRCandidates', () => {
  it('picks nothing from nothing', () => {
    expect(pick([])).toBeNull();
  });

  it('never picks a fork, even the only open one', () => {
    expect(pick([{ id: 'fork', open: true, isCrossRepository: true }])).toBeNull();
    expect(pick([
      { id: 'fork', open: true, isCrossRepository: true },
      { id: 'own', open: false },
    ])).toBe('own');
  });

  it('picks the only candidate', () => {
    expect(pick([{ id: 'only' }])).toBe('only');
  });

  it('prefers an open one over a closed one, however recent the closed one', () => {
    expect(pick([
      { id: 'closed', updatedAt: '2026-12-05T00:00:00Z' },
      { id: 'open', open: true, updatedAt: '2026-01-01T00:00:00Z' },
    ])).toBe('open');
  });

  it('prefers open over a matching base branch, and a matching base among equals', () => {
    expect(pick([
      { id: 'closed-on-base', baseRefName: 'main' },
      { id: 'open-elsewhere', open: true, baseRefName: 'release' },
    ], { baseBranch: 'main' })).toBe('open-elsewhere');
    expect(pick([
      { id: 'open-elsewhere', open: true, baseRefName: 'release', updatedAt: '2026-12-05T00:00:00Z' },
      { id: 'open-on-base', open: true, baseRefName: 'main', updatedAt: '2026-01-01T00:00:00Z' },
    ], { baseBranch: 'main' })).toBe('open-on-base');
  });

  it('breaks a tie on score by the most recent update, a missing date counting oldest', () => {
    expect(pick([
      { id: 'older', updatedAt: '2026-01-01T00:00:00Z' },
      { id: 'newer', updatedAt: '2026-06-01T00:00:00Z' },
      { id: 'undated' },
    ])).toBe('newer');
  });

  it('keeps the first listed on a complete tie', () => {
    expect(pick([{ id: 'first' }, { id: 'second' }])).toBe('first');
  });

  describe('with a branch hint', () => {
    it('keeps only the candidates from that branch', () => {
      expect(pick([
        { id: 'other', open: true, headRefName: 'unrelated' },
        { id: 'own', headRefName: 'feature' },
      ], { branchHint: 'feature' })).toBe('own');
    });

    it('refuses to guess among several that are none of the hinted branch', () => {
      expect(pick([
        { id: 'one', open: true, headRefName: 'a' },
        { id: 'two', open: true, headRefName: 'b' },
      ], { branchHint: 'feature' })).toBeNull();
    });

    it('takes a lone candidate that is not on the hinted branch (a task whose stored branch is a worktree slug)', () => {
      expect(pick([{ id: 'lone', headRefName: 'bugfix/7927-managed-identity' }], { branchHint: 'rework-dev-database-011d9fab' })).toBe('lone');
    });

    it('counts the forks out before deciding whether a lone candidate remains', () => {
      expect(pick([
        { id: 'fork', headRefName: 'x', isCrossRepository: true },
        { id: 'lone', headRefName: 'y' },
      ], { branchHint: 'feature' })).toBe('lone');
    });

    it('ranks the candidates of the hinted branch among themselves', () => {
      expect(pick([
        { id: 'closed', headRefName: 'feature', updatedAt: '2026-12-01T00:00:00Z' },
        { id: 'open', open: true, headRefName: 'feature', updatedAt: '2026-01-01T00:00:00Z' },
      ], { branchHint: 'feature' })).toBe('open');
    });
  });
});
