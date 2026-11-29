import { CODEX_PAGINATED_ROLLOUT_LINEAGE_CAPABILITY } from "@yep-anywhere/shared";
import { describe, expect, it } from "vitest";
import {
  getUnifiedSessionForkAvailability,
  supportsUnifiedSessionFork,
} from "../sessionForkAvailability";

describe("supportsUnifiedSessionFork", () => {
  it("requires the provider primitive", () => {
    expect(supportsUnifiedSessionFork(undefined, true)).toBe(true);
    expect(supportsUnifiedSessionFork(undefined, false)).toBe(false);
  });

  it("requires reference-backed history support for Codex providers", () => {
    const oldServer = {
      capabilities: [],
    };
    const capableServer = {
      capabilities: [CODEX_PAGINATED_ROLLOUT_LINEAGE_CAPABILITY],
    };

    expect(getUnifiedSessionForkAvailability(oldServer, true, "codex")).toEqual(
      {
        available: false,
        reason: "server-missing-codex-lineage",
      },
    );
    expect(supportsUnifiedSessionFork(oldServer, true, "codex-oss")).toBe(
      false,
    );
    expect(supportsUnifiedSessionFork(capableServer, true, "codex")).toBe(true);
    expect(supportsUnifiedSessionFork(oldServer, true, "claude")).toBe(true);
  });
});
