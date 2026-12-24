import { afterEach, describe, expect, it, vi } from 'vitest';
import { evaluateTwice, loadHotModule } from './helpers/hot-module';

/**
 * `utils/terminal-typing.ts` across a hot update. A terminal mounted before the
 * update keeps stamping through the old copy, while the refreshed init queue reads
 * the new one. How the queue uses the clock is covered in deferred-terminal-init.test.ts.
 */
type TerminalTypingModule = typeof import('../../src/renderer/utils/terminal-typing');

afterEach(() => vi.unstubAllGlobals());

describe('terminal-typing across a hot update with no dispose call', () => {
  function stubPointerWindow() {
    const pointerListeners = new Set<() => void>();
    vi.stubGlobal('window', {
      addEventListener: (_type: string, listener: () => void) => pointerListeners.add(listener),
      removeEventListener: (_type: string, listener: () => void) => pointerListeners.delete(listener),
    });
    return pointerListeners;
  }

  async function evaluateTypingTwice() {
    const pointerListeners = stubPointerWindow();
    const copies = await evaluateTwice<TerminalTypingModule>('src/renderer/utils/terminal-typing.ts');
    return { ...copies, pointerListeners };
  }

  it('a key stamped through the first copy counts as typing in the second', async () => {
    const { first, second } = await evaluateTypingTwice();
    first.noteTerminalKeydown({ key: 'a' }, 1_000);
    expect(second.msSinceTerminalKeydown(1_050)).toBe(50);
  });

  it('swaps an installed pointer listener for the new copy\'s and keeps the last key', async () => {
    const pointerListeners = stubPointerWindow();
    const hotModule = await loadHotModule<TerminalTypingModule>('src/renderer/utils/terminal-typing.ts');
    hotModule.evaluate().noteTerminalKeydown({ key: 'a' }, 1_000);
    const [firstListener] = pointerListeners;

    const second = hotModule.evaluate();

    expect(pointerListeners.size).toBe(1);
    expect(pointerListeners.has(firstListener)).toBe(false);
    expect(second.msSinceTerminalKeydown(1_050)).toBe(50);
  });

  it('installs no pointer listener on load when no copy had installed one', async () => {
    const { pointerListeners } = await evaluateTypingTwice();
    expect(pointerListeners.size).toBe(0);
  });

  it('keeps one pointer listener, and a press ends the typing in both copies', async () => {
    const { first, second, pointerListeners } = await evaluateTypingTwice();
    first.noteTerminalKeydown({ key: 'a' }, 1_000);
    second.noteTerminalKeydown({ key: 'b' }, 1_010);
    expect(pointerListeners.size).toBe(1);

    for (const listener of pointerListeners) listener();

    expect(first.msSinceTerminalKeydown(1_020)).toBe(Number.POSITIVE_INFINITY);
    expect(second.msSinceTerminalKeydown(1_020)).toBe(Number.POSITIVE_INFINITY);
  });
});
