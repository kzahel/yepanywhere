import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getLogger } from "../../src/logging/logger.js";
import { structuredErrorHandler } from "../../src/middleware/error-handler.js";
import { ProviderMemoryCapacityError } from "../../src/sdk/providers/provider-memory-budget.mjs";

describe("structuredErrorHandler", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("redacts public-share bearer segments from error logs", async () => {
    const secret = "bearer-secret-that-must-not-be-logged";
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const app = new Hono();
    app.get("/public-api/shares/:secret/session", () => {
      throw new Error("failed");
    });
    app.onError(structuredErrorHandler);

    const response = await app.request(`/public-api/shares/${secret}/session`);
    const logged = log.mock.calls.flat().join(" ");

    expect(response.status).toBe(500);
    expect(logged).toContain("/public-api/shares/[redacted]/session");
    expect(logged).not.toContain(secret);
  });

  it("logs a memory refusal before answering 503", async () => {
    const warn = vi
      .spyOn(getLogger(), "warn")
      .mockImplementation(() => undefined);
    const app = new Hono();
    app.post("/public-api/shares/:secret/resume", () => {
      throw new ProviderMemoryCapacityError("no headroom");
    });
    app.onError(structuredErrorHandler);

    const response = await app.request("/public-api/shares/s3cret/resume", {
      method: "POST",
    });

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: "no headroom",
      code: "capacity_unavailable",
    });
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      {
        event: "provider_memory_capacity_refused",
        method: "POST",
        path: "/public-api/shares/[redacted]/resume",
        code: "capacity_unavailable",
        error: "no headroom",
      },
      expect.any(String),
    );
  });
});
