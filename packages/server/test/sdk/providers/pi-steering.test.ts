import { describe, expect, it, vi } from "vitest";
import type { PiRpcClient } from "../../../src/sdk/providers/pi-rpc-client.js";
import { PI_EFFORT_RETRY_COMMAND } from "../../../src/sdk/providers/pi-effort-retry.js";
import { createPiSteering } from "../../../src/sdk/providers/pi-steering.js";
import { PI_USER_TURN_COMMAND } from "../../../src/sdk/providers/pi-user-turns.js";

/**
 * `loaded` says whether pi has YA's extension, whose commands `named` records.
 * `accepts` is pi's answer to them.
 */
function fixture(loaded = false, accepts = true) {
  const request = vi.fn<PiRpcClient["request"]>();
  const named: unknown[] = [];
  const client: Pick<PiRpcClient, "request"> = {
    request: async (command, timeoutMs) => {
      const reply = { type: "response", success: true } as const;
      if (command.type === "get_commands")
        return {
          ...reply,
          command: "get_commands",
          data: {
            commands: loaded
              ? [
                  { name: PI_EFFORT_RETRY_COMMAND, source: "extension" },
                  { name: PI_USER_TURN_COMMAND, source: "extension" },
                ]
              : [],
          },
        };
      const prefix = `/${PI_USER_TURN_COMMAND} `;
      const message = String(command.message);
      if (command.type === "prompt" && message.startsWith(prefix)) {
        const { sha256: _, ...sent } = JSON.parse(message.slice(prefix.length));
        named.push(sent);
        return { ...reply, command: "prompt", success: accepts };
      }
      return timeoutMs === undefined
        ? request(command)
        : request(command, timeoutMs);
    },
  };
  const isTurnActive = vi.fn(() => true);
  const acknowledge = vi.fn();
  return {
    ...createPiSteering(client, isTurnActive, acknowledge),
    request,
    named,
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
    await vi.waitFor(() => expect(f.request).toHaveBeenCalledTimes(1));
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
    expect(f.takePreserved()).toEqual([
      { uuid: "steer-1", text: "first steer", images: [] },
    ]);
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

  const queued = {
    type: "response",
    command: "steer",
    success: true,
    data: { disposition: "queued" },
  } as const;

  it("names each steer before sending it and keeps the ones Pi still holds", async () => {
    const f = fixture(true);
    f.request.mockResolvedValue(queued);
    await Promise.all([
      f.steer({ text: "one", uuid: "s1" }),
      f.steer({ text: "two", uuid: "s2" }),
    ]);
    expect(f.named).toEqual([
      { ids: ["s1"], steer: true },
      { ids: ["s2"], steer: true },
    ]);
    // Pi hands steers over one per tool boundary.
    f.markDelivered("user_message", "s1");
    await f.interrupt();
    expect(f.takePreserved()).toEqual([
      { uuid: "s2", text: "two", images: [] },
    ]);
  });

  it("does not resend a steer Pi delivered before answering for it", async () => {
    const f = fixture(true);
    f.request.mockImplementationOnce(async () => {
      f.markDelivered("user_message", "s1");
      return queued;
    });
    f.request.mockResolvedValue(queued);
    await f.steer({ text: "one", uuid: "s1" });
    await f.interrupt();
    expect(f.takePreserved()).toEqual([]);
  });

  it("takes back the name of a steer that becomes no message", async () => {
    const f = fixture(true);
    f.request
      .mockResolvedValueOnce({ ...queued, data: { disposition: "handled" } })
      .mockResolvedValueOnce({ ...queued, success: false })
      .mockResolvedValue(queued);
    await expect(f.steer({ text: "one", uuid: "s1" })).resolves.toBe(true);
    await expect(f.steer({ text: "two", uuid: "s2" })).resolves.toBe(false);
    expect(f.named).toEqual([
      { ids: ["s1"], steer: true },
      { withdraw: "s1" },
      { ids: ["s2"], steer: true },
      { withdraw: "s2" },
    ]);
    await f.interrupt();
    expect(f.takePreserved()).toEqual([]);
  });

  it("keeps a named steer when another extension's message is delivered first", async () => {
    const f = fixture(true);
    f.request.mockResolvedValue(queued);
    await f.steer({ text: "one", uuid: "s1" });
    // Pi reports a user message YA did not name.
    f.markDelivered("user_message", undefined);
    await f.interrupt();
    expect(f.takePreserved()).toEqual([
      { uuid: "s1", text: "one", images: [] },
    ]);
  });

  it.each([
    ["the extension is missing", false, true],
    ["pi refuses the name", true, false],
  ])(
    "takes any delivered message for the steer when %s",
    async (_case, loaded, accepts) => {
      const f = fixture(loaded, accepts);
      f.request.mockResolvedValue(queued);
      await f.steer({ text: "one", uuid: "s1" });
      f.markDelivered("user_message", undefined);
      await f.interrupt();
      expect(f.takePreserved()).toEqual([]);
    },
  );

  it("preserves only the steers Pi still held when it was interrupted", async () => {
    const f = fixture(true);
    f.request.mockImplementation(async ({ type }) =>
      type === "clear_queue"
        ? { ...queued, data: { steering: ["two"], followUp: [] } }
        : queued,
    );
    await f.steer({ text: "one", uuid: "s1" });
    await f.steer({ text: "two", uuid: "s2" });
    // Delivered, but its message could not be told from another extension's.
    f.markDelivered("user_message", undefined);
    await f.interrupt();
    expect(f.takePreserved()).toEqual([
      { uuid: "s2", text: "two", images: [] },
    ]);
  });

  it("takes back the name of a steer Pi never answered for", async () => {
    const f = fixture(true);
    f.request.mockRejectedValue(new Error("timed out"));
    await expect(f.steer({ text: "one", uuid: "s1" })).resolves.toBe(false);
    expect(f.named).toEqual([
      { ids: ["s1"], steer: true },
      { withdraw: "s1", mayArrive: true },
    ]);
  });
});
