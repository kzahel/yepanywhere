import { describe, expect, it } from "vitest";
import { resolveSteerNowDefault } from "../src/index.js";

describe("resolveSteerNowDefault", () => {
  const defaults = {
    steerNowDefault: true,
    steerNowDefaultByProvider: { "claude-gateway": false },
  };

  it("prefers the provider's override, else inherits the global default", () => {
    expect(resolveSteerNowDefault(defaults, "claude-gateway")).toBe(false);
    expect(resolveSteerNowDefault(defaults, "claude")).toBe(true);
    expect(resolveSteerNowDefault({ steerNowDefault: false }, "claude")).toBe(
      false,
    );
    expect(resolveSteerNowDefault(undefined, undefined)).toBe(true);
  });
});
