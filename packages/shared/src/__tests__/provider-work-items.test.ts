import { expect, it } from "vitest";
import { normalizeProviderWorkItems } from "../session-liveness.js";

it("keeps an absent wake timeout apart from an unknown one", () => {
  const timeouts = [null, 300, undefined, 0, "300", Infinity, NaN].map(
    (notificationTimeoutSeconds) => ({
      id: "call",
      kind: "shell",
      label: "make",
      source: "test",
      lastProgressAt: "2026-12-31T12:00:00.000Z",
      notificationTimeoutSeconds,
    }),
  );
  const items = normalizeProviderWorkItems(timeouts) ?? [];
  expect(items.map((item) => item.notificationTimeoutSeconds)).toEqual([
    null,
    300,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
  ]);
  expect(items[0]?.lastProgressAt).toBe("2026-12-31T12:00:00.000Z");
  // Servers before these fields send neither.
  expect(
    normalizeProviderWorkItems([{ id: "old", kind: "shell", source: "test" }]),
  ).toEqual([{ id: "old", kind: "shell", label: "old", source: "test" }]);
});

it("accepts only a full ISO time as progress", () => {
  const times = [
    "2026-12-31T12:00:00Z",
    "2026-12-31T12:00:00.123+01:00",
    "12",
    "2026-12-31",
    "2026-12-31T12:00:00",
    "2026-99-31T12:00:00Z",
    `2026-12-31T12:00:00.${"0".repeat(600)}Z`,
    1_798_700_000_000,
  ];
  const items = normalizeProviderWorkItems(
    times.map((lastProgressAt) => ({
      id: "call",
      kind: "shell",
      source: "test",
      lastProgressAt,
    })),
  );
  expect(items?.map((item) => item.lastProgressAt)).toEqual([
    ...times.slice(0, 2),
    ...Array(6).fill(undefined),
  ]);
});
