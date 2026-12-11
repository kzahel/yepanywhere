// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { useI18n } from "../../i18n";
import {
  describeProviderRuntimeStatus,
  getProviderRuntimeGuidance,
  getProviderRuntimeReasonLabel,
} from "../providerRuntimeStatus";

const t = ((key: string, vars?: Record<string, string | number>) => {
  const values: Record<string, string> = {
    toolbarProviderRuntimeRateLimited: `${vars?.provider} rate limited`,
    toolbarProviderRuntimeRetrying: `${vars?.provider} retrying`,
    toolbarProviderRuntimeStopped: `${vars?.provider} stopped`,
    toolbarProviderRuntimeStoppedReason: `${vars?.label}: ${vars?.reason}`,
    toolbarProviderRuntimeRetryingReason: `${vars?.label}: ${vars?.reason}`,
    toolbarProviderRuntimeRetryAt: `${vars?.label} - retry at ${vars?.time}`,
    providerRuntimeRetryingTitle: "The provider will retry automatically.",
    providerRuntimeTerminalTitle:
      "This turn ended and will not retry automatically.",
    providerRuntimeProcessTerminalTitle:
      "The provider process stopped and will not retry automatically.",
    providerRuntimeReasonRateLimit: "Rate limit",
    providerRuntimeReasonOverloaded: "Overloaded",
    providerRuntimeReasonServerError: "Server error",
    providerRuntimeReasonNetwork: "Network",
    providerRuntimeReasonUnknown: "Unknown",
    providerRuntimeReasonRequestTooLarge: "Request too large",
    providerRuntimeRequestTooLargeRetryingTitle:
      "The provider is retrying the same request.",
    providerRuntimeRequestTooLargeTerminalTitle: "This turn stopped retrying.",
    providerRuntimeRequestTooLargeGuidance:
      "The whole request exceeded a body size limit.",
    providerRuntimeReasonTitle: `reason: ${vars?.reason}`,
    providerRuntimeHttpStatusTitle: `HTTP status: ${vars?.status}`,
    providerRuntimeLastSeenTitle: `last seen: ${vars?.time}`,
    providerRuntimeOccurredTitle: `occurred: ${vars?.time}`,
    providerRuntimeSourceTitle: `source: ${vars?.source}`,
  };
  return values[key] ?? key;
}) as ReturnType<typeof useI18n>["t"];

describe("describeProviderRuntimeStatus", () => {
  it("accepts older retry status payloads without optional diagnostics", () => {
    const display = describeProviderRuntimeStatus(
      {
        kind: "retrying",
        provider: "claude",
        reason: "server_error",
        startedAt: "2026-07-10T18:00:00.000Z",
        lastSeenAt: "2026-07-10T18:00:01.000Z",
        eventCount: 1,
        source: "claude.system.api_retry",
      },
      t,
    );

    expect(display).toMatchObject({
      summary: "Claude retrying",
      tone: "warn",
    });
    expect(display?.title).toContain("will retry automatically");
  });

  it("uses danger tone and terminal copy when the turn will not retry", () => {
    const display = describeProviderRuntimeStatus(
      {
        kind: "terminal",
        provider: "codex",
        reason: "overloaded",
        message: "Selected model is at capacity.",
        occurredAt: "2026-07-10T18:14:32.213Z",
        source: "codex.error",
        turnId: "turn-1",
      },
      t,
    );

    expect(display).toMatchObject({
      summary: "Codex stopped: Overloaded",
      tone: "danger",
      retryAtMs: null,
    });
    expect(display?.title).toContain("will not retry automatically");
    expect(display?.title).toContain("Selected model is at capacity.");
  });

  it("includes optional Codex retry details when a new server provides them", () => {
    const display = describeProviderRuntimeStatus(
      {
        kind: "retrying",
        provider: "codex",
        reason: "network",
        startedAt: "2026-07-10T18:00:00.000Z",
        lastSeenAt: "2026-07-10T18:00:01.000Z",
        eventCount: 2,
        source: "codex.error",
        message: "Reconnecting... 2/5",
        details: "stream disconnected before completion",
      },
      t,
    );

    expect(display).toMatchObject({
      summary: "Codex retrying",
      tone: "warn",
    });
    expect(display?.title).toContain("Reconnecting... 2/5");
    expect(display?.title).toContain("stream disconnected before completion");
  });

  it("uses process-specific copy for an app-server exit", () => {
    const display = describeProviderRuntimeStatus(
      {
        kind: "terminal",
        provider: "codex",
        reason: "server_error",
        message: "Codex app-server exited (code=1, signal=null)",
        occurredAt: "2026-07-10T18:14:32.213Z",
        source: "codex.app_server_process",
        scope: "provider_process",
      },
      t,
    );

    expect(display?.title).toContain("provider process stopped");
    expect(display?.title).toContain("code=1");
  });

  describe("HTTP 413 request too large", () => {
    const rawError =
      "unexpected status 413 Payload Too Large: request body too large";

    it("names the size limit and gives recovery guidance on a terminal 413", () => {
      const display = describeProviderRuntimeStatus(
        {
          kind: "terminal",
          provider: "codex",
          reason: "unknown",
          httpStatus: 413,
          message: rawError,
          occurredAt: "2026-12-11T18:00:00.000Z",
          source: "codex.error",
          details: "request body too large",
        },
        t,
      );

      expect(display).toMatchObject({
        summary: "Codex stopped: Request too large",
        tone: "danger",
      });
      const lines = display?.title.split("\n") ?? [];
      expect(lines).toContain("This turn stopped retrying.");
      expect(lines).not.toContain(
        "This turn ended and will not retry automatically.",
      );
      expect(lines).toContain("reason: Request too large");
      expect(lines).toContain("The whole request exceeded a body size limit.");
      // Raw provider diagnostics stay visible beside the guidance.
      expect(lines).toContain(rawError);
      expect(lines).toContain("request body too large");
      expect(lines).toContain("HTTP status: 413");
    });

    const retrying413 = {
      kind: "retrying" as const,
      provider: "codex" as const,
      reason: "unknown" as const,
      httpStatus: 413,
      startedAt: "2026-12-11T18:00:00.000Z",
      lastSeenAt: "2026-12-11T18:00:01.000Z",
      eventCount: 2,
      source: "codex.error",
      message: rawError,
    };

    it("names the size limit in a visible retry summary", () => {
      const display = describeProviderRuntimeStatus(retrying413, t);

      // Touch users see the summary, not the hover title.
      expect(display).toMatchObject({
        summary: "Codex retrying: Request too large",
        tone: "warn",
        retryAtMs: null,
      });
      const lines = display?.title.split("\n") ?? [];
      expect(lines).toContain("The provider is retrying the same request.");
      expect(lines).not.toContain("The provider will retry automatically.");
      expect(lines).toContain("The whole request exceeded a body size limit.");
      expect(lines).toContain("HTTP status: 413");
    });

    it("keeps the retry clock beside the size-limit reason", () => {
      const retryAt = "2026-12-11T18:00:05.000Z";
      const display = describeProviderRuntimeStatus(
        { ...retrying413, retryAt },
        t,
      );

      expect(display?.tone).toBe("warn");
      expect(display?.retryAtMs).toBe(Date.parse(retryAt));
      expect(display?.summary).toMatch(
        /^Codex retrying: Request too large - retry at \S/,
      );
    });

    it("keeps Codex-specific advice off a Claude 413 retry", () => {
      const display = describeProviderRuntimeStatus(
        {
          ...retrying413,
          provider: "claude",
          reason: "server_error",
          source: "claude.system.api_retry",
        },
        t,
      );

      expect(display?.summary).toBe("Claude retrying");
      const lines = display?.title.split("\n") ?? [];
      expect(lines).toContain("reason: Server error");
      expect(lines).toContain("The provider will retry automatically.");
      expect(lines).toContain("HTTP status: 413");
      expect(lines).not.toContain(
        "The whole request exceeded a body size limit.",
      );
      expect(
        getProviderRuntimeGuidance({ provider: "claude", httpStatus: 413 }, t),
      ).toBeNull();
    });

    it("leaves other statuses without guidance", () => {
      const status = {
        kind: "terminal" as const,
        provider: "codex" as const,
        reason: "network" as const,
        httpStatus: 502,
        message: "stream disconnected",
        occurredAt: "2026-12-11T18:00:00.000Z",
        source: "codex.error",
      };
      expect(getProviderRuntimeGuidance(status, t)).toBeNull();
      expect(getProviderRuntimeReasonLabel(status, t)).toBe("Network");
      expect(describeProviderRuntimeStatus(status, t)?.title).not.toContain(
        "body size limit",
      );
    });
  });

  it("falls back to the unknown label for a reason from a newer server", () => {
    expect(
      getProviderRuntimeReasonLabel(
        { provider: "codex", reason: "future_reason" } as unknown as Parameters<
          typeof getProviderRuntimeReasonLabel
        >[0],
        t,
      ),
    ).toBe("Unknown");
  });
});
