import { expect, it } from "vitest";
import { normalizeProviderWorkItems } from "../session-liveness.js";

it("keeps an absent wake timeout apart from an unknown one", () => {
  const timeouts = [null, 300, undefined, 0, "300"].map(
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
  ]);
  expect(items[0]?.lastProgressAt).toBe("2026-12-31T12:00:00.000Z");
  // Servers before these fields send neither.
  expect(
    normalizeProviderWorkItems([{ id: "old", kind: "shell", source: "test" }]),
  ).toEqual([{ id: "old", kind: "shell", label: "old", source: "test" }]);
});
