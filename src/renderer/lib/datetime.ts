import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/runtime-macro';
import { formatDuration } from '../utils/format-session';

type DateLike = Date | string | number | null | undefined;

let testLocaleOverride: string | undefined;

/**
 * The display language, so dates and relative times read in the same language
 * as the rest of the UI. A packaged build ships only Chromium's en-US locale, so
 * English already formatted as en-US there before the app had a language.
 */
function getLocale(): string | undefined {
  return testLocaleOverride ?? (i18n.locale || undefined);
}

/** Test-only seam: force a locale for deterministic assertions. Pass undefined to restore. */
export function __setLocaleForTests(locale: string | undefined): void {
  testLocaleOverride = locale;
  formatterCache.clear();
  relativeFormatterCache.clear();
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();
const relativeFormatterCache = new Map<string, Intl.RelativeTimeFormat>();

function getDateTimeFormatter(options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const locale = getLocale();
  const key = `${locale ?? ''}|${JSON.stringify(options)}`;
  let formatter = formatterCache.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, options);
    formatterCache.set(key, formatter);
  }
  return formatter;
}

function getRelativeFormatter(style: Intl.RelativeTimeFormatStyle = 'long'): Intl.RelativeTimeFormat {
  const locale = getLocale();
  const key = `${locale ?? ''}|${style}`;
  let formatter = relativeFormatterCache.get(key);
  if (!formatter) {
    formatter = new Intl.RelativeTimeFormat(locale, { numeric: 'auto', style });
    relativeFormatterCache.set(key, formatter);
  }
  return formatter;
}

function toDate(value: DateLike): Date | null {
  if (value == null) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Medium date + medium time in the user's system locale. */
export function formatDateTime(value: DateLike): string {
  const date = toDate(value);
  if (!date) return '';
  return getDateTimeFormatter({ dateStyle: 'medium', timeStyle: 'medium' }).format(date);
}

/** Short date + short time in the user's system locale. Used for compact timelines. */
export function formatShortDateTime(value: DateLike): string {
  const date = toDate(value);
  if (!date) return '';
  return getDateTimeFormatter({ dateStyle: 'short', timeStyle: 'short' }).format(date);
}

/**
 * Month, day and time: "Oct 12, 11:04 PM", with the year when it is not the
 * current one. For a table or strip where every row is a recent moment.
 */
export function formatMonthDayTime(value: DateLike, now: Date = new Date()): string {
  return formatMonthDayWith(value, now, { hour: 'numeric', minute: '2-digit' });
}

/** Month and day: "Oct 12", with the year when it is not the current one. */
export function formatMonthDay(value: DateLike, now: Date = new Date()): string {
  return formatMonthDayWith(value, now, {});
}

function formatMonthDayWith(value: DateLike, now: Date, timeOptions: Intl.DateTimeFormatOptions): string {
  const date = toDate(value);
  if (!date) return '';
  const year = date.getFullYear() === now.getFullYear() ? undefined : 'numeric';
  return getDateTimeFormatter({ year, month: 'short', day: 'numeric', ...timeOptions }).format(date);
}

/** Medium date only. */
export function formatDate(value: DateLike): string {
  const date = toDate(value);
  if (!date) return '';
  return getDateTimeFormatter({ dateStyle: 'medium' }).format(date);
}

/** Numeric date only ("11/14/2023", "14.11.2023"), for a narrow card or list row. */
export function formatNumericDate(value: DateLike): string {
  const date = toDate(value);
  if (!date) return '';
  return getDateTimeFormatter({}).format(date);
}

/** Medium time only. 24-hour in locales that use it, 12-hour otherwise. */
export function formatTime(value: DateLike): string {
  const date = toDate(value);
  if (!date) return '';
  return getDateTimeFormatter({ timeStyle: 'medium' }).format(date);
}

/** Short time only ("11:38 AM", "11:38"), with no seconds. */
export function formatShortTime(value: DateLike): string {
  const date = toDate(value);
  if (!date) return '';
  return getDateTimeFormatter({ timeStyle: 'short' }).format(date);
}

/** Whether two moments fall on the same day in the user's local time. */
export function isSameLocalDay(first: DateLike, second: DateLike): boolean {
  const firstDate = toDate(first);
  const secondDate = toDate(second);
  if (!firstDate || !secondDate) return false;
  return firstDate.getFullYear() === secondDate.getFullYear()
    && firstDate.getMonth() === secondDate.getMonth()
    && firstDate.getDate() === secondDate.getDate();
}

/**
 * A recent moment by the clock: "10:44" today, "yesterday 18:20" the day
 * before, and a short date and time before that. Day boundaries are the
 * user's local ones.
 */
export function formatClockTime(value: DateLike, now: Date = new Date()): string {
  const date = toDate(value);
  if (!date) return '';
  const time = getDateTimeFormatter({ timeStyle: 'short' }).format(date);
  const daysAgo = localDaysBetween(date, now);
  if (daysAgo === 0) return time;
  if (daysAgo === 1) return `${getRelativeFormatter().format(-1, 'day')} ${time}`;
  return formatShortDateTime(date);
}

/**
 * When an artifact was published: "5:12 PM" today, "Nov 28, 5:08 PM" on an earlier day (task
 * #1248). A clock time, not a time ago: two publishes minutes apart read the same as "2 hours ago"
 * once an hour has passed, and the time is what tells them apart.
 */
export function formatPublishTime(value: DateLike, now: Date = new Date()): string {
  const date = toDate(value);
  if (!date) return '';
  return localDaysBetween(date, now) === 0 ? getDateTimeFormatter({ timeStyle: 'short' }).format(date) : formatMonthDayTime(date, now);
}

/** Whole local calendar days from `earlier` to `later`, by the user's own day boundaries. */
function localDaysBetween(earlier: Date, later: Date): number {
  const startOfDay = (moment: Date) => new Date(moment.getFullYear(), moment.getMonth(), moment.getDate()).getTime();
  return Math.round((startOfDay(later) - startOfDay(earlier)) / (24 * 60 * 60 * 1000));
}

const RELATIVE_UNITS: Array<{ unit: Intl.RelativeTimeFormatUnit; unitMs: number }> = [
  { unit: 'year', unitMs: 365 * 24 * 60 * 60 * 1000 },
  { unit: 'month', unitMs: 30 * 24 * 60 * 60 * 1000 },
  { unit: 'week', unitMs: 7 * 24 * 60 * 60 * 1000 },
  { unit: 'day', unitMs: 24 * 60 * 60 * 1000 },
  { unit: 'hour', unitMs: 60 * 60 * 1000 },
  { unit: 'minute', unitMs: 60 * 1000 },
  { unit: 'second', unitMs: 1000 },
];

/** "5 minutes ago", "in 2 hours", "now". Uses the largest unit that fits the delta. */
export function formatRelativeTime(value: DateLike): string {
  const date = toDate(value);
  if (!date) return '';
  const deltaMs = date.getTime() - Date.now();
  const absMs = Math.abs(deltaMs);
  const formatter = getRelativeFormatter();
  for (const { unit, unitMs } of RELATIVE_UNITS) {
    if (absMs >= unitMs || unit === 'second') {
      return formatter.format(Math.round(deltaMs / unitMs), unit);
    }
  }
  return '';
}

/** A spread of counts that covers every language's plural forms. */
const RELATIVE_SAMPLE_COUNTS = [1, 2, 3, 4, 5, 6, 11, 12, 21, 23, 59, 99];
/** Years have no larger unit to stop at, so their samples stop here. */
const RELATIVE_YEAR_SAMPLE_MAX = 99;

/**
 * The largest count `formatRelativeTime` prints in the unit at `unitIndex`. It uses a unit only
 * below the next larger one and rounds, so the count reaches the larger unit's length, rounded:
 * 6.6 days prints "7 days ago".
 */
function relativeUnitMaxCount(unitIndex: number): number {
  if (unitIndex === 0) return RELATIVE_YEAR_SAMPLE_MAX;
  return Math.round(RELATIVE_UNITS[unitIndex - 1].unitMs / RELATIVE_UNITS[unitIndex].unitMs);
}

/**
 * Past relative times `formatRelativeTime` can print, in the session's language: "now", then
 * each unit at a spread of counts that covers its plural forms and at the largest count it
 * reaches. A column sized to the widest of these fits any date it shows, whatever the language.
 */
export function relativeTimeSamples(): string[] {
  const formatter = getRelativeFormatter();
  const samples: string[] = [formatter.format(0, 'second')];
  RELATIVE_UNITS.forEach(({ unit }, unitIndex) => {
    const maxCount = relativeUnitMaxCount(unitIndex);
    const counts = new Set([...RELATIVE_SAMPLE_COUNTS.filter((count) => count <= maxCount), maxCount]);
    for (const count of counts) samples.push(formatter.format(-count, unit));
  });
  return samples;
}

const MINUTE_MS = 60 * 1000;

/**
 * How long before `now` a moment was: "just now" under a minute, then "37
 * minutes ago", "2 hours ago", "yesterday". Whole units, rounded down, so a
 * label that ticks once a minute never runs ahead of the clock. Unlike
 * `formatRelativeTime` it never says "now" on its own, which after a link
 * reads as an instruction. `narrow` is "16m ago", for a place too small for the words.
 */
export function formatTimeAgo(value: DateLike, now: number = Date.now(), style: 'long' | 'narrow' = 'long'): string {
  const date = toDate(value);
  if (!date) return '';
  const elapsedMs = now - date.getTime();
  if (elapsedMs < MINUTE_MS) return i18n._(msg`just now`);
  const formatter = getRelativeFormatter(style);
  for (const { unit, unitMs } of RELATIVE_UNITS) {
    if (elapsedMs >= unitMs) return formatter.format(-Math.floor(elapsedMs / unitMs), unit);
  }
  return '';
}

/** Elapsed duration between two instants, in `formatDuration`'s "1h 30m" format. */
export function formatDurationBetween(start: DateLike, end: DateLike): string {
  const startDate = toDate(start);
  const endDate = toDate(end);
  if (!startDate || !endDate) return '';
  return formatDuration(Math.max(0, endDate.getTime() - startDate.getTime()));
}
