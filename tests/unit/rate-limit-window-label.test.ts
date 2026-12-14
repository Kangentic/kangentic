/**
 * A usage window's name in the display language (`rateLimitWindowLabel`).
 *
 * The adapters write the names in English ("5h session", "7d weekly", "Plan
 * credits", "Usage") and main saves them with the window, so the renderer
 * translates at display. A name an adapter writes that the function does not
 * recognise would show in English in every language, and a rename in an adapter
 * would do exactly that without failing any other test. So the labels are read
 * from the adapters themselves (Claude's table, Codex's and Grok's parsers), not
 * retyped here.
 *
 * Under a pseudo language (`helpers/pseudo-locale.ts`) every translated label
 * starts with the marker. A name no adapter writes in words (a provider's own
 * bucket id) comes back unchanged.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { rateLimitWindowLabel } from '../../src/renderer/utils/rate-limit-window';
import { RATE_LIMIT_WINDOWS } from '../../src/main/agent/adapters/claude/status-parser';
import { parseCodexRateLimits } from '../../src/main/agent/adapters/codex/rate-limits';
import { parseGrokBilling } from '../../src/main/agent/adapters/grok/accounts';
import { PSEUDO_MARKER, activatePseudoLocale, restoreEnglishLocale } from './helpers/pseudo-locale';

beforeEach(async () => {
  await activatePseudoLocale();
});

afterEach(() => {
  restoreEnglishLocale();
});

const MINUTES_PER_DAY = 24 * 60;

/** Every label Codex writes for the window lengths it reports, from its own parser. */
function codexLabels(): string[] {
  const windowMinutes = [null, 45, 300, MINUTES_PER_DAY, 3 * MINUTES_PER_DAY, 7 * MINUTES_PER_DAY, 14 * MINUTES_PER_DAY];
  return windowMinutes.map((minutes) => {
    const windows = parseCodexRateLimits(
      { primary: { used_percent: 10, window_minutes: minutes, resets_at: 1_900_000_000 } },
      0,
    );
    const label = windows?.[0]?.label;
    if (!label) throw new Error(`Codex wrote no window for ${String(minutes)} minutes`);
    return label;
  });
}

function grokLabels(): string[] {
  return ['WEEKLY', 'MONTHLY'].map((type) => {
    const windows = parseGrokBilling({ config: { creditUsagePercent: 5, currentPeriod: { type } } });
    const label = windows?.[0]?.label;
    if (!label) throw new Error(`Grok wrote no window for ${type}`);
    return label;
  });
}

describe('rateLimitWindowLabel', () => {
  it('translates every label the adapters write', () => {
    const labels = new Set<string>([
      ...RATE_LIMIT_WINDOWS.map((window) => window.label),
      ...codexLabels(),
      ...grokLabels(),
    ]);

    // The source is wide enough to be worth the loop: both session and period shapes, and a bare name.
    expect(labels).toContain('Usage');
    expect(labels).toContain('Plan credits');
    expect(labels).toContain('7d weekly');
    expect([...labels].some((label) => /^\d+h session$/.test(label))).toBe(true);
    expect([...labels].some((label) => /^\d+m session$/.test(label))).toBe(true);
    expect([...labels].some((label) => /^\d+d$/.test(label))).toBe(true);

    for (const label of labels) {
      expect(rateLimitWindowLabel(label), `${label} in the UI language`).toBe(`${PSEUDO_MARKER}${label}`);
    }
  });

  it('keeps the count a label carries', () => {
    expect(rateLimitWindowLabel('5h session')).toBe(`${PSEUDO_MARKER}5h session`);
    expect(rateLimitWindowLabel('45m session')).toBe(`${PSEUDO_MARKER}45m session`);
    expect(rateLimitWindowLabel('14d')).toBe(`${PSEUDO_MARKER}14d`);
  });

  it('returns a name no adapter writes in words as it was given', () => {
    expect(rateLimitWindowLabel('gpt-5-codex-bucket')).toBe('gpt-5-codex-bucket');
    expect(rateLimitWindowLabel('5 hour session')).toBe('5 hour session');
  });
});
