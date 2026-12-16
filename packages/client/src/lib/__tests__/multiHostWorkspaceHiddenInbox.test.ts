// @vitest-environment jsdom
import {
  encodeCapabilityIds,
  SERVER_CAPABILITIES,
  SESSION_LABELS_CAPABILITY,
} from "@yep-anywhere/shared";
import {
  type CollectionUpdate,
  collectionView,
  diffCollectionView,
} from "@yep-anywhere/shared/collection-updates";
import { afterEach, expect, it, vi } from "vitest";
import type { InboxResponse, VersionInfo } from "../../api/client";
import { asClientSummarySourceKey } from "../clientSummarySourceKey";
import {
  collectionQueryIsLive,
  retainCollectionUpdates,
} from "../collectionUpdates";
import {
  INBOX_HIDDEN_QUERY_KEY,
  INBOX_INCLUDE_HIDDEN_COLLECTION_UPDATES_PATH,
} from "../inboxQuery";
import { retainMultiHostHiddenInbox } from "../multiHostWorkspaceInbox";
import { createSourceRuntimeRegistry } from "../sourceRuntime";
import { FakeSourceTransport } from "../transport/FakeSourceTransport";

const LABELS = {
  current: "0.15.2",
  capabilities: [SESSION_LABELS_CAPABILITY],
} as unknown as VersionInfo;
/** A labels server whose retained collections are withdrawn. */
const LEGACY_LABELS = {
  ...LABELS,
  deniedCapabilityBits: encodeCapabilityIds([
    SERVER_CAPABILITIES.retainedSessionCollections.id,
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
  for (const dispose of disposers.splice(0)) dispose();
});

function fixture(
  name: string,
  fetch: (path: string) => Promise<unknown>,
): {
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
    runtime: registry.getOrCreateSourceRuntime(sourceKey),
    fetch: fetchSpy,
    streams,
  };
}

it("reads the legacy hidden Inbox into its own membership, leaving the default Inbox alone", async () => {
  const { runtime, fetch } = fixture("legacy", async () =>
    inbox({ unread8h: [hiddenRow] }),
  );
  runtime.summary.reportInboxCollectionSnapshot(inbox(), 1);
  const release = retainMultiHostHiddenInbox(runtime, LEGACY_LABELS);
  await vi.waitFor(() =>
    expect(runtime.summary.getSnapshot().hiddenInbox?.tiers.unread8h).toEqual([
      "hidden-done",
    ]),
  );
  expect(fetch.mock.calls.map(([path]) => path)).toEqual([
    "/inbox?includeHidden=1",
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
  const release = retainMultiHostHiddenInbox(runtime, LEGACY_LABELS);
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
