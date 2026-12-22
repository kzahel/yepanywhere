// @vitest-environment node
import {
  type RelayRequest,
  type RemoteClientMessage,
  type ServerCapabilitySource,
  CAPABILITY_ID_ALLOCATIONS,
  encodeCapabilityIds,
} from "@yep-anywhere/shared";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { RelayProtocol, type RelayTransport } from "../RelayProtocol";

function harness() {
  const sent: RemoteClientMessage[] = [];
  const transport: RelayTransport = {
    sendMessage: (msg) => {
      sent.push(msg);
    },
    sendUploadChunk: vi.fn(async () => undefined),
    ensureConnected: vi.fn(async () => undefined),
    isConnected: vi.fn(() => true),
    supportsStreamedResponses: true,
  };
  const protocol = new RelayProtocol(transport);
  onTestFinished(() => protocol.close());
  const reply = (body: unknown) => {
    protocol.routeMessage({
      type: "response",
      id: requestIds(sent).at(-1)!,
      status: 200,
      body,
    });
  };
  const version = async (body: ServerCapabilitySource) => {
    const count = sent.length;
    const pending = protocol.fetch("/version?fresh=1");
    await flushUntil(() => sent.length > count);
    reply(body);
    await pending;
  };
  return { sent, transport, protocol, reply, version };
}

function requestIds(sent: RemoteClientMessage[]): string[] {
  return sent
    .filter((msg): msg is RelayRequest => msg.type === "request")
    .map((msg) => msg.id);
}

/** A request reaches the wire only after `ensureConnected` resolves. */
async function flushUntil(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 20; i++) {
    if (predicate()) return;
    await Promise.resolve();
  }
  throw new Error("Timed out waiting for the request to be sent");
}

describe("RelayProtocol request cancellation", () => {
  it("rejects an in-flight request when its signal aborts", async () => {
    const { sent, protocol } = harness();
    const controller = new AbortController();

    const pending = protocol.fetch("/sessions/content-search", {
      method: "POST",
      signal: controller.signal,
    });
    await flushUntil(() => requestIds(sent).length === 1);
    expect(protocol.pendingRequests.size).toBe(1);

    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    // The pending slot is released immediately rather than held until the
    // request deadline, so a late reply is discarded instead of resolving a
    // caller that has already navigated away.
    expect(protocol.pendingRequests.size).toBe(0);
  });

  it("discards the reply to an abandoned request without warning", async () => {
    const { sent, protocol } = harness();
    const controller = new AbortController();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const pending = protocol.fetch("/sessions/content-search", {
      method: "POST",
      signal: controller.signal,
    });
    await flushUntil(() => requestIds(sent).length === 1);
    const id = requestIds(sent)[0]!;
    controller.abort();
    await expect(pending).rejects.toThrow();

    // Older servers may answer an abandoned request.
    expect(sent.map((message) => message.type)).toEqual(["request"]);
    protocol.routeMessage({
      type: "response",
      id,
      status: 200,
      headers: {},
      body: { done: true },
    } as never);

    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("preserves the signal's reason so a deadline stays distinguishable", async () => {
    const { protocol } = harness();
    const controller = new AbortController();
    const reason = new DOMException("took too long", "TimeoutError");

    const pending = protocol.fetch("/projects", { signal: controller.signal });
    controller.abort(reason);

    await expect(pending).rejects.toMatchObject({ name: "TimeoutError" });
  });

  it("never sends a request whose signal already aborted", async () => {
    const { sent, protocol } = harness();

    await expect(
      protocol.fetch("/projects", { signal: AbortSignal.abort() }),
    ).rejects.toThrow();
    expect(requestIds(sent)).toHaveLength(0);
    expect(protocol.pendingRequests.size).toBe(0);
  });

  it("drops its abort listener once a request settles", async () => {
    const { sent, protocol } = harness();
    const controller = new AbortController();
    const added = vi.spyOn(controller.signal, "addEventListener");
    const removed = vi.spyOn(controller.signal, "removeEventListener");

    // A scan reuses one controller across every batch, so a listener left
    // behind per request accumulates for the life of the scan.
    for (let batch = 0; batch < 3; batch++) {
      const pending = protocol.fetch("/sessions/content-search", {
        method: "POST",
        signal: controller.signal,
      });
      await flushUntil(() => requestIds(sent).length === batch + 1);
      const id = requestIds(sent)[batch]!;
      protocol.routeMessage({
        type: "response",
        id,
        status: 200,
        headers: {},
        body: { done: true },
      } as never);
      await expect(pending).resolves.toMatchObject({ done: true });
    }

    expect(added).toHaveBeenCalledTimes(3);
    expect(removed).toHaveBeenCalledTimes(3);
  });
});

const cancelBits = encodeCapabilityIds([
  CAPABILITY_ID_ALLOCATIONS.relayRequestCancel.id,
]);

describe.each(["fetch", "fetchStream"] as const)(
  "%s relay request cancellation",
  (method) => {
    it.each([
      {
        label: "a released server",
        body: { current: "0.15.2" },
        enabled: true,
      },
      {
        label: "a source build",
        body: { current: "0.15.1", capabilityBits: cancelBits },
        enabled: true,
      },
      { label: "an older server", body: { current: "0.15.1" }, enabled: false },
      {
        label: "a server denying support",
        body: { current: "0.15.2", deniedCapabilityBits: cancelBits },
        enabled: false,
      },
    ])(
      "handles abort before headers from $label",
      async ({ body, enabled }) => {
        const { sent, protocol, version, reply } = harness();
        await version(body);
        const controller = new AbortController();
        const pending = protocol[method]("/media/item/thumb", {
          signal: controller.signal,
        });
        await flushUntil(() => requestIds(sent).length === 2);
        const id = requestIds(sent)[1]!;
        controller.abort();

        expect(sent.slice(2)).toEqual(
          enabled ? [{ type: "request_cancel", id }] : [],
        );
        await expect(pending).rejects.toMatchObject({ name: "AbortError" });
        expect(protocol.pendingRequests.size).toBe(0);
        reply({ late: true });
      },
    );
  },
);

it("cancels both the route and its response stream when the signal aborts after headers", async () => {
  const { protocol, sent, version } = harness();
  await version({ current: "0.15.2" });
  const controller = new AbortController();
  const pending = protocol.fetchStream("/media/item/thumb", {
    signal: controller.signal,
  });
  await flushUntil(() => requestIds(sent).length === 2);
  const id = requestIds(sent)[1]!;
  protocol.routeMessage({ type: "response_stream_start", id, status: 200 });
  const response = await pending;
  const read = response.body!.getReader().read();
  controller.abort();

  await expect(read).rejects.toMatchObject({ name: "AbortError" });
  expect(sent.slice(2)).toEqual([
    { type: "request_cancel", id },
    { type: "response_stream_cancel", id },
  ]);
});

it("rediscovers cancellation support on the replacement socket", async () => {
  const { protocol, sent, version } = harness();
  await version({ current: "0.15.2" });
  protocol.rejectAllPending(new Error("Connection closed"));

  const controller = new AbortController();
  const pending = protocol.fetch("/media/item/thumb", {
    signal: controller.signal,
  });
  await flushUntil(() => requestIds(sent).length === 2);
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(sent.map((message) => message.type)).toEqual(["request", "request"]);
});
