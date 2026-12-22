import { describe, expect, it } from "vitest";
import { providerSupportsBoundedTurnSearch } from "../src/session-content-search.js";

describe("bounded Pi turn search", () => {
  it("requires the server's affirmative advertisement", () => {
    expect(providerSupportsBoundedTurnSearch("pi", true)).toBe(true);
    expect(providerSupportsBoundedTurnSearch("pi", false)).toBe(false);
    expect(providerSupportsBoundedTurnSearch("pi")).toBe(false);
    expect(providerSupportsBoundedTurnSearch("claude")).toBe(true);
    expect(providerSupportsBoundedTurnSearch("codex")).toBe(true);
  });
});
