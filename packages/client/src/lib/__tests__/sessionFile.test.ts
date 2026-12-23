// @vitest-environment node
import { describe, expect, it } from "vitest";
import { extractSessionIdFromFileEvent } from "../sessionFile";

describe("session file events", () => {
  it("extracts a regular session ID from its filename", () => {
    expect(
      extractSessionIdFromFileEvent({
        provider: "claude",
        relativePath: "project-hash/session-1.jsonl",
      }),
    ).toBe("session-1");
  });
});
