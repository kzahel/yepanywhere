import type { ScheduleWhen } from "./types.js";

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
// A leap-day expression can have an eight-year gap at a non-leap century.
const SEARCH_DAYS = 8 * 366;
const CADENCE_SAMPLE_SIZE = 12;
export const MIN_RECURRING_INTERVAL_MS = 5 * MINUTE_MS;
/** A deadline later than this is recorded missed and never run late. */
export const MAX_LATE_MS = MINUTE_MS;

const MONTH_NAMES = [
  "JAN",
  "FEB",
  "MAR",
  "APR",
  "MAY",
  "JUN",
  "JUL",
  "AUG",
  "SEP",
  "OCT",
  "NOV",
  "DEC",
];
const WEEKDAY_NAMES = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];

function parseField(
  field: string,
  min: number,
  max: number,
  names: readonly string[] = [],
): number[] {
  const parseValue = (value: string) => {
    if (/^[0-9]+$/.test(value)) return Number(value);
    const index = names.indexOf(value.toUpperCase());
    return index === -1 ? NaN : index + min;
  };
  const values = new Set<number>();
  for (const item of field.split(",")) {
    const match = /^(\*|[A-Za-z0-9]+(?:-[A-Za-z0-9]+)?)(?:\/([0-9]+))?$/.exec(
      item,
    );
    if (!match) throw new RangeError(`Invalid cron field: ${field}`);
    const [, range = "", stepText] = match;
    const [startText, endText] = range.split("-");
    const start = range === "*" ? min : parseValue(startText ?? "");
    const end = range === "*" ? max : parseValue(endText ?? startText ?? "");
    const step = Number(stepText ?? 1);
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < min ||
      end > max ||
      start > end ||
      !Number.isSafeInteger(step) ||
      step < 1 ||
      (stepText !== undefined && range !== "*" && endText === undefined)
    ) {
      throw new RangeError(`Invalid cron field: ${field}`);
    }
    for (let value = start; value <= end; value += step) {
      values.add(value);
    }
  }
  return [...values].sort((a, b) => a - b);
}

function wallTime(
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0,
  second = 0,
): number {
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, 0);
  return date.getTime();
}

/**
 * Parse a 5-field expression: numbers, `*`, ranges, `*`- or range-based steps,
 * lists, and English month/weekday names. Throws RangeError otherwise.
 */
export function parseCronExpression(expression: string) {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5)
    throw new RangeError(
      "Use a 5-field cron expression: minute hour day-of-month month day-of-week",
    );
  const [
    minuteField = "",
    hourField = "",
    domField = "",
    monthField = "",
    dowField = "",
  ] = fields;
  return {
    minutes: parseField(minuteField, 0, 59),
    hours: parseField(hourField, 0, 23),
    days: parseField(domField, 1, 31),
    months: parseField(monthField, 1, 12, MONTH_NAMES),
    weekdays: parseField(dowField, 0, 7, WEEKDAY_NAMES).map((day) => day % 7),
    bothDaysRestricted: domField !== "*" && dowField !== "*",
  };
}

/** Throws RangeError unless the runtime knows this IANA zone name. */
export function assertIanaTimeZone(timezone: string): void {
  // Intl also accepts numeric offset identifiers on newer runtimes.
  if (!/^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/.test(timezone))
    throw new RangeError("Use an IANA time zone such as Europe/Berlin");
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
  } catch {
    throw new RangeError("Use an IANA time zone such as Europe/Berlin");
  }
}

function cronSearch(expression: string, timezone: string) {
  const { minutes, hours, days, months, weekdays, bothDaysRestricted } =
    parseCronExpression(expression);
  assertIanaTimeZone(timezone);
  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone,
    calendar: "iso8601",
    numberingSystem: "latn",
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  });

  function localTime(ms: number): number {
    const parts = Object.fromEntries(
      formatter.formatToParts(ms).map(({ type, value }) => [type, value]),
    );
    return wallTime(
      Number(parts.year),
      Number(parts.month),
      Number(parts.day),
      Number(parts.hour),
      Number(parts.minute),
      Number(parts.second),
    );
  }

  return (afterMs: number): number | null => {
    if (!Number.isFinite(afterMs))
      throw new RangeError("Invalid cron reference");
    const start = Math.floor(localTime(afterMs) / DAY_MS) * DAY_MS;
    for (let offset = 0; offset < SEARCH_DAYS; offset++) {
      const day = start + offset * DAY_MS;
      const date = new Date(day);
      if (!months.includes(date.getUTCMonth() + 1)) continue;
      const dom = days.includes(date.getUTCDate());
      const dow = weekdays.includes(date.getUTCDay());
      const matchesDay = bothDaysRestricted ? dom || dow : dom && dow;
      if (!matchesDay) continue;

      // Probe the offsets around this civil date, including both sides of a
      // transition. Round-trip each candidate to discard nonexistent times.
      const offsets = new Set<number>();
      for (
        let probe = day - DAY_MS;
        probe <= day + 2 * DAY_MS;
        probe += DAY_MS / 2
      ) {
        offsets.add(localTime(probe) - probe);
      }
      const earliestFirst = [...offsets].sort((a, b) => b - a);
      const smallestOffset = Math.min(...earliestFirst);
      for (const hour of hours) {
        for (const minute of minutes) {
          const wall = day + (hour * 60 + minute) * MINUTE_MS;
          if (wall - smallestOffset <= afterMs) continue;
          for (const zoneOffset of earliestFirst) {
            const instant = wall - zoneOffset;
            if (localTime(instant) !== wall) continue;
            if (instant > afterMs) return instant;
            // A repeated local time belongs to its first instant, even if
            // that instant is before the caller's reference.
            break;
          }
        }
      }
    }
    return null;
  };
}

export function nextCronRun(
  expression: string,
  timezone: string,
  afterMs: number,
): number | null {
  return cronSearch(expression, timezone)(afterMs);
}

export function parseScheduleAt(at: string): number {
  const match =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d+)?(Z|([+-])(\d{2}):(\d{2}))$/i.exec(
      at,
    );
  if (!match || match[0] !== at) {
    throw new RangeError(
      "Schedule time requires RFC 3339 with an explicit offset",
    );
  }
  const [, y, m, d, h, min, s, fraction, , sign, zoneHours, zoneMinutes] =
    match;
  const year = Number(y);
  const month = Number(m);
  const day = Number(d);
  const hour = Number(h);
  const minute = Number(min);
  const second = Number(s);
  const offsetHours = Number(zoneHours ?? 0);
  const offsetMinutes = Number(zoneMinutes ?? 0);
  const wall = wallTime(year, month, day, hour, minute, second);
  const date = new Date(wall);
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() + 1 !== month ||
    date.getUTCDate() !== day ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    offsetHours > 23 ||
    offsetMinutes > 59
  ) {
    throw new RangeError("Invalid RFC 3339 schedule time");
  }
  const millis = Number((fraction?.slice(1) ?? "").padEnd(3, "0").slice(0, 3));
  const offset = (offsetHours * 60 + offsetMinutes) * MINUTE_MS;
  return wall + millis - (sign === "-" ? -offset : offset);
}

/** Validate a new deadline and return its first occurrence in epoch milliseconds. */
export function validateScheduleWhen(
  when: ScheduleWhen,
  nowMs: number,
): number {
  if (when.kind === "once") {
    const at = parseScheduleAt(when.at);
    if (at < nowMs) throw new RangeError("Schedule time is in the past");
    return at;
  }

  const findNext = cronSearch(when.expression, when.timezone);
  const first = findNext(nowMs);
  if (first === null) throw new RangeError("Cron has no upcoming occurrence");
  let previous = first;
  for (let count = 1; count < CADENCE_SAMPLE_SIZE; count++) {
    const next = findNext(previous);
    if (next === null) break;
    if (next - previous < MIN_RECURRING_INTERVAL_MS) {
      throw new RangeError(
        "Recurring schedules must be at least 5 minutes apart",
      );
    }
    previous = next;
  }
  return first;
}
