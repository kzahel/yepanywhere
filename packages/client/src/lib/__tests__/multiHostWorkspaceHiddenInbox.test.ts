// @vitest-environment jsdom
import {
  encodeCapabilityIds,
  SERVER_CAPABILITIES,
  SESSION_LABELS_CAPABILITY,
  toUrlProjectId,
} from "@yep-anywhere/shared";
import {
  type CollectionUpdate,
  collectionView,
  diffCollectionView,
} from "@yep-anywhere/shared/collection-updates";
import { afterEach, expect, it, vi } from "vitest";
import type { VersionInfo } from "../../api/client";
import type { InboxResponse } from "../../api/inbox";
import { activityBus } from "../activityBus";
import { asClientSummarySourceKey } from "../clientSummarySourceKey";
import {
  collectionQueryIsLive,
  retainCollectionUpdates,
} from "../collectionUpdates";
import {
  INBOX_COLLECTION_UPDATES_PATH,
  INBOX_HIDDEN_QUERY_KEY,
  INBOX_INCLUDE_HIDDEN_COLLECTION_UPDATES_PATH,
  INBOX_QUERY_KEY,
} from "../inboxQuery";
import { retainMultiHostHiddenInbox } from "../multiHostWorkspaceInbox";
import { createSourceRuntimeRegistry } from "../sourceRuntime";
import { transportConnectionGeneration } from "../transportConnectionGeneration";
import { FakeSourceTransport } from "../transport/FakeSourceTransport";

const LABELS = {
  current: "0.15.2",
  capabilities: [SESSION_LABELS_CAPABILITY],
} as unknown as VersionInfo;
/** A labels server without live collection updates, which is polled. */
const POLLED_LABELS = {
  ...LABELS,
  deniedCapabilityBits: encodeCapabilityIds([
    SERVER_CAPABILITIES.collectionQueryUpdates.id,
  ]),
} as unknown as VersionInfo;
const OLDER = { current: "0.11.0", capabilities: [] } as unknown as VersionInfo;

function inbox(overrides: Partial<InboxResponse> = {}): InboxResponse {
  return {
    needsAttention: [],
    active: [],
    recentActivity: [],
    unread8h: [],
    unread24h: [],
    ...overrides,
  };
}

const hiddenRow = {
  sessionId: "hidden-done",
  projectId: "p",
  projectName: "P",
  sessionTitle: "Hidden done",
  updatedAt: "2026-12-16T10:00:00.000Z",
  labels: ["worker"],
  inboxVisibility: "active-only" as const,
};

interface StreamRequest {
  path: string;
  signal: AbortSignal;
  send(frame: CollectionUpdate): void;
}

const disposers: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dispose of disposers.splice(0)) dispose();
});

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A read that settles when told to, or rejects when its signal aborts. */
function controllableRead() {
  const reads: Array<{
    path: string;
    signal?: AbortSignal | null;
    answer(value: unknown): void;
  }> = [];
  const fetch = (path: string, init?: RequestInit) =>
    new Promise((resolve, reject) => {
      init?.signal?.addEventListener("abort", () =>
        reject(new DOMException("Aborted", "AbortError")),
      );
      reads.push({ path, signal: init?.signal, answer: resolve });
    });
  return { reads, fetch };
}

function frame(query: string, body: InboxResponse) {
  return diffCollectionView(
    query,
    1,
    undefined,
    collectionView(body as unknown as Record<string, unknown>, query),
  )!;
}

function fixture(
  name: string,
  fetch: (path: string, init?: RequestInit) => Promise<unknown>,
): {
  transport: FakeSourceTransport;
  runtime: ReturnType<
    ReturnType<typeof createSourceRuntimeRegistry>["getOrCreateSourceRuntime"]
  >;
  fetch: ReturnType<typeof vi.fn>;
  streams: StreamRequest[];
} {
  const sourceKey = asClientSummarySourceKey(`hidden-inbox-${name}`);
  const streams: StreamRequest[] = [];
  const fetchSpy = vi.fn(fetch);
  const transport = new FakeSourceTransport({
    fetch: fetchSpy as never,
    fetchResponse: async (path, init) => {
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>({
        start: (c) => {
          controller = c;
        },
      });
      const signal = init!.signal!;
      signal.addEventListener("abort", () => {
        try {
          controller.close();
        } catch {}
      });
      streams.push({
        path,
        signal,
        send: (frame) =>
          controller.enqueue(
            new TextEncoder().encode(`${JSON.stringify(frame)}\n`),
          ),
      });
      return new Response(body, {
        headers: { "Content-Type": "application/x-ndjson" },
      });
    },
  });
  const registry = createSourceRuntimeRegistry();
  registry.registerSourceTransport(sourceKey, {
    kind: "custom",
    createTransport: () => transport,
  });
  disposers.push(() => registry.disposeSource(sourceKey));
  return {
    transport,
    runtime: registry.getOrCreateSourceRuntime(sourceKey),
    fetch: fetchSpy,
    streams,
  };
}

it("reads the hidden Inbox into its own membership, leaving the default Inbox alone", async () => {
  const { runtime, fetch } = fixture("polled", async () =>
    inbox({ unread8h: [hiddenRow] }),
  );
  runtime.summary.reportInboxCollectionSnapshot(inbox(), 1);
  const release = retainMultiHostHiddenInbox(runtime, POLLED_LABELS);
  await vi.waitFor(() =>
    expect(runtime.summary.getSnapshot().hiddenInbox?.tiers.unread8h).toEqual([
      "hidden-done",
    ]),
  );
  expect(fetch.mock.calls.map(([path]) => path)).toEqual([
    INBOX_INCLUDE_HIDDEN_COLLECTION_UPDATES_PATH,
  ]);
  expect(runtime.summary.getSnapshot().inbox.tiers.unread8h).toEqual([]);
  release();
});

it("never sends includeHidden to a host that does not advertise session labels", async () => {
  const { runtime, fetch } = fixture("older", async () => inbox());
  const release = retainMultiHostHiddenInbox(runtime, OLDER);
  const unknown = retainMultiHostHiddenInbox(runtime, null);
  await Promise.resolve();
  expect(fetch).not.toHaveBeenCalled();
  release();
  unknown();
});

it("discards a hidden read still in flight when the retention is released", async () => {
  let answer: ((value: InboxResponse) => void) | undefined;
  const { runtime, fetch } = fixture(
    "late",
    () =>
      new Promise((resolve) => {
        answer = resolve;
      }),
  );
  const release = retainMultiHostHiddenInbox(runtime, POLLED_LABELS);
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
  release();
  answer?.(inbox({ unread8h: [hiddenRow] }));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(runtime.summary.getSnapshot().hiddenInbox).toBeUndefined();
});

it("shares the hidden collection subscription with the route's own hidden query; neither release tears down the other", async () => {
  const { runtime, fetch, streams } = fixture("shared", async () => inbox());
  const release = retainMultiHostHiddenInbox(runtime, LABELS);
  await vi.waitFor(() => expect(streams).toHaveLength(1));
  // The route's single-host Show hidden then retains the same live query.
  const routePublished: Record<string, unknown>[] = [];
  const releaseRoute = retainCollectionUpdates(
    runtime,
    INBOX_HIDDEN_QUERY_KEY,
    {
      path: INBOX_INCLUDE_HIDDEN_COLLECTION_UPDATES_PATH,
      rows: 0,
      catalogPresentation: "loading",
      publish: async (body) => {
        routePublished.push(body);
      },
      fallback: () => {},
    },
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  // Joining the same query neither reopens the subscription nor refetches.
  expect(streams).toHaveLength(1);
  expect(fetch.mock.calls.map(([path]) => path)).toEqual([
    INBOX_INCLUDE_HIDDEN_COLLECTION_UPDATES_PATH,
  ]);
  const stream = streams.at(-1)!;
  // One query for both holders, spelled once.
  expect(decodeURIComponent(stream.path)).toContain(
    JSON.stringify([INBOX_INCLUDE_HIDDEN_COLLECTION_UPDATES_PATH]),
  );
  const first = collectionView(
    inbox({ unread8h: [hiddenRow] }) as unknown as Record<string, unknown>,
    INBOX_INCLUDE_HIDDEN_COLLECTION_UPDATES_PATH,
  );
  stream.send(
    diffCollectionView(
      INBOX_INCLUDE_HIDDEN_COLLECTION_UPDATES_PATH,
      1,
      undefined,
      first,
    )!,
  );
  await vi.waitFor(() =>
    expect(runtime.summary.getSnapshot().hiddenInbox?.tiers.unread8h).toEqual([
      "hidden-done",
    ]),
  );
  expect(runtime.summary.getSnapshot().inbox.tiers.unread8h).toEqual([]);
  expect(collectionQueryIsLive(runtime, INBOX_HIDDEN_QUERY_KEY)).toBe(true);

  // Multi-Host Inbox lets go: the route's hidden query stays live and now
  // receives the updates.
  release();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(stream.signal.aborted).toBe(false);
  expect(collectionQueryIsLive(runtime, INBOX_HIDDEN_QUERY_KEY)).toBe(true);
  stream.send(
    diffCollectionView(
      INBOX_INCLUDE_HIDDEN_COLLECTION_UPDATES_PATH,
      2,
      first,
      collectionView(
        inbox() as unknown as Record<string, unknown>,
        INBOX_INCLUDE_HIDDEN_COLLECTION_UPDATES_PATH,
      ),
    )!,
  );
  await vi.waitFor(() => expect(routePublished).toHaveLength(1));
  // The released retention no longer reports.
  expect(runtime.summary.getSnapshot().hiddenInbox?.tiers.unread8h).toEqual([
    "hidden-done",
  ]);

  // The route lets go too: the subscription ends.
  releaseRoute();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(stream.signal.aborted).toBe(true);
});

it("retires at once when the transport drops: aborts its read and never subscribes on the unconfirmed replacement", async () => {
  const { reads, fetch } = controllableRead();
  const { runtime, transport, streams } = fixture("drop", fetch);
  // The default Inbox keeps this host's collection stream alive throughout.
  const releaseDefault = retainCollectionUpdates(runtime, INBOX_QUERY_KEY, {
    path: INBOX_COLLECTION_UPDATES_PATH,
    rows: 0,
    catalogPresentation: "loading",
    publish: async () => {},
    fallback: () => {},
  });
  const onFresh = vi.fn();
  const release = retainMultiHostHiddenInbox(runtime, LABELS, { onFresh });
  await vi.waitFor(() =>
    expect(streams.some(({ path }) => path.includes("includeHidden"))).toBe(
      true,
    ),
  );
  const hiddenStream = streams.find(({ path }) =>
    path.includes("includeHidden"),
  )!;
  const [hiddenRead] = reads;
  expect(hiddenRead!.path).toBe(INBOX_INCLUDE_HIDDEN_COLLECTION_UPDATES_PATH);
  const streamsBeforeDrop = streams.length;

  // The relay drops and is immediately replaced, in one synchronous run.
  transport.setState("reconnecting");
  expect(hiddenRead!.signal?.aborted).toBe(true);
  transport.setState("ready");
  await tick();
  await tick();

  expect(hiddenStream.signal.aborted).toBe(true);
  const replacement = streams.slice(streamsBeforeDrop);
  expect(replacement.length).toBeGreaterThan(0);
  for (const { path } of replacement) {
    expect(path).not.toContain("includeHidden");
  }
  expect(reads).toHaveLength(1);

  // The aborted read's late answer, had it come, writes nothing.
  hiddenRead!.answer(inbox({ unread8h: [hiddenRow] }));
  await tick();
  expect(runtime.summary.getSnapshot().hiddenInbox).toBeUndefined();
  expect(onFresh).not.toHaveBeenCalled();
  release();
  releaseDefault();
});

it("does not start on a transport that is not ready", async () => {
  const { runtime, transport, fetch } = fixture("not-ready", async () =>
    inbox(),
  );
  transport.setState("reconnecting");
  const release = retainMultiHostHiddenInbox(runtime, POLLED_LABELS);
  transport.setState("ready");
  await tick();
  expect(fetch).not.toHaveBeenCalled();
  release();
});

it("keeps a live stream's membership over a read that lands in the same millisecond", async () => {
  vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-16T12:00:00Z"));
  const { reads, fetch } = controllableRead();
  const { runtime, streams } = fixture("same-ms-stream", fetch);
  const onFresh = vi.fn();
  const release = retainMultiHostHiddenInbox(runtime, LABELS, { onFresh });
  await vi.waitFor(() => expect(streams).toHaveLength(1));
  streams[0]!.send(
    frame(
      INBOX_INCLUDE_HIDDEN_COLLECTION_UPDATES_PATH,
      inbox({ unread8h: [{ ...hiddenRow, sessionId: "streamed" }] }),
    ),
  );
  await vi.waitFor(() =>
    expect(runtime.summary.getSnapshot().hiddenInbox?.tiers.unread8h).toEqual([
      "streamed",
    ]),
  );
  expect(onFresh).toHaveBeenCalled();

  // The read was served before the stream's snapshot; it must not replace it.
  reads[0]!.answer(
    inbox({ unread8h: [{ ...hiddenRow, sessionId: "rest-stale" }] }),
  );
  await tick();
  expect(runtime.summary.getSnapshot().hiddenInbox?.tiers.unread8h).toEqual([
    "streamed",
  ]);
  release();
});

it("reports fresh only once its own read lands, never for a same-millisecond cached membership", async () => {
  const now = Date.parse("2026-12-16T12:00:00Z");
  vi.spyOn(Date, "now").mockReturnValue(now);
  const { reads, fetch } = controllableRead();
  const { runtime } = fixture("same-ms-cache", fetch);
  // An earlier hold's membership, written in this very millisecond.
  runtime.summary.reportInboxCollectionSnapshot(
    inbox({ unread8h: [{ ...hiddenRow, sessionId: "cached" }] }),
    now,
    "includeHidden",
  );
  const onFresh = vi.fn();
  const release = retainMultiHostHiddenInbox(runtime, POLLED_LABELS, {
    onFresh,
  });
  await vi.waitFor(() => expect(reads).toHaveLength(1));
  expect(onFresh).not.toHaveBeenCalled();

  reads[0]!.answer(inbox({ unread8h: [{ ...hiddenRow, sessionId: "fresh" }] }));
  await vi.waitFor(() => expect(onFresh).toHaveBeenCalledOnce());
  // The same-millisecond fresh read replaces the cached one.
  expect(runtime.summary.getSnapshot().hiddenInbox?.tiers.unread8h).toEqual([
    "fresh",
  ]);
  release();
});

it("keeps a streamed membership over an older read that lands after the stream rebuilt, in the same millisecond", async () => {
  vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-16T12:00:00Z"));
  const { reads, fetch } = controllableRead();
  const { runtime, streams } = fixture("rebuild", fetch);
  const release = retainMultiHostHiddenInbox(runtime, LABELS);
  await vi.waitFor(() => expect(streams).toHaveLength(1));
  streams[0]!.send(
    frame(
      INBOX_INCLUDE_HIDDEN_COLLECTION_UPDATES_PATH,
      inbox({ unread8h: [{ ...hiddenRow, sessionId: "streamed" }] }),
    ),
  );
  await vi.waitFor(() =>
    expect(runtime.summary.getSnapshot().hiddenInbox?.tiers.unread8h).toEqual([
      "streamed",
    ]),
  );
  // Another query joins, so the stream rebuilds and is not live meanwhile.
  const releaseDefault = retainCollectionUpdates(runtime, INBOX_QUERY_KEY, {
    path: INBOX_COLLECTION_UPDATES_PATH,
    rows: 0,
    catalogPresentation: "loading",
    publish: async () => {},
    fallback: () => {},
  });
  await vi.waitFor(() => expect(streams).toHaveLength(2));
  expect(collectionQueryIsLive(runtime, INBOX_HIDDEN_QUERY_KEY)).toBe(false);

  reads[0]!.answer(
    inbox({ unread8h: [{ ...hiddenRow, sessionId: "rest-stale" }] }),
  );
  await tick();
  expect(runtime.summary.getSnapshot().hiddenInbox?.tiers.unread8h).toEqual([
    "streamed",
  ]);
  release();
  releaseDefault();
});

it("does not start for a connection generation the transport has left", async () => {
  const { runtime, transport, fetch } = fixture("generation", async () =>
    inbox(),
  );
  const confirmed = transportConnectionGeneration(transport);
  // A bounce between the confirming render and this effect.
  transport.setState("reconnecting");
  transport.setState("ready");
  const release = retainMultiHostHiddenInbox(runtime, POLLED_LABELS, {
    connectionGeneration: confirmed,
  });
  await tick();
  expect(fetch).not.toHaveBeenCalled();
  release();

  const current = retainMultiHostHiddenInbox(runtime, POLLED_LABELS, {
    connectionGeneration: transportConnectionGeneration(transport),
  });
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
  current();
});

it("discards its older same-millisecond read after a stream publish to the route's consumer and a rebuild", async () => {
  vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-16T12:00:00Z"));
  const { reads, fetch } = controllableRead();
  const { runtime, streams } = fixture("route-first", fetch);
  // The route's single-host hidden query subscribes first, so the stream
  // publishes to it, not to Multi-Host's retention.
  const releaseRoute = retainCollectionUpdates(
    runtime,
    INBOX_HIDDEN_QUERY_KEY,
    {
      path: INBOX_INCLUDE_HIDDEN_COLLECTION_UPDATES_PATH,
      rows: 0,
      catalogPresentation: "loading",
      publish: async (body) => {
        runtime.summary.reportInboxCollectionSnapshot(
          body as unknown as InboxResponse,
          Date.now(),
          "includeHidden",
        );
      },
      fallback: () => {},
    },
  );
  const onFresh = vi.fn();
  const release = retainMultiHostHiddenInbox(runtime, LABELS, { onFresh });
  await vi.waitFor(() => expect(reads).toHaveLength(1));
  await vi.waitFor(() => expect(streams.length).toBeGreaterThan(0));
  streams
    .at(-1)!
    .send(
      frame(
        INBOX_INCLUDE_HIDDEN_COLLECTION_UPDATES_PATH,
        inbox({ unread8h: [{ ...hiddenRow, sessionId: "streamed" }] }),
      ),
    );
  await vi.waitFor(() =>
    expect(runtime.summary.getSnapshot().hiddenInbox?.tiers.unread8h).toEqual([
      "streamed",
    ]),
  );
  // Another query joins; the stream rebuilds and is not live meanwhile.
  const streamCount = streams.length;
  const releaseDefault = retainCollectionUpdates(runtime, INBOX_QUERY_KEY, {
    path: INBOX_COLLECTION_UPDATES_PATH,
    rows: 0,
    catalogPresentation: "loading",
    publish: async () => {},
    fallback: () => {},
  });
  await vi.waitFor(() => expect(streams.length).toBeGreaterThan(streamCount));
  expect(collectionQueryIsLive(runtime, INBOX_HIDDEN_QUERY_KEY)).toBe(false);

  reads[0]!.answer(
    inbox({ unread8h: [{ ...hiddenRow, sessionId: "rest-stale" }] }),
  );
  await vi.waitFor(() => expect(onFresh).toHaveBeenCalled());
  expect(runtime.summary.getSnapshot().hiddenInbox?.tiers.unread8h).toEqual([
    "streamed",
  ]);
  release();
  releaseRoute();
  releaseDefault();
});

it("still applies its valid read when the route's consumer drops a streamed frame before a rebuild", async () => {
  const now = Date.parse("2026-12-16T12:00:00Z");
  vi.spyOn(Date, "now").mockReturnValue(now);
  const { reads, fetch } = controllableRead();
  const { runtime, streams } = fixture("route-dropped-frame", fetch);
  // Cached hidden rows left over from an earlier toggle.
  runtime.summary.reportInboxCollectionSnapshot(
    inbox({ unread8h: [{ ...hiddenRow, sessionId: "cached-stale" }] }),
    now,
    "includeHidden",
  );
  // Route consumer subscribes first, then ignores the frame (e.g. single-host
  // Show hidden turned off before its effect cleanup ran).
  const releaseRoute = retainCollectionUpdates(
    runtime,
    INBOX_HIDDEN_QUERY_KEY,
    {
      path: INBOX_INCLUDE_HIDDEN_COLLECTION_UPDATES_PATH,
      rows: 0,
      catalogPresentation: "loading",
      publish: async () => {},
      fallback: () => {},
    },
  );
  const onFresh = vi.fn();
  const release = retainMultiHostHiddenInbox(runtime, LABELS, { onFresh });
  await vi.waitFor(() => expect(reads).toHaveLength(1));
  await vi.waitFor(() => expect(streams.length).toBeGreaterThan(0));
  streams
    .at(-1)!
    .send(
      frame(
        INBOX_INCLUDE_HIDDEN_COLLECTION_UPDATES_PATH,
        inbox({ unread8h: [{ ...hiddenRow, sessionId: "dropped-stream" }] }),
      ),
    );
  await tick();
  // Stream rebuilds while the REST read is still in flight.
  const streamCount = streams.length;
  const releaseDefault = retainCollectionUpdates(runtime, INBOX_QUERY_KEY, {
    path: INBOX_COLLECTION_UPDATES_PATH,
    rows: 0,
    catalogPresentation: "loading",
    publish: async () => {},
    fallback: () => {},
  });
  await vi.waitFor(() => expect(streams.length).toBeGreaterThan(streamCount));
  expect(collectionQueryIsLive(runtime, INBOX_HIDDEN_QUERY_KEY)).toBe(false);

  reads[0]!.answer(
    inbox({ unread8h: [{ ...hiddenRow, sessionId: "rest-fresh" }] }),
  );
  await vi.waitFor(() => expect(onFresh).toHaveBeenCalled());
  expect(runtime.summary.getSnapshot().hiddenInbox?.tiers.unread8h).toEqual([
    "rest-fresh",
  ]);
  release();
  releaseRoute();
  releaseDefault();
});

it("still applies the first hidden read when default Inbox updates while it is pending", async () => {
  const now = Date.parse("2026-12-16T12:00:00Z");
  vi.spyOn(Date, "now").mockReturnValue(now);
  const { reads, fetch } = controllableRead();
  const { runtime } = fixture("default-during-first-hidden", fetch);
  const onFresh = vi.fn();
  const release = retainMultiHostHiddenInbox(runtime, POLLED_LABELS, {
    onFresh,
  });
  await vi.waitFor(() => expect(reads).toHaveLength(1));
  // Default Inbox refreshes before any hiddenInbox slice exists in the store.
  runtime.summary.reportInboxCollectionSnapshot(
    inbox({ unread8h: [{ ...hiddenRow, sessionId: "default-only" }] }),
    now,
    "default",
  );
  reads[0]!.answer(
    inbox({ unread8h: [{ ...hiddenRow, sessionId: "first-hidden" }] }),
  );
  await vi.waitFor(() => expect(onFresh).toHaveBeenCalledOnce());
  expect(runtime.summary.getSnapshot().hiddenInbox?.tiers.unread8h).toEqual([
    "first-hidden",
  ]);
  release();
});

it("lets a newer overlapping REST read supersede an earlier one without letting an older one overwrite a newer one", async () => {
  vi.useFakeTimers();
  try {
    const now = Date.parse("2026-12-16T12:00:00Z");
    vi.setSystemTime(now);
    // Keep Date.now() pinned even while fake timers advance the 500ms debounce,
    // so every read shares the exact same observation millisecond.
    vi.spyOn(Date, "now").mockReturnValue(now);
    const { reads, fetch } = controllableRead();
    const { runtime, transport } = fixture("overlapping-reads", fetch);
    const releaseBridge = activityBus.retainCurrentSourceStream(
      runtime.sourceKey,
      transport,
    );
    const release = retainMultiHostHiddenInbox(runtime, POLLED_LABELS);
    await vi.waitFor(() => expect(reads).toHaveLength(1));

    const emitUpdate = (sessionId: string) =>
      activityBus.emitLocal("session-updated", {
        type: "session-updated",
        sessionId,
        projectId: toUrlProjectId("/p"),
        timestamp: new Date(now).toISOString(),
      });

    // Activity triggers a second overlapping read while the first is pending.
    emitUpdate("new-row");
    await vi.advanceTimersByTimeAsync(500);
    expect(reads).toHaveLength(2);

    // Older read lands first, then the newer read supersedes it in the same ms.
    reads[0]!.answer(inbox({ unread8h: [{ ...hiddenRow, sessionId: "r1" }] }));
    await vi.waitFor(() =>
      expect(runtime.summary.getSnapshot().hiddenInbox?.tiers.unread8h).toEqual(
        ["r1"],
      ),
    );

    reads[1]!.answer(inbox({ unread8h: [{ ...hiddenRow, sessionId: "r2" }] }));
    await vi.waitFor(() =>
      expect(runtime.summary.getSnapshot().hiddenInbox?.tiers.unread8h).toEqual(
        ["r2"],
      ),
    );

    // Reverse completion order: r4 starts after r3, r4 lands first, r3 is ignored.
    emitUpdate("r3");
    await vi.advanceTimersByTimeAsync(500);
    emitUpdate("r4");
    await vi.advanceTimersByTimeAsync(500);
    expect(reads).toHaveLength(4);

    reads[3]!.answer(inbox({ unread8h: [{ ...hiddenRow, sessionId: "r4" }] }));
    await vi.waitFor(() =>
      expect(runtime.summary.getSnapshot().hiddenInbox?.tiers.unread8h).toEqual(
        ["r4"],
      ),
    );

    reads[2]!.answer(inbox({ unread8h: [{ ...hiddenRow, sessionId: "r3" }] }));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(runtime.summary.getSnapshot().hiddenInbox?.tiers.unread8h).toEqual([
      "r4",
    ]);
    release();
    releaseBridge();
  } finally {
    vi.useRealTimers();
  }
});
