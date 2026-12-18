import { describe, expect, it, vi } from "vitest";
import type { PiRpcClient } from "../../../src/sdk/providers/pi-rpc-client.js";
import { createPiSteering } from "../../../src/sdk/providers/pi-steering.js";

function fixture() {
  const request = vi.fn<PiRpcClient["request"]>();
  const isTurnActive = vi.fn(() => true);
  const acknowledge = vi.fn();
  return {
    ...createPiSteering({ request }, isTurnActive, acknowledge),
    request,
    isTurnActive,
    acknowledge,
  };
}

describe("Pi native steering", () => {
  it("leaves idle inputs for the YA queue without sending an RPC", async () => {
    const f = fixture();
    f.isTurnActive.mockReturnValue(false);
    await expect(f.steer({ text: "next turn" })).resolves.toBe(false);
    expect(f.request).not.toHaveBeenCalled();
    expect(f.acknowledge).not.toHaveBeenCalled();
  });

  it.each(["queued", "handled", undefined])(
    "reports native acceptance once for disposition %s",
    async (disposition) => {
      const f = fixture();
      f.request.mockResolvedValue({
        type: "response",
        command: "steer",
        success: true,
        data: disposition ? { disposition } : undefined,
      });
      const message = { text: "correct direction", uuid: "steer-id" };
      await expect(f.steer(message)).resolves.toBe(true);
      expect(f.request).toHaveBeenCalledExactlyOnceWith({
        type: "steer",
        message: message.text,
      });
      expect(f.acknowledge).toHaveBeenCalledExactlyOnceWith(message);
    },
  );

  it("sends inline images in Pi's content shape", async () => {
    const f = fixture();
    f.request.mockResolvedValue({
      type: "response",
      command: "steer",
      success: true,
      data: { disposition: "queued" },
    });
    await expect(
      f.steer({
        text: "inspect these",
        images: ["data:image/png;base64,aW1hZ2U=", "/9j/4AAQ"],
      }),
    ).resolves.toBe(true);
    expect(f.request).toHaveBeenCalledExactlyOnceWith({
      type: "steer",
      message: "inspect these",
      images: [
        { type: "image", data: "aW1hZ2U=", mimeType: "image/png" },
        { type: "image", data: "/9j/4AAQ", mimeType: "image/jpeg" },
      ],
    });
  });

  it("leaves rejected and failed RPC inputs for the YA queue", async () => {
    const f = fixture();
    f.request
      .mockResolvedValueOnce({
        type: "response",
        command: "steer",
        success: false,
        error: "cannot steer",
      })
      .mockRejectedValueOnce(new Error("pi RPC process exited"));
    await expect(f.steer({ text: "rejected" })).resolves.toBe(false);
    await expect(f.steer({ text: "transport failure" })).resolves.toBe(false);
    expect(f.acknowledge).not.toHaveBeenCalled();
  });

  it("clears Pi's queue and declines steering if the turn settles while the steer RPC is in flight", async () => {
    const f = fixture();
    const steerDeferred =
      Promise.withResolvers<Awaited<ReturnType<PiRpcClient["request"]>>>();
    f.request.mockReturnValueOnce(steerDeferred.promise).mockResolvedValueOnce({
      type: "response",
      command: "clear_queue",
      success: true,
    });
    const pending = f.steer({ text: "late steer", uuid: "late-id" });
    // Pi emits agent_settled while the steer RPC is still in flight.
    f.isTurnActive.mockReturnValue(false);
    steerDeferred.resolve({
      type: "response",
      command: "steer",
      success: true,
      data: { disposition: "queued" },
    });
    await expect(pending).resolves.toBe(false);
    expect(f.request).toHaveBeenNthCalledWith(2, { type: "clear_queue" }, 5000);
    expect(f.acknowledge).not.toHaveBeenCalled();
  });

  it("clears Pi's queue on interrupt and preserves undelivered steers in order", async () => {
    const f = fixture();
    f.request
      .mockResolvedValueOnce({
        type: "response",
        command: "steer",
        success: true,
        data: { disposition: "queued" },
      })
      .mockResolvedValueOnce({
        type: "response",
        command: "abort",
        success: true,
      })
      .mockResolvedValueOnce({
        type: "response",
        command: "clear_queue",
        success: true,
      });
    await expect(
      f.steer({ text: "first steer", uuid: "steer-1" }),
    ).resolves.toBe(true);
    expect(f.acknowledge).toHaveBeenCalledTimes(1);
    await expect(f.interrupt()).resolves.toBe(true);
    expect(f.request).toHaveBeenNthCalledWith(2, { type: "abort" }, 5000);
    expect(f.request).toHaveBeenNthCalledWith(3, { type: "clear_queue" }, 5000);
    expect(f.takePreserved()).toEqual([{ text: "first steer", images: [] }]);
    expect(f.takePreserved()).toEqual([]);
  });

  it("declines new steers during an in-flight interrupt", async () => {
    const f = fixture();
    const abort =
      Promise.withResolvers<Awaited<ReturnType<PiRpcClient["request"]>>>();
    f.request.mockReturnValueOnce(abort.promise);
    const interrupted = f.interrupt();
    await expect(f.steer({ text: "queue during interrupt" })).resolves.toBe(
      false,
    );
    abort.resolve({ type: "response", command: "abort", success: true });
    await expect(interrupted).resolves.toBe(true);
    expect(f.request).toHaveBeenCalledExactlyOnceWith({ type: "abort" }, 5000);
    expect(f.acknowledge).not.toHaveBeenCalled();
  });
});
