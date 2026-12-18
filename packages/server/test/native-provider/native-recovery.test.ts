import { join } from "node:path";
import { parseNativeSessionId } from "@yep-anywhere/shared";
import { afterEach, describe, expect, it } from "vitest";
import { readAntigravityLatestTerminalStatus } from "../../src/sessions/antigravity-runtime-status.js";
import { nativeFixture } from "./fixture.js";
import { providers } from "./selection.js";

let fixture: Awaited<ReturnType<typeof nativeFixture>> | undefined;
afterEach(async (context) => {
  if (fixture && context.task.result?.state === "fail")
    console.info(
      JSON.stringify({
        provider: fixture.provider,
        state: fixture.proc.state,
        modelRequests: fixture.model.requests.length,
        events: fixture.events.slice(-12).map((message) => ({
          type: message.type,
          subtype: message.subtype,
          error:
            message.type === "error"
              ? JSON.stringify(message).slice(0, 4000)
              : undefined,
        })),
        errors: fixture.errors.map((error) => error.message),
        diagnostics: fixture.diagnostics.slice(-12),
        nativeDiagnostics: fixture.nativeDiagnostics,
      }),
    );
  await fixture?.close();
  fixture = undefined;
});

describe.each(providers)("native retry: %s", (provider) => {
  // GenAI backoff and Grok startup/retry hit 5s locally (Grok under the
  // full-workspace/all-provider run); retain 2x that observed bound.
  it("retries original input after a controlled rate limit and persists the reply", {
    // Linux runs 42060535825 / 42063066589: Antigravity retry max 13.063s
    // -> 30s (2.30x); Pi max 3.272s -> 8s (2.44x). Mac triple-suite overlap
    // (2026-11-05) measures Grok retry at 5.613s -> 15s (2.67x).
    // Semantic native retry behavior remains unchanged.
    timeout:
      provider === "antigravity"
        ? 30_000
        : provider === "opencode"
          ? // Linux two/four-worker controls exhausted 5s; the two-worker run
            // already observed the real retry. Startup/backoff get 4x that floor.
            20_000
          : provider === "grok"
            ? 15_000
            : provider === "pi"
              ? 8_000
              : 5_000,
  }, async () => {
    const f = await nativeFixture(provider);
    fixture = f;
    const refused = await f.model.next();
    refused.fail(429, "OWNED_TRANSIENT_RATE_LIMIT", { "retry-after": "0" });
    const retried = await f.model.next();
    expect(JSON.stringify(retried.body).includes("INITIAL_NATIVE_INPUT")).toBe(
      true,
    );
    retried.finish("RATE_LIMIT_RECOVERED");
    await f.output("RATE_LIMIT_RECOVERED");
    await f.idle();
    expect(f.model.requests).toHaveLength(2);
    await f.stop();
    expect(
      JSON.stringify(await f.history()).includes("RATE_LIMIT_RECOVERED"),
    ).toBe(true);
    await f.close();
    expect(f.errors).toEqual([]);
    const errors = f.events.filter((m) => m.type === "error");
    if (provider === "codex") {
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({
        codexWillRetry: true,
        error: "Reconnecting... 1/5",
      });
    } else if (provider === "codex-oss") {
      expect(errors).toHaveLength(1);
      expect(errors[0]?.error).toContain("Reconnecting... 1/5");
    } else expect(errors).toEqual([]);
    expect(f.diagnostics).toEqual([]);
    expect(f.model.failures).toEqual([]);
  });
});

describe.runIf(providers.includes("antigravity"))(
  "native terminal quota exhaustion: antigravity",
  () => {
    it("surfaces HTTP 429 QUOTA_EXHAUSTED as terminal rate_limit live and on cold DB recovery, then clears on follow-up", {
      timeout: 30_000,
    }, async () => {
      const f = await nativeFixture("antigravity");
      fixture = f;
      // Turn 1 succeeds normally: must not set terminal runtime status.
      const first = await f.model.next();
      first.finish("FIRST_TURN_OK");
      await f.output("FIRST_TURN_OK");
      await f.idle();
      expect(f.proc.getInfo().providerRuntimeStatus).toBeNull();
      const native = {
        family: "antigravity" as const,
        id: parseNativeSessionId(f.nativeId()),
        storageScope: join(
          f.environment.GEMINI_HOME!,
          "antigravity-cli",
          "conversations",
        ),
      };
      expect(await readAntigravityLatestTerminalStatus(native)).toBeNull();

      // Turn 2 hits Google RPC HTTP 429 QUOTA_EXHAUSTED.
      const resetAt = "2026-12-16T07:12:47Z";
      const quotaMsg =
        "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 134h34m6s.";
      expect(f.proc.queueMessage({ text: "DO_WORK" }).success).toBe(true);
      const exhausted = await f.model.next();
      exhausted.failJson(429, {
        error: {
          code: 429,
          message: quotaMsg,
          status: "RESOURCE_EXHAUSTED",
          details: [
            {
              "@type": "type.googleapis.com/google.rpc.ErrorInfo",
              reason: "QUOTA_EXHAUSTED",
              domain: "cloudcode-pa.googleapis.com",
              metadata: {
                model: "gemini-3.8-flash-high",
                quotaResetDelay: "134h34m6s",
                quotaResetTimeStamp: resetAt,
                uiMessage: "true",
              },
            },
            {
              "@type": "type.googleapis.com/google.rpc.RetryInfo",
              retryDelay: "484446s",
            },
          ],
        },
      });

      await f.idle();

      const liveStatus = f.proc.getInfo().providerRuntimeStatus;
      expect(liveStatus).toMatchObject({
        kind: "terminal",
        provider: "antigravity",
        reason: "rate_limit",
        source: "antigravity.db.error_step",
        message: quotaMsg,
      });
      expect(
        liveStatus?.kind === "terminal" ? liveStatus.details : "",
      ).toContain(`Quota resets at ${resetAt}`);

      const coldStatus = await readAntigravityLatestTerminalStatus(native);
      expect(coldStatus).toMatchObject({
        kind: "terminal",
        provider: "antigravity",
        reason: "rate_limit",
        source: "antigravity.db.error_step",
        message: quotaMsg,
      });
      expect(
        coldStatus?.kind === "terminal" ? coldStatus.details : "",
      ).toContain(`Quota resets at ${resetAt}`);

      // Turn 3 ("continue") clears terminal runtime status both live and in the native DB.
      const queued = f.proc.queueMessage({
        text: "continue, we just used a rate limit reset",
      });
      expect(queued.success).toBe(true);
      const recovered = await f.model.next();
      recovered.finish("QUOTA_RECOVERED");
      await f.output("QUOTA_RECOVERED");
      await f.idle();

      expect(f.proc.getInfo().providerRuntimeStatus).toBeNull();
      await f.stop();
      expect(await readAntigravityLatestTerminalStatus(native)).toBeNull();

      await f.close();
      expect(f.errors).toEqual([]);
      expect(f.model.failures).toEqual([]);
    });
  },
);
