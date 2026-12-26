import { afterEach, expect, it, vi } from "vitest";

const runtime = vi.hoisted(() => ({
  fetch: vi.fn(),
  fetchResponse: vi.fn(),
  fetchStream: undefined as ReturnType<typeof vi.fn> | undefined,
}));
vi.mock("../../lib/sourceRuntime", () => ({
  getSourceRuntimeRegistry: () => ({
    getCurrentSourceRuntime: () => ({ transport: runtime }),
  }),
}));

import {
  isFleetRefused,
  refreshFleetPeer,
  respondFleetSessionRequest,
  subscribeFleetEvents,
} from "../fleetInbox";

afterEach(() => {
  runtime.fetch.mockReset();
  runtime.fetchResponse.mockReset();
  runtime.fetchStream = undefined;
});

const handlers = () => ({
  onSnapshot: vi.fn(),
  onHostStatus: vi.fn(),
  onUpdated: vi.fn(),
});

/** An event stream that stays open after its frames unless `close` is set. */
function eventStream(text: string, cancel = vi.fn(), close = false) {
  const bytes = new TextEncoder().encode(text);
  let sent = false;
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent) {
          if (close) controller.close();
          return;
        }
        sent = true;
        controller.enqueue(bytes);
      },
      cancel,
    }),
    { headers: { "Content-Type": "text/event-stream" } },
  );
}

const frames =
  ': keepalive\n\nevent: fleet-snapshot\ndata: {"type":"fleet-snapshot","snapshot":{"revision":3}}\n\n' +
  'event: fleet-host-status\ndata: {"type":"fleet-host-status","revision":4,"host":{"serverId":"gym"}}\n\n' +
  'event: fleet-updated\ndata: {"type":"fleet-updated","revision":4}\n\n';

it("delivers each named event over the encrypted relay stream", async () => {
  const cancel = vi.fn();
  runtime.fetchStream = vi.fn().mockResolvedValue(eventStream(frames, cancel));
  const on = handlers();
  const abort = new AbortController();
  const exit = subscribeFleetEvents(on, abort.signal);
  await vi.waitFor(() => expect(on.onUpdated).toHaveBeenCalledWith(4));
  expect(runtime.fetchStream).toHaveBeenCalledWith(
    "/fleet/events",
    expect.objectContaining({ signal: abort.signal }),
  );
  expect(runtime.fetchResponse).not.toHaveBeenCalled();
  expect(on.onSnapshot).toHaveBeenCalledExactlyOnceWith({ revision: 3 });
  expect(on.onHostStatus).toHaveBeenCalledExactlyOnceWith({ serverId: "gym" });

  // The stream stays open until the caller leaves, which cancels the read.
  abort.abort();
  await expect(exit).resolves.toEqual({ kind: "aborted" });
  expect(cancel).toHaveBeenCalled();
});

it("ends as closed when a direct stream finishes", async () => {
  runtime.fetchResponse.mockResolvedValue(eventStream(frames, vi.fn(), true));
  const on = handlers();
  await expect(
    subscribeFleetEvents(on, new AbortController().signal),
  ).resolves.toEqual({ kind: "closed" });
  expect(on.onSnapshot).toHaveBeenCalledOnce();
});

it("reports a refusal the same way on either transport", async () => {
  const signal = new AbortController().signal;
  // Direct HTTP answers with a response; the relay stream rejects.
  runtime.fetchResponse.mockResolvedValueOnce(
    new Response('{"error":{"code":"forbidden"}}', { status: 403 }),
  );
  await expect(subscribeFleetEvents(handlers(), signal)).resolves.toEqual({
    kind: "forbidden",
  });
  runtime.fetchStream = vi
    .fn()
    .mockRejectedValueOnce(Object.assign(new Error("no"), { status: 403 }))
    .mockRejectedValueOnce(Object.assign(new Error("no"), { status: 404 }))
    .mockRejectedValueOnce(Object.assign(new Error("boom"), { status: 503 }));
  await expect(subscribeFleetEvents(handlers(), signal)).resolves.toEqual({
    kind: "forbidden",
  });
  await expect(subscribeFleetEvents(handlers(), signal)).resolves.toEqual({
    kind: "unsupported",
  });
  // A plain read tells the same refusals from failures worth retrying.
  expect(
    [401, 403, 404, 503].map((status) => isFleetRefused({ status })),
  ).toEqual([true, true, true, false]);
  expect(isFleetRefused(new Error("offline"))).toBe(false);
  // Anything else is worth another attempt, so it is the caller's to retry.
  await expect(subscribeFleetEvents(handlers(), signal)).rejects.toThrow(
    "boom",
  );
});

it("addresses one peer or all, and one session's request", async () => {
  runtime.fetch.mockResolvedValue({ ok: true });
  await refreshFleetPeer();
  await refreshFleetPeer("gym id");
  await respondFleetSessionRequest("gym id", "s/1", "req 1", "deny");
  expect(runtime.fetch.mock.calls).toEqual([
    ["/fleet/refresh", { method: "POST", body: "{}" }],
    ["/fleet/refresh", { method: "POST", body: '{"serverId":"gym id"}' }],
    [
      "/fleet/servers/gym%20id/sessions/s%2F1/requests/req%201/response",
      { method: "POST", body: '{"response":"deny"}' },
    ],
  ]);
});
