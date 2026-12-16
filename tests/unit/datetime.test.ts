import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { i18n } from '@lingui/core';
import {
  __setLocaleForTests,
  formatDateTime,
  formatShortDateTime,
  formatClockTime,
  formatDate,
  formatNumericDate,
  formatTime,
  formatRelativeTime,
  formatTimeAgo,
  formatDurationBetween,
  formatMonthDay,
  formatMonthDayTime,
  formatPublishTime,
  formatShortTime,
  isSameLocalDay,
} from '../../src/renderer/lib/datetime';

describe('formatMonthDayTime and formatMonthDay', () => {
  // Local-time constructors, so the assertions hold in every runner's zone.
  const moment = new Date(2026, 9, 12, 23, 4);
  const sameYear = new Date(2026, 9, 13, 12, 0);
  const nextYear = new Date(2027, 0, 5, 12, 0);

  it('reads a moment this year as month, day and time', () => {
    __setLocaleForTests('en-US');
    expect(formatMonthDayTime(moment, sameYear)).toMatch(/^Oct 12, 11:04\sPM$/u);
    expect(formatMonthDay(moment, sameYear)).toBe('Oct 12');
  });

  it('adds the year to a moment from another year', () => {
    __setLocaleForTests('en-US');
    expect(formatMonthDayTime(moment, nextYear)).toMatch(/^Oct 12, 2026, 11:04\sPM$/u);
    expect(formatMonthDay(moment, nextYear)).toBe('Oct 12, 2026');
  });

  it('returns empty string for invalid input', () => {
    expect(formatMonthDayTime(null)).toBe('');
    expect(formatMonthDay('not a date')).toBe('');
  });
});

const SAMPLE_ISO = '2026-04-14T22:00:00Z';

afterEach(() => {
  __setLocaleForTests(undefined);
  vi.useRealTimers();
});

describe('formatDateTime', () => {
  it('produces different strings for en-US and en-GB (proves locale is honoured)', () => {
    __setLocaleForTests('en-US');
    const usString = formatDateTime(SAMPLE_ISO);
    __setLocaleForTests('en-GB');
    const gbString = formatDateTime(SAMPLE_ISO);
    expect(usString).not.toEqual(gbString);
    expect(usString.length).toBeGreaterThan(0);
    expect(gbString.length).toBeGreaterThan(0);
  });

  it('returns empty string for invalid input', () => {
    expect(formatDateTime(null)).toBe('');
    expect(formatDateTime(undefined)).toBe('');
    expect(formatDateTime('not a date')).toBe('');
    expect(formatDateTime(NaN)).toBe('');
  });

  it('accepts Date, string, and number inputs', () => {
    __setLocaleForTests('en-US');
    const date = new Date(SAMPLE_ISO);
    expect(formatDateTime(date)).toEqual(formatDateTime(SAMPLE_ISO));
    expect(formatDateTime(date.getTime())).toEqual(formatDateTime(SAMPLE_ISO));
  });
});

// Task #1248: an artifact row's time tells two publishes minutes apart from each other, which a
// time ago stops doing once an hour has passed.
describe('formatPublishTime', () => {
  const now = new Date(2026, 10, 29, 19, 30);

  it('reads the time alone today and the month, day and time on an earlier day', () => {
    __setLocaleForTests('en-US');
    expect(formatPublishTime(new Date(2026, 10, 29, 17, 12), now)).toBe('5:12 PM');
    expect(formatPublishTime(new Date(2026, 10, 29, 17, 8), now)).toBe('5:08 PM');
    expect(formatPublishTime(new Date(2026, 10, 28, 17, 8), now)).toBe('Nov 28, 5:08 PM');
  });

  it('returns empty string for invalid input', () => {
    expect(formatPublishTime('', now)).toBe('');
  });
});

describe('formatClockTime', () => {
  // Built from local parts, so the day boundaries are the machine's own, as the helper's are.
  const now = new Date(2026, 9, 4, 12, 0);

  it('reads the time alone today, "yesterday" and the time the day before, and a date before that', () => {
    __setLocaleForTests('en-GB');
    expect(formatClockTime(new Date(2026, 9, 4, 10, 44), now)).toBe('10:44');
    expect(formatClockTime(new Date(2026, 9, 3, 18, 20), now)).toBe('yesterday 18:20');
    const older = new Date(2026, 9, 1, 9, 5);
    expect(formatClockTime(older, now)).toBe(formatShortDateTime(older));
  });

  it('returns empty string for invalid input', () => {
    expect(formatClockTime(null, now)).toBe('');
    expect(formatClockTime('not a date', now)).toBe('');
  });
});

describe('formatShortTime and isSameLocalDay', () => {
  // The Route timeline prints its ends as times alone only when both fall on one local day, so a
  // task that ran overnight never reads as ending before it began.
  it('reads the time with no seconds', () => {
    __setLocaleForTests('en-GB');
    expect(formatShortTime(new Date(2026, 10, 6, 11, 38, 42))).toBe('11:38');
    expect(formatShortTime('not a date')).toBe('');
  });

  it('is true within one local day and false across midnight or for an unreadable moment', () => {
    expect(isSameLocalDay(new Date(2026, 10, 6, 0, 1), new Date(2026, 10, 6, 23, 59))).toBe(true);
    expect(isSameLocalDay(new Date(2026, 10, 6, 23, 59), new Date(2026, 10, 7, 0, 1))).toBe(false);
    expect(isSameLocalDay(new Date(2026, 10, 6, 12, 0), new Date(2027, 10, 6, 12, 0))).toBe(false);
    expect(isSameLocalDay(null, new Date(2026, 10, 6))).toBe(false);
  });
});

describe('formatShortDateTime', () => {
  it('produces shorter output than formatDateTime', () => {
    __setLocaleForTests('en-US');
    const short = formatShortDateTime(SAMPLE_ISO);
    const medium = formatDateTime(SAMPLE_ISO);
    expect(short.length).toBeLessThanOrEqual(medium.length);
  });

  it('differs by locale', () => {
    __setLocaleForTests('en-US');
    const usString = formatShortDateTime(SAMPLE_ISO);
    __setLocaleForTests('en-GB');
    const gbString = formatShortDateTime(SAMPLE_ISO);
    expect(usString).not.toEqual(gbString);
  });
});

describe('formatDate', () => {
  it('omits time from output', () => {
    __setLocaleForTests('en-US');
    const result = formatDate(SAMPLE_ISO);
    expect(result).not.toMatch(/\d+:\d+/);
  });

  it('differs by locale', () => {
    __setLocaleForTests('en-US');
    const usString = formatDate(SAMPLE_ISO);
    __setLocaleForTests('en-GB');
    const gbString = formatDate(SAMPLE_ISO);
    expect(usString).not.toEqual(gbString);
  });
});

describe('formatNumericDate', () => {
  it('writes a date-only numeric form in the forced locale', () => {
    __setLocaleForTests('de-DE');
    expect(formatNumericDate(SAMPLE_ISO)).toMatch(/^\d{1,2}\.\d{1,2}\.\d{4}$/);
    __setLocaleForTests('en-US');
    expect(formatNumericDate(SAMPLE_ISO)).toMatch(/^\d{1,2}\/\d{1,2}\/\d{4}$/);
  });

  it('returns an empty string for a missing or invalid date', () => {
    __setLocaleForTests('en-US');
    expect(formatNumericDate(null)).toBe('');
    expect(formatNumericDate('not a date')).toBe('');
  });
});

describe('formatTime', () => {
  it('contains time components', () => {
    __setLocaleForTests('en-US');
    const result = formatTime(SAMPLE_ISO);
    expect(result).toMatch(/\d+:\d+/);
  });

  it('uses 24-hour format in en-GB and 12-hour in en-US', () => {
    __setLocaleForTests('en-US');
    const usString = formatTime(SAMPLE_ISO);
    __setLocaleForTests('en-GB');
    const gbString = formatTime(SAMPLE_ISO);
    expect(usString).toMatch(/AM|PM/i);
    expect(gbString).not.toMatch(/AM|PM/i);
  });
});

describe('formatRelativeTime', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-14T12:00:00Z'));
  });

  it('formats past times in English (en-US)', () => {
    __setLocaleForTests('en-US');
    const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000);
    expect(formatRelativeTime(fiveMinutesAgo)).toMatch(/5 minutes ago/);
  });

  it('formats past times with locale-appropriate phrasing (es)', () => {
    __setLocaleForTests('es');
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const result = formatRelativeTime(twoHoursAgo);
    expect(result).toMatch(/hace|horas/);
    expect(result).not.toMatch(/ago/);
  });

  it('formats future times', () => {
    __setLocaleForTests('en-US');
    const inTwoHours = new Date(Date.now() + 2 * 60 * 60 * 1000);
    expect(formatRelativeTime(inTwoHours)).toMatch(/in 2 hours/);
  });

  it('uses the largest fitting unit', () => {
    __setLocaleForTests('en-US');
    const threeDaysAgo = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
    expect(formatRelativeTime(threeDaysAgo)).toMatch(/3 days ago/);
  });

  it('returns empty string for invalid input', () => {
    expect(formatRelativeTime(null)).toBe('');
    expect(formatRelativeTime('bogus')).toBe('');
  });
});

describe('formatTimeAgo', () => {
  const at = Date.parse('2026-04-14T12:00:00Z');

  it('says "just now" under a minute, never a bare "now" that reads as an instruction after a link', () => {
    __setLocaleForTests('en-US');
    expect(formatTimeAgo(at, at)).toBe('just now');
    expect(formatTimeAgo(at, at + 59_999)).toBe('just now');
    // A time a little ahead of the clock (skew) is not "in 3 seconds".
    expect(formatTimeAgo(at + 3_000, at)).toBe('just now');
  });

  it('rounds down to whole units, so a label that ticks once a minute never runs ahead', () => {
    __setLocaleForTests('en-US');
    expect(formatTimeAgo(at, at + 60_000)).toBe('1 minute ago');
    expect(formatTimeAgo(at, at + 37 * 60_000 + 59_000)).toBe('37 minutes ago');
    expect(formatTimeAgo(at, at + 59 * 60_000 + 59_000)).toBe('59 minutes ago');
    expect(formatTimeAgo(at, at + 60 * 60_000)).toBe('1 hour ago');
    expect(formatTimeAgo(at, at + 24 * 60 * 60_000)).toBe('yesterday');
  });

  it('has a narrow form that does not replace the long one', () => {
    __setLocaleForTests('en-US');
    expect(formatTimeAgo(at, at + 16 * 60_000, 'narrow')).toBe('16m ago');
    expect(formatTimeAgo(at, at + 16 * 60_000)).toBe('16 minutes ago');
  });

  it('reads the clock when no time is given, and is empty for an unreadable value', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(at + 5 * 60_000));
    __setLocaleForTests('en-US');
    expect(formatTimeAgo('2026-04-14T12:00:00Z')).toBe('5 minutes ago');
    expect(formatTimeAgo(null)).toBe('');
    expect(formatTimeAgo('bogus')).toBe('');
  });
});

describe('formatDurationBetween', () => {
  it('matches the elapsed format of formatDuration', () => {
    const start = new Date('2026-04-14T10:00:00Z');
    const end = new Date('2026-04-14T11:30:00Z');
    expect(formatDurationBetween(start, end)).toBe('1h 30m');
  });

  it('handles string and number inputs', () => {
    expect(formatDurationBetween('2026-04-14T10:00:00Z', '2026-04-14T10:00:45Z')).toBe('45s');
    expect(formatDurationBetween(0, 90_000)).toBe('1m 30s');
  });

  it('returns empty string for invalid input', () => {
    expect(formatDurationBetween(null, null)).toBe('');
    expect(formatDurationBetween('2026-04-14T10:00:00Z', null)).toBe('');
  });

  it('clamps reversed args (end < start) to "0s"', () => {
    const start = new Date('2026-04-14T11:30:00Z');
    const end = new Date('2026-04-14T10:00:00Z');
    expect(formatDurationBetween(start, end)).toBe('0s');
    expect(formatDurationBetween(90_000, 0)).toBe('0s');
  });
});

describe('formatRelativeTime - unit boundaries', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-14T12:00:00Z'));
    __setLocaleForTests('en-US');
  });

  // 60 s boundary: at exactly 60 000 ms the helper picks "minute" not "second"
  it('60 s ago uses minute unit', () => {
    const sixtySecondsAgo = new Date(Date.now() - 60 * 1000);
    expect(formatRelativeTime(sixtySecondsAgo)).toMatch(/1 minute ago/);
  });

  it('59 s ago uses second unit (just below 60 s boundary)', () => {
    const fiftyNineSecondsAgo = new Date(Date.now() - 59 * 1000);
    expect(formatRelativeTime(fiftyNineSecondsAgo)).toMatch(/59 seconds ago/);
  });

  // 60 min boundary
  it('60 min ago uses hour unit', () => {
    const sixtyMinutesAgo = new Date(Date.now() - 60 * 60 * 1000);
    expect(formatRelativeTime(sixtyMinutesAgo)).toMatch(/1 hour ago/);
  });

  it('59 min ago uses minute unit (just below 60 min boundary)', () => {
    const fiftyNineMinutesAgo = new Date(Date.now() - 59 * 60 * 1000);
    expect(formatRelativeTime(fiftyNineMinutesAgo)).toMatch(/59 minutes ago/);
  });

  // 24 h boundary
  it('24 h ago uses day unit', () => {
    const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
    // numeric:'auto' in en-US renders -1 day as "yesterday"
    expect(formatRelativeTime(twentyFourHoursAgo)).toMatch(/yesterday/i);
  });

  it('23 h ago uses hour unit (just below 24 h boundary)', () => {
    const twentyThreeHoursAgo = new Date(Date.now() - 23 * 60 * 60 * 1000);
    expect(formatRelativeTime(twentyThreeHoursAgo)).toMatch(/23 hours ago/);
  });

  // 7 day boundary
  it('7 days ago uses week unit', () => {
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    // numeric:'auto' in en-US renders -1 week as "last week"
    expect(formatRelativeTime(sevenDaysAgo)).toMatch(/last week/i);
  });

  it('6 days ago uses day unit (just below 7 day boundary)', () => {
    const sixDaysAgo = new Date(Date.now() - 6 * 24 * 60 * 60 * 1000);
    expect(formatRelativeTime(sixDaysAgo)).toMatch(/6 days ago/);
  });

  // 30 day boundary
  it('30 days ago uses month unit', () => {
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    // numeric:'auto' in en-US renders -1 month as "last month"
    expect(formatRelativeTime(thirtyDaysAgo)).toMatch(/last month/i);
  });

  it('29 days ago uses week unit (29 days >= 7 day week threshold)', () => {
    // The week threshold is 7 * 24 * 60 * 60 * 1000. 29 days exceeds it so the
    // helper picks "week" not "day". Math.round(29*86400000 / 604800000) = 4.
    const twentyNineDaysAgo = new Date(Date.now() - 29 * 24 * 60 * 60 * 1000);
    expect(formatRelativeTime(twentyNineDaysAgo)).toMatch(/4 weeks ago/);
  });

  // 365 day boundary
  it('365 days ago uses year unit', () => {
    const threeSixtyFiveDaysAgo = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000);
    // numeric:'auto' in en-US renders -1 year as "last year"
    expect(formatRelativeTime(threeSixtyFiveDaysAgo)).toMatch(/last year/i);
  });

  it('364 days ago uses month unit (364 days >= 30 day month threshold, below 365 day year threshold)', () => {
    // 364 days >= 30 * 24 * 60 * 60 * 1000 (month threshold), so "month" fires before "year".
    // Math.round(364 * 86400000 / (30 * 86400000)) = Math.round(12.13) = 12.
    const threeSixtyFourDaysAgo = new Date(Date.now() - 364 * 24 * 60 * 60 * 1000);
    expect(formatRelativeTime(threeSixtyFourDaysAgo)).toMatch(/12 months ago/);
    expect(formatRelativeTime(threeSixtyFourDaysAgo)).not.toMatch(/year/i);
  });
});

describe('formatRelativeTime - sub-minute range', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-14T12:00:00Z'));
    __setLocaleForTests('en-US');
  });

  it('10 s ago emits "X seconds ago"', () => {
    const tenSecondsAgo = new Date(Date.now() - 10 * 1000);
    expect(formatRelativeTime(tenSecondsAgo)).toMatch(/10 seconds ago/);
  });

  it('45 s ago emits "X seconds ago"', () => {
    const fortyFiveSecondsAgo = new Date(Date.now() - 45 * 1000);
    expect(formatRelativeTime(fortyFiveSecondsAgo)).toMatch(/45 seconds ago/);
  });

  it('10 s in the future emits "in X seconds"', () => {
    const inTenSeconds = new Date(Date.now() + 10 * 1000);
    expect(formatRelativeTime(inTenSeconds)).toMatch(/in 10 seconds/);
  });

  it('value under 500 ms rounds to 0 seconds which yields "now" with numeric:auto', () => {
    // deltaMs < 500 ms -> Math.round(deltaMs / 1000) = 0
    // Intl.RelativeTimeFormat with numeric:'auto' renders format(0, 'second') as "now" in en-US
    const almostNow = new Date(Date.now() + 400);
    expect(formatRelativeTime(almostNow)).toBe('now');
  });
});

describe('the display language is the default locale', () => {
  // Every case above forces a locale through the test hook, so none of them reaches the
  // fallback to the session's language (`i18n.locale`) that production runs on. These clear
  // the hook, switch the global i18n the way the renderer does at boot, and assert German
  // output a machine in any locale cannot produce by default: "Okt" and "vor 2 Stunden".
  const moment = new Date(2026, 9, 12, 23, 4);
  const sameYear = new Date(2026, 9, 13, 12, 0);
  const at = Date.parse('2026-04-14T12:00:00Z');
  const twoHoursLater = at + 2 * 60 * 60_000;

  afterEach(() => {
    // The setup file activates English for every test; put it back for the ones after.
    i18n.activate('en');
  });

  it('formats dates and relative times in the active language when no test locale is forced', () => {
    __setLocaleForTests(undefined);
    i18n.loadAndActivate({ locale: 'de', messages: {} });

    expect(formatMonthDay(moment, sameYear)).toMatch(/Okt/);
    expect(formatTimeAgo(at, twoHoursLater)).toMatch(/vor 2 Stunden/);
  });

  it('follows the active language as it changes, rather than a formatter cached for the previous one', () => {
    __setLocaleForTests(undefined);
    const english = formatMonthDay(moment, sameYear);
    expect(english).toBe('Oct 12');

    i18n.loadAndActivate({ locale: 'de', messages: {} });
    expect(formatMonthDay(moment, sameYear)).toMatch(/Okt/);

    i18n.activate('en');
    expect(formatMonthDay(moment, sameYear)).toBe(english);
  });

  it('lets a forced test locale win over the active language', () => {
    i18n.loadAndActivate({ locale: 'de', messages: {} });
    __setLocaleForTests('en-US');

    expect(formatMonthDay(moment, sameYear)).toBe('Oct 12');
    expect(formatTimeAgo(at, twoHoursLater)).toBe('2 hours ago');
  });
});

describe('formatter cache invalidation', () => {
  it('second __setLocaleForTests call produces output from the new locale, not a stale cache hit', () => {
    // Confirm that switching from en-US to en-GB clears the formatter cache
    // and causes subsequent calls to use the new locale. This specifically guards
    // against a bug where the cache key omits the locale and a stale formatter
    // from the first locale is returned for the second.
    __setLocaleForTests('en-US');
    const usResult = formatDateTime(SAMPLE_ISO);

    __setLocaleForTests('en-GB');
    const gbResult = formatDateTime(SAMPLE_ISO);

    // en-US uses "Apr 14, 2026" style; en-GB uses "14 Apr 2026" style.
    // They must differ -- if the cache were stale, gbResult === usResult.
    expect(gbResult).not.toBe(usResult);
    expect(gbResult.length).toBeGreaterThan(0);

    // A third call with en-GB should return the same value (cache hit on correct locale).
    const gbResultCached = formatDateTime(SAMPLE_ISO);
    expect(gbResultCached).toBe(gbResult);
  });
});
