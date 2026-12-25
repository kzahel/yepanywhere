import { afterEach, expect, it, vi } from "vitest";

const runtime = vi.hoisted(() => ({ fetchStream: vi.fn() }));
vi.mock("../../lib/sourceRuntime", () => ({
  getSourceRuntimeRegistry: () => ({
    getCurrentSourceRuntime: () => ({ transport: runtime }),
  }),
}));

import { streamRouterDashboard } from "../routerDashboard";

afterEach(() => runtime.fetchStream.mockReset());

function handlers() {
  return {
    onSnapshot: vi.fn(),
    onLive: vi.fn(),
    onRequest: vi.fn(),
    onOverview: vi.fn(),
    onRevoked: vi.fn(),
  };
}

/** An event stream delivered `size` bytes at a time. */
function eventStream(text: string, size: number, cancel = vi.fn()) {
  const bytes = new TextEncoder().encode(text);
  let offset = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.length) {
        controller.close();
        return;
      }
      controller.enqueue(bytes.slice(offset, offset + size));
      offset += size;
    },
    cancel,
  });
  return new Response(body, {
    headers: { "Content-Type": "text/event-stream" },
  });
}

function stream(on = handlers(), signal = new AbortController().signal) {
  return { on, exit: streamRouterDashboard("id", "1h", on, signal) };
}

it.each([1, 7, 4096])(
  "delivers frames split anywhere, in %s-byte chunks",
  async (size) => {
    runtime.fetchStream.mockResolvedValue(
      eventStream(
        ': ping\r\n\r\nevent: snapshot\r\ndata: {"name":\r\ndata: "é"}\r\n\r\n' +
          'event: live\ndata: {"n":1}\n\nevent: later\ndata: {}\n\n' +
          'event: request\ndata: {"n":2}\n\nevent: overview\ndata: {"n":3}\n\n',
        size,
      ),
    );
    const { on, exit } = stream();
    await expect(exit).resolves.toEqual({ kind: "closed" });
    expect(on.onSnapshot).toHaveBeenCalledExactlyOnceWith({ name: "é" });
    expect(on.onLive).toHaveBeenCalledExactlyOnceWith({ n: 1 });
    expect(on.onRequest).toHaveBeenCalledExactlyOnceWith({ n: 2 });
    expect(on.onOverview).toHaveBeenCalledExactlyOnceWith({ n: 3 });
    expect(on.onRevoked).not.toHaveBeenCalled();
  },
);

it("stops at a revoked frame and releases the upstream stream", async () => {
  const cancel = vi.fn();
  runtime.fetchStream.mockResolvedValue(
    eventStream(
      `event: revoked\n\nevent: live\ndata: {}\n\n${": pad\n\n".repeat(50)}`,
      64,
      cancel,
    ),
  );
  const { on, exit } = stream();
  await expect(exit).resolves.toEqual({ kind: "revoked" });
  expect(on.onRevoked).toHaveBeenCalledOnce();
  expect(on.onLive).not.toHaveBeenCalled();
  expect(cancel).toHaveBeenCalledOnce();
});

it("tells an older server, a revoked login and a failure apart", async () => {
  runtime.fetchStream.mockResolvedValueOnce(new Response("", { status: 404 }));
  await expect(stream().exit).resolves.toEqual({ kind: "unsupported" });

  const relayed = Object.assign(new Error("Missing"), { status: 404 });
  runtime.fetchStream.mockRejectedValueOnce(relayed);
  await expect(stream().exit).resolves.toEqual({ kind: "unsupported" });

  runtime.fetchStream.mockResolvedValueOnce(
    Response.json({ error: "Gone", code: "revoked" }, { status: 403 }),
  );
  const revoked = stream();
  await expect(revoked.exit).resolves.toEqual({ kind: "revoked" });
  expect(revoked.on.onRevoked).toHaveBeenCalledOnce();

  runtime.fetchStream.mockResolvedValueOnce(
    Response.json({ error: "Busy", code: "busy" }, { status: 503 }),
  );
  await expect(stream().exit).rejects.toMatchObject({
    message: "Busy",
    status: 503,
    code: "busy",
  });
});

it("reports an abort instead of the error it causes", async () => {
  const abort = new AbortController();
  runtime.fetchStream.mockImplementationOnce(async () => {
    abort.abort();
    throw new Error("aborted fetch");
  });
  const { on, exit } = stream(handlers(), abort.signal);
  await expect(exit).resolves.toEqual({ kind: "aborted" });
  expect(on.onRevoked).not.toHaveBeenCalled();
});
