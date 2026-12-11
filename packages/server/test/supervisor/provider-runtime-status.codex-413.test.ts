import { describe, expect, it } from "vitest";
import type { SDKMessage } from "../../src/sdk/types.js";
import {
  buildCodexRetryStatus,
  buildCodexTerminalStatus,
} from "../../src/supervisor/provider-runtime-status.js";

const receivedAt = new Date("2026-12-11T18:00:00.000Z");

// Text Codex 0.175.0 reported for an AAR-style 413 rejection.
const RAW_413_ERROR =
  "unexpected status 413 Payload Too Large: request body too large";
const RAW_413_DETAILS = '{"error":"request body too large"}';

function codexError(
  codexErrorInfo: unknown,
  codexWillRetry: boolean,
  overrides: Partial<SDKMessage> = {},
): SDKMessage {
  return {
    type: "error",
    uuid: "codex-error-turn-1",
    session_id: "sess-1",
    error: RAW_413_ERROR,
    codexErrorInfo,
    codexAdditionalDetails: RAW_413_DETAILS,
    codexWillRetry,
    codexTurnId: "turn-1",
    codexRequestId: "req-1",
    ...overrides,
  } as SDKMessage;
}

const TRANSPORT_VARIANTS = [
  "httpConnectionFailed",
  "responseStreamConnectionFailed",
  "responseStreamDisconnected",
] as const;

describe("Codex HTTP 413 runtime status", () => {
  it.each(TRANSPORT_VARIANTS)(
    "keeps a retried %s 413 out of the network reason and preserves provider details",
    (variant) => {
      const status = buildCodexRetryStatus(
        "codex",
        null,
        codexError({ [variant]: { httpStatusCode: 413 } }, true, {
          codexRetryAttempt: 2,
          codexRetryMaxRetries: 5,
          codexRetryDelayMs: 400,
        }),
        receivedAt,
      );

      expect(status).toEqual({
        kind: "retrying",
        provider: "codex",
        reason: "unknown",
        httpStatus: 413,
        startedAt: receivedAt.toISOString(),
        lastSeenAt: receivedAt.toISOString(),
        retryAt: "2026-12-11T18:00:00.400Z",
        retryDelayMs: 400,
        attempt: 2,
        maxRetries: 5,
        eventCount: 1,
        source: "codex.error",
        message: RAW_413_ERROR,
        details: RAW_413_DETAILS,
        turnId: "turn-1",
        requestId: "req-1",
      });
    },
  );

  it.each(TRANSPORT_VARIANTS)(
    "records the HTTP status on a terminal %s 413 instead of a network reason",
    (variant) => {
      const status = buildCodexTerminalStatus(
        "codex",
        codexError({ [variant]: { httpStatusCode: "413" } }, false),
        receivedAt,
      );

      expect(status).toEqual({
        kind: "terminal",
        provider: "codex",
        reason: "unknown",
        httpStatus: 413,
        message: RAW_413_ERROR,
        occurredAt: receivedAt.toISOString(),
        source: "codex.error",
        turnId: "turn-1",
        requestId: "req-1",
        details: RAW_413_DETAILS,
      });
    },
  );

  it("still classifies other transport failures as network errors", () => {
    expect(
      buildCodexTerminalStatus(
        "codex",
        codexError({ httpConnectionFailed: { httpStatusCode: 502 } }, false),
        receivedAt,
      ),
    ).toMatchObject({ reason: "network", httpStatus: 502 });
    expect(
      buildCodexTerminalStatus(
        "codex",
        codexError({ responseStreamDisconnected: {} }, false),
        receivedAt,
      ),
    ).toMatchObject({ reason: "network" });
    expect(
      buildCodexTerminalStatus(
        "codex",
        codexError({ responseStreamDisconnected: {} }, false),
        receivedAt,
      ),
    ).not.toHaveProperty("httpStatus");
  });

  it.each([413.9, "413.9", "413abc", 0, 4130, " "])(
    "does not read %j as an HTTP 413",
    (httpStatusCode) => {
      const retry = buildCodexRetryStatus(
        "codex",
        null,
        codexError({ responseStreamDisconnected: { httpStatusCode } }, true),
        receivedAt,
      );
      const terminal = buildCodexTerminalStatus(
        "codex",
        codexError({ httpConnectionFailed: { httpStatusCode } }, false),
        receivedAt,
      );

      for (const status of [retry, terminal]) {
        expect(status).toMatchObject({ reason: "network" });
        expect(status).not.toHaveProperty("httpStatus");
      }
    },
  );

  it("does not attach an HTTP status to an app-server process exit", () => {
    const status = buildCodexTerminalStatus(
      "codex",
      codexError({ httpConnectionFailed: { httpStatusCode: 413 } }, false, {
        codexErrorScope: "app_server_process",
      }),
      receivedAt,
    );

    expect(status).toMatchObject({
      reason: "server_error",
      scope: "provider_process",
    });
    expect(status).not.toHaveProperty("httpStatus");
  });
});
