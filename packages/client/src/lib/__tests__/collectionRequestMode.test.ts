// @vitest-environment node
import { describe, expect, it } from "vitest";
import { collectionRequestMode } from "../collectionRequestMode";
import { asClientSummarySourceKey } from "../clientSummaryStore";

const SOURCE = asClientSummarySourceKey("host:request-mode-test");
const OTHER_SOURCE = asClientSummarySourceKey("host:request-mode-other");

describe("collectionRequestMode", () => {
  it("reads retained summaries except for a search query", () => {
    const currentSourceKey = () => SOURCE;
    expect(collectionRequestMode(SOURCE, { currentSourceKey })).toBe(
      "retained",
    );
    expect(
      collectionRequestMode(SOURCE, {
        searchQuery: "needle",
        currentSourceKey,
      }),
    ).toBe("complete");
  });

  it("abandons a request whose source changed before it started", () => {
    expect(() =>
      collectionRequestMode(SOURCE, { currentSourceKey: () => OTHER_SOURCE }),
    ).toThrow("Session source changed");
  });
});
