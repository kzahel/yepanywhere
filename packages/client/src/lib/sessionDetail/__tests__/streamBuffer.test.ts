// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { Message } from "../../../types";
import {
  bufferSessionDetailStreamMessage,
  createSessionDetailStreamBuffer,
  drainSessionDetailStreamBuffer,
  resetSessionDetailStreamBuffer,
} from "../streamBuffer";

function message(uuid: string): Message {
  return {
    uuid,
    type: "assistant",
    timestamp: "2026-07-03T00:00:00.000Z",
    message: { role: "assistant", content: uuid },
  };
}

describe("session detail stream buffer", () => {
  it("buffers messages in insertion order", () => {
    const buffer = createSessionDetailStreamBuffer();

    bufferSessionDetailStreamMessage(buffer, message("main-1"));
    bufferSessionDetailStreamMessage(buffer, message("main-2"));

    expect(drainSessionDetailStreamBuffer(buffer)).toEqual([
      message("main-1"),
      message("main-2"),
    ]);
  });

  it("clears the buffer after draining", () => {
    const buffer = createSessionDetailStreamBuffer();

    bufferSessionDetailStreamMessage(buffer, message("main-1"));
    const drained = drainSessionDetailStreamBuffer(buffer);
    bufferSessionDetailStreamMessage(buffer, message("main-2"));

    expect(drained).toEqual([message("main-1")]);
    expect(drainSessionDetailStreamBuffer(buffer)).toEqual([message("main-2")]);
  });

  it("resets queued events without draining them", () => {
    const buffer = createSessionDetailStreamBuffer();

    bufferSessionDetailStreamMessage(buffer, message("main-1"));
    resetSessionDetailStreamBuffer(buffer);

    expect(drainSessionDetailStreamBuffer(buffer)).toEqual([]);
  });
});
