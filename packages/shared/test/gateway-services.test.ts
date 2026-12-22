import { describe, expect, it } from "vitest";
import {
  MAX_GATEWAY_SERVICE_API_KEY_LENGTH,
  parseGatewayServices,
} from "../src/gateway-services.js";

describe("gateway service API key", () => {
  const parse = (apiKey?: unknown) =>
    parseGatewayServices([
      { id: "vllm", url: "http://127.0.0.1:8001", apiKey },
    ])?.[0];

  it("keeps a trimmed key and omits a blank one", () => {
    expect(parse("  sk-one\n")?.apiKey).toBe("sk-one");
    for (const blank of [undefined, "", "   "]) {
      expect(parse(blank)).not.toHaveProperty("apiKey");
    }
  });

  it("rejects a key no Authorization header could carry", () => {
    for (const unusable of [
      "sk\none",
      "sk\r\nX-Injected: 1",
      "sk\u0000",
      "sk\u007f",
      "clé",
      42,
      null,
      "k".repeat(MAX_GATEWAY_SERVICE_API_KEY_LENGTH + 1),
    ]) {
      expect(parse(unusable)).toBeUndefined();
    }
    const longest = "k".repeat(MAX_GATEWAY_SERVICE_API_KEY_LENGTH);
    expect(parse(longest)?.apiKey).toBe(longest);
  });
});
