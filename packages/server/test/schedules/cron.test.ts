import { describe, expect, it } from "vitest";
import {
  MIN_RECURRING_INTERVAL_MS,
  nextCronRun,
  parseScheduleAt,
  validateScheduleWhen,
} from "../../src/schedules/index.js";

const next = (expression: string, after: string, timezone = "UTC") =>
  nextCronRun(expression, timezone, Date.parse(after));

describe("cron deadlines", () => {
  it("combines ranges, steps and lists, treating 0 and 7 as Sunday", () => {
    const expression = "5,10-20/5 8-12/2 * 1,3 0,7";
    expect(next(expression, "2026-01-04T08:10:00Z")).toBe(
      Date.parse("2026-01-04T08:15:00Z"),
    );
    expect(next(expression, "2026-01-25T12:20:00.001Z")).toBe(
      Date.parse("2026-03-01T08:05:00Z"),
    );
  });

  it("accepts named weekday and month ranges from the v0 contract", () => {
    expect(next("30 7 1-15 JAN-MAR MON-FRI", "2026-02-15T08:00:00Z")).toBe(
      Date.parse("2026-02-16T07:30:00Z"),
    );
  });

  it("matches either restricted day field, or the only restricted field", () => {
    expect(next("0 8 15 * 1", "2026-01-04T10:00:00Z")).toBe(
      Date.parse("2026-01-05T08:00:00Z"),
    );
    expect(next("0 8 15 * 1", "2026-01-13T10:00:00Z")).toBe(
      Date.parse("2026-01-15T08:00:00Z"),
    );
    expect(next("0 8 15 * *", "2026-01-04T10:00:00Z")).toBe(
      Date.parse("2026-01-15T08:00:00Z"),
    );
  });

  it("skips a missing civil hour and uses the earlier instant of a repeated hour", () => {
    const zone = "America/New_York";
    expect(next("30 2 * * *", "2026-03-08T05:00:00Z", zone)).toBe(
      Date.parse("2026-03-09T06:30:00Z"),
    );
    const fallBack = "2026-11-01T05:30:00Z";
    expect(next("30 1 * * *", "2026-11-01T05:29:59Z", zone)).toBe(
      Date.parse(fallBack),
    );
    expect(next("30 1 * * *", fallBack, zone)).toBe(
      Date.parse("2026-11-02T06:30:00Z"),
    );
  });

  it("handles a half-hour DST gap and a date skipped by a time zone", () => {
    expect(
      next("15 2 * * *", "2026-10-03T15:00:00Z", "Australia/Lord_Howe"),
    ).toBe(Date.parse("2026-10-04T15:15:00Z"));
    expect(next("0 9 * * *", "2011-12-29T19:00:00Z", "Pacific/Apia")).toBe(
      Date.parse("2011-12-30T19:00:00Z"),
    );
  });

  it("bounds impossible dates and can cross a non-leap century", () => {
    expect(next("0 0 30 2 *", "2026-01-01T00:00:00Z")).toBeNull();
    expect(next("0 0 29 2 *", "2096-02-29T00:00:00Z")).toBe(
      Date.parse("2104-02-29T00:00:00Z"),
    );
  });

  it.each([
    "",
    "* * * *",
    "* * * * * *",
    "-1 * * * *",
    "60 * * * *",
    "0 24 * * *",
    "0 0 0 * *",
    "0 0 * 13 *",
    "0 0 * * 8",
    "5-1 * * * *",
    "1/2 * * * *",
    "*/0 * * * *",
    "1, * * * *",
    "1.5 * * * *",
  ])("rejects invalid cron %j", (expression) => {
    expect(() => next(expression, "2026-01-01T00:00:00Z")).toThrow(RangeError);
  });

  it.each(["Mars/Olympus", "", "+02:00"])(
    "rejects invalid IANA zone %j",
    (zone) => {
      expect(() => next("0 0 * * *", "2026-01-01T00:00:00Z", zone)).toThrow(
        RangeError,
      );
    },
  );

  it("checks multiple consecutive occurrences against the five-minute floor", () => {
    const start = Date.parse("2026-01-01T00:01:00Z");
    for (const expression of [
      "* * * * *",
      "*/2 * * * *",
      "0,10,12 * * * *",
      "0,58 * * * *",
    ]) {
      expect(() =>
        validateScheduleWhen(
          { kind: "cron", expression, timezone: "UTC" },
          start,
        ),
      ).toThrow(/at least 5 minutes/);
    }
    expect(
      validateScheduleWhen(
        { kind: "cron", expression: "*/5 * * * *", timezone: "UTC" },
        start,
      ),
    ).toBe(Date.parse("2026-01-01T00:00:00Z") + MIN_RECURRING_INTERVAL_MS);
  });
});

describe("one-shot timestamps", () => {
  it("preserves the supplied instant and rejects a deadline in the past", () => {
    const at = "2028-02-29T10:02:03.456789+05:45";
    const expected = Date.parse("2028-02-29T04:17:03.456Z");
    expect(parseScheduleAt(at)).toBe(expected);
    expect(parseScheduleAt("2026-12-31T22:00:00-03:00")).toBe(
      Date.parse("2027-01-01T01:00:00Z"),
    );
    expect(validateScheduleWhen({ kind: "once", at }, expected)).toBe(expected);
    expect(() =>
      validateScheduleWhen({ kind: "once", at }, expected + 1),
    ).toThrow(/past/);
  });

  it.each([
    "2027-02-29T10:00:00Z",
    "2026-01-01T24:00:00Z",
    "2026-01-01T10:60:00Z",
    "2026-01-01T10:00:00",
    "2026-01-01T10:00Z",
    "2026-01-01 10:00:00Z",
    "2026-01-01T10:00:00+24:00",
    "2026-01-01T10:00:00+05:60",
    "2026-01-01T10:00:00Z\n",
  ])("rejects invalid one-shot timestamp %j", (at) => {
    expect(() => parseScheduleAt(at)).toThrow(RangeError);
  });
});
