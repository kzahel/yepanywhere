// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { Message } from "../../types";
import {
  getCancellableUnconfirmedSteerTempId,
  getUserPromptDeliveryState,
  hasUnconfirmedSelfSends,
  isUnconfirmedSelfSend,
  ownedSessionShouldFetchDurableTranscript,
} from "../deliveryState";

function sdkEcho(overrides: Partial<Message> = {}): Message {
  return {
    type: "user",
    uuid: "ya-queue-uuid",
    tempId: "temp-1",
    timestamp: "2026-07-03T10:00:00.000Z",
    _source: "sdk",
    message: { role: "user", content: "hello" },
    ...overrides,
  } as Message;
}

describe("deliveryState", () => {
  it("marks an sdk-source self-send echo as unconfirmed", () => {
    expect(isUnconfirmedSelfSend(sdkEcho())).toBe(true);
    expect(getUserPromptDeliveryState([sdkEcho()])).toBe("sent");
  });

  it("confirms once the durable copy merges in", () => {
    const merged = sdkEcho({ _source: "jsonl" });
    expect(isUnconfirmedSelfSend(merged)).toBe(false);
    expect(getUserPromptDeliveryState([merged])).toBe("confirmed");
  });

  it("does not mark provider stream echoes without YA identifiers", () => {
    const providerEcho = sdkEcho({ tempId: undefined });
    expect(isUnconfirmedSelfSend(providerEcho)).toBe(false);
    expect(getUserPromptDeliveryState([providerEcho])).toBe("confirmed");
  });

  it("treats messageMetadata as a self-send marker too", () => {
    const metadataEcho = sdkEcho({
      tempId: undefined,
      messageMetadata: { deliveryIntent: "steer" },
    } as Partial<Message>);
    expect(isUnconfirmedSelfSend(metadataEcho)).toBe(true);
  });

  it("returns a cancel temp id only for unconfirmed steer echoes", () => {
    expect(
      getCancellableUnconfirmedSteerTempId([
        sdkEcho({ messageMetadata: { deliveryIntent: "steer" } }),
      ]),
    ).toBe("temp-1");
    expect(
      getCancellableUnconfirmedSteerTempId([
        sdkEcho({ messageMetadata: { deliveryIntent: "direct" } }),
      ]),
    ).toBeNull();
    expect(
      getCancellableUnconfirmedSteerTempId([
        sdkEcho({
          _source: "jsonl",
          messageMetadata: { deliveryIntent: "steer" },
        }),
      ]),
    ).toBeNull();
  });

  it("hasUnconfirmedSelfSends scans the tail", () => {
    expect(hasUnconfirmedSelfSends([])).toBe(false);
    expect(hasUnconfirmedSelfSends([sdkEcho({ _source: "jsonl" })])).toBe(
      false,
    );
    expect(
      hasUnconfirmedSelfSends([sdkEcho({ _source: "jsonl" }), sdkEcho()]),
    ).toBe(true);
  });

  it("fetches durable history for Sending chips even without an echo", () => {
    expect(
      ownedSessionShouldFetchDurableTranscript({
        hasUnconfirmedSelfSends: false,
        pendingSendCount: 0,
      }),
    ).toBe(false);
    expect(
      ownedSessionShouldFetchDurableTranscript({
        hasUnconfirmedSelfSends: false,
        pendingSendCount: 1,
      }),
    ).toBe(true);
    expect(
      ownedSessionShouldFetchDurableTranscript({
        hasUnconfirmedSelfSends: true,
        pendingSendCount: 0,
      }),
    ).toBe(true);
  });
});
