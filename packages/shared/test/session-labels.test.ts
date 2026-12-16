import { describe, expect, it } from "vitest";
import {
  MAX_SESSION_LABELS,
  SESSION_INBOX_VISIBILITIES,
  normalizeSessionLabel,
  parseSessionInboxVisibility,
  parseSessionLabels,
} from "../src/session-labels.js";

describe("session label metadata", () => {
  it("normalizes slugs and preserves first occurrence order", () => {
    expect(normalizeSessionLabel(" 9_Review.Fix-2 ")).toBe("9_review.fix-2");
    expect(normalizeSessionLabel("a".repeat(32))).toBe("a".repeat(32));
    expect(
      parseSessionLabels([" Z ", "first", "z", "Second", " FIRST "]),
    ).toEqual(["z", "first", "second"]);
    expect(parseSessionLabels([])).toEqual([]);
    expect(parseSessionLabels(undefined)).toBeUndefined();
  });

  it.each(["", ".", "-one", "two words", "café", "a".repeat(33)])(
    "rejects invalid slugs (%j)",
    (label) => {
      expect(normalizeSessionLabel(label)).toBeNull();
      expect(() => parseSessionLabels(["valid", label])).toThrow("labels[1]");
    },
  );

  it("rejects invalid types and bounds the deduplicated list", () => {
    expect(() => parseSessionLabels("one")).toThrow("array of strings");
    expect(() => parseSessionLabels(["one", 2])).toThrow("labels[1]");
    const labels = Array.from(
      { length: MAX_SESSION_LABELS },
      (_, i) => `label-${i}`,
    );
    expect(parseSessionLabels([...labels, " LABEL-0 "])).toEqual(labels);
    expect(() => parseSessionLabels([...labels, "overflow"])).toThrow(
      "16 unique",
    );
  });

  it("accepts only the visibility enum or omission", () => {
    for (const visibility of SESSION_INBOX_VISIBILITIES)
      expect(parseSessionInboxVisibility(visibility)).toBe(visibility);
    expect(parseSessionInboxVisibility(undefined)).toBeUndefined();
    for (const invalid of [null, true, "ACTIVE-ONLY", "hidden"])
      expect(() => parseSessionInboxVisibility(invalid)).toThrow(
        "inboxVisibility",
      );
  });
});
