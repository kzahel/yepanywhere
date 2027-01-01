import { afterEach, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiAttachmentUploads } from "../../src/core-api/attachment-uploads.js";
import { HostedMessageQueue } from "../../src/sdk/providers/hosted-message-queue.js";
import { ProjectStoragePolicy } from "../../src/projects/projectStoragePolicy.js";
import { SessionQueuePersistenceService } from "../../src/services/SessionQueuePersistenceService.js";
import { runIdleSweeps } from "../../src/lib/processIdleSweep.js";
import {
  Process,
  MessageQueue,
  createControllableIterator,
  waitFor,
  withSessionQueuePersistence,
  type UrlProjectId,
} from "../process.test-support.js";
import { openSqliteOrThrow } from "../../src/storage/sqlite.js";
import { migrateDiscoveryDatabase } from "../../src/storage/discovery-sqlite.js";
import { ApiReceiptStore } from "../../src/core-api/receipt-store.js";
import { SessionCommands } from "../../src/core-api/session-commands.js";
import { nativeSessionCommandOwner } from "../../src/core-api/native-session-commands.js";
import { CoreApi } from "../../src/core-api/service.js";
import { taskDelivery } from "../../src/routes/task-boundary.js";
import { apiSessionState } from "../../src/core-api/owned-sessions.js";
import { SUPERUSER } from "../../src/auth/principal.js";
import type { ApiReceipt } from "../../src/core-api/command-contracts.js";
import type { ApiPendingInput } from "../../src/core-api/input-contracts.js";
import type { SDKMessage } from "../../src/sdk/types.js";

const controllers: ReturnType<typeof createControllableIterator>[] = [];
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of controllers.splice(0)) c.finish();
  for (const close of cleanup.splice(0).reverse()) await close();
});

const launch = { id: "parent", launchId: "launch", management: true as const };

function fixture(
  options: {
    provider?: "codex" | "claude" | "pi";
    commands?: string[];
    persistence?: SessionQueuePersistenceService;
    running?: boolean;
    attachmentUploads?: ApiAttachmentUploads;
    attachmentStoragePolicy?: ProjectStoragePolicy;
    commandsGate?: () => Promise<void>;
    tokens?: number;
    duringUsage?: () => void;
    steerNowDefault?: boolean;
    /** Steer through the provider queue, as Claude does. */
    steers?: boolean;
  } = {},
) {
  const c = createControllableIterator();
  controllers.push(c);
  const queue = new MessageQueue();
  const run = vi.fn(async () => ({
    handled: options.provider !== "claude",
    // Pi's RPC reply is itself the completion evidence.
    ...(options.provider === "pi" ? { completion: "completed" as const } : {}),
  }));
  const process = new Process(c.iterator, {
    projectPath: "/test",
    projectId: "p" as UrlProjectId,
    sessionId: "target",
    provider: options.provider ?? "codex",
    queue,
    runProviderCommandFn: run,
    ...(options.steers
      ? {
          steerUsesMessageQueue: true,
          steerFn: async (message) => {
            queue.push(message);
            return true;
          },
        }
      : {}),
    supportedCommandsFn: async () => {
      await options.commandsGate?.();
      return (options.commands ?? ["compact"]).map((name) => ({
        name,
        description: name,
      }));
    },
    sessionQueuePersistenceService: options.persistence,
    abortFn: async () => c.finish(),
    interruptFn: async () => true,
    idleTimeoutMs: 60_000,
  });
  const database = openSqliteOrThrow(":memory:");
  migrateDiscoveryDatabase(database);
  const store = new ApiReceiptStore(database);
  const running = options.running ?? true;
  let enabled = true;
  const compact = vi.fn(async () => {});
  const rewind = vi.fn(async () => {});
  const fresh = vi.fn(async () => process);
  const deliver = taskDelivery(
    {
      getProcessForSession: () => process,
      getQueueInfo: () => [],
      startSession: fresh,
      reactivateSession: async () => process,
      newTaskUsage: async () => {
        options.duringUsage?.();
        return { inputTokens: options.tokens, contextWindow: 200000 };
      },
      compactForNewTask: compact,
    },
    undefined,
    rewind,
  );
  const commands = new SessionCommands(
    "A",
    store,
    nativeSessionCommandOwner({
      taskDelivery: deliver,
      supervisor: {
        startSession: async () => {
          throw new Error("Unexpected launch");
        },
        getAllProcesses: () => (running ? [process] : []),
        getProcessForSession: (id) =>
          running && id === "target" ? process : undefined,
      },
      sessionQueuePersistenceService: options.persistence,
      attachmentStoragePolicy: options.attachmentStoragePolicy,
      globalInstructions: () => undefined,
      steerNowDefault: () => options.steerNowDefault ?? false,
    }),
    () => enabled,
    undefined,
    undefined,
    options.attachmentUploads,
  );
  const core = new CoreApi("A", {
    commands,
    projects: async () => ({ items: [] }),
    providers: async () => [],
    sessions: async () => ({
      items: [
        {
          id: "target",
          projectId: "p",
          provider: options.provider ?? "codex",
          title: null,
          updatedAt: "",
          state: "in-turn",
        },
      ],
    }),
  });
  cleanup.push(async () => {
    commands.close();
    await commands.idle();
    store.close();
    database.close();
  });
  const event = async (message: SDKMessage) => {
    const marker = Math.random();
    let resolve!: () => void;
    const seen = new Promise<void>((r) => (resolve = r));
    const off = process.subscribe((e) => {
      if (e.type === "message" && e.message.marker === marker) resolve();
    });
    c.push({ ...message, marker, session_id: "target" });
    await seen;
    off();
    await Promise.resolve();
  };
  const call = (operation: Parameters<CoreApi["call"]>[0], input = {}) =>
    core.call(operation, SUPERUSER, { sessionId: "target", launch, ...input });
  const create = (requestId: string, body: Record<string, unknown>) =>
    call("createInput", { body: { requestId, ...body } }) as Promise<
      ApiReceipt & { requestedSessionId: string }
    >;
  const list = async () =>
    ((await call("inputs")) as { items: ApiPendingInput[] }).items;
  const cancel = (requestId: string, inputId: string) =>
    call("cancelInput", {
      inputId,
      body: { requestId },
    }) as Promise<ApiReceipt>;
  return {
    process,
    compact,
    rewind,
    fresh,
    queue,
    run,
    store,
    event,
    create,
    list,
    cancel,
    commands,
    receipt: (receiptId: string) =>
      call("receipt", { receiptId }) as Promise<ApiReceipt>,
    disable: () => {
      enabled = false;
    },
  };
}

it.each([
  ["", 149999, false],
  ["", 150000, true],
  [" 60%", 119999, false],
  [" compact 60%", 120000, true],
  [" 50k", undefined, false],
  [" 0", undefined, true],
  [" always", undefined, true],
] as const)(
  "evaluates /new-task%s against live input %s before delivering once",
  async (header, tokens, shouldCompact) => {
    const f = fixture({ tokens });
    await f.event({ type: "result" });
    const body = {
      type: "prompt",
      text: `/new-task${header}\nUser representative: Next\n  details`,
    };
    const result = await f.create("task-request", body);
    await f.commands.idle();
    expect(f.store.get(result.id)?.state).toBe("accepted");
    expect((await f.create("task-request", body)).id).toBe(result.id);
    expect(f.compact).toHaveBeenCalledTimes(shouldCompact ? 1 : 0);
    expect(f.queue.drain()).toMatchObject([
      {
        text: "User representative: Next\n  details",
        metadata: { sourceSessionId: "parent", apiSubmissionId: result.id },
      },
    ]);
  },
);

it.each(["/new-task", "/clear", "/clear 1"])(
  "refuses deferred %s on an active turn before reserving input",
  async (header) => {
    const f = fixture();
    await expect(
      f.create("task-request", {
        type: "prompt",
        delivery: "deferred",
        text: header + "\nNext",
      }),
    ).rejects.toMatchObject({ status: 409, code: "session_not_ready" });
    expect(await f.list()).toEqual([]);
    expect(f.queue.depth).toBe(0);
  },
);

it("does not compact or send the task when authority is lost while reading usage", async () => {
  const f = fixture({ tokens: 150000, duringUsage: () => f.disable() });
  await f.event({ type: "result" });
  const receipt = await f.create("task-request", {
    type: "prompt",
    text: "/new-task\nNext",
  });
  await f.commands.idle();
  expect(f.store.get(receipt.id)).toMatchObject({ state: "failed" });
  expect(f.compact).not.toHaveBeenCalled();
  expect(f.queue.depth).toBe(0);
});

it.each([
  "/clear",
  "/clear 0",
  "/new-task clear always",
  "/new-task clear 50%",
])("starts %s with the body as the first prompt", async (header) => {
  const f = fixture({ tokens: 100000 });
  await f.event({ type: "result" });
  const result = await f.create("task-request", {
    type: "prompt",
    text: header + "\nNext",
  });
  await f.commands.idle();
  expect(f.store.get(result.id)?.state).toBe("accepted");
  expect(f.fresh).toHaveBeenCalledWith(
    "/test",
    expect.objectContaining({ text: "Next" }),
    f.process.permissionMode,
    expect.objectContaining({ providerName: "codex" }),
    expect.objectContaining({ projectId: "p" }),
  );
  expect(f.compact).not.toHaveBeenCalled();
  expect(f.queue.depth).toBe(0);
});

it("leaves an unconfirmed fresh launch uncertain rather than inviting a duplicate", async () => {
  const f = fixture();
  await f.event({ type: "result" });
  f.fresh.mockRejectedValueOnce(new Error("launch confirmation lost"));
  const result = await f.create("new-task-lost", {
    type: "prompt",
    text: "/clear\nNext",
  });
  await f.commands.idle();
  expect(f.store.get(result.id)).toMatchObject({
    state: "uncertain",
    delivery: "uncertain",
  });
});

it("awaits /clear N before sending the trailing body", async () => {
  const f = fixture({ provider: "claude" });
  await f.event({ type: "result" });
  let finish!: () => void;
  f.rewind.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  const task = await f.create("task-request", {
    type: "prompt",
    text: "/clear 3\nNext",
  });
  await waitFor(() =>
    expect(f.rewind).toHaveBeenCalledWith(
      "target",
      "p",
      3,
      expect.any(Function),
    ),
  );
  expect(f.queue.depth).toBe(0);
  finish();
  expect(task.state).toBe("dispatching");
  await f.commands.idle();
  expect(f.store.get(task.id)?.state).toBe("accepted");
  expect(f.queue.drain()).toMatchObject([{ text: "Next" }]);
});

it("queues compaction then a follow-up through YA's queue and reports the compaction outcome", async () => {
  const f = fixture();
  const compact = await f.create("compact-0001", {
    type: "compact",
    instructions: "keep decisions",
  });
  expect(compact).toMatchObject({
    kind: "input",
    state: "accepted",
    delivery: "unknown",
    completion: "unknown",
    input: { type: "compact", delivery: "deferred", status: "queued" },
  });
  const follow = await f.create("follow-0001", {
    type: "prompt",
    text: "FOLLOW_UP",
  });
  expect(follow.input).toEqual({
    type: "prompt",
    delivery: "steer",
    status: "queued",
  });
  // Nothing reached the provider during the active turn.
  expect(f.queue.depth).toBe(0);
  expect(await f.list()).toMatchObject([
    {
      id: compact.id,
      receiptId: compact.id,
      type: "compact",
      status: "queued",
      cancellable: true,
      text: "/compact keep decisions",
      creator: { origin: "coordination", sourceSessionId: "parent" },
    },
    { id: follow.id, type: "prompt", text: "FOLLOW_UP", cancellable: true },
  ]);

  await f.event({ type: "result" });
  await waitFor(() =>
    expect(f.run).toHaveBeenCalledWith("compact", "keep decisions"),
  );
  await waitFor(() =>
    expect(f.store.get(compact.id)?.input?.compaction).toBe("compacting"),
  );
  expect(apiSessionState(f.process)).toBe("compacting");
  expect((await f.list())[0]).toMatchObject({
    status: "compacting",
    cancellable: false,
  });
  await expect(f.cancel("cancel-0001", compact.id)).rejects.toMatchObject({
    code: "input_not_cancellable",
    status: 409,
  });

  await f.event({ type: "system", subtype: "compact_boundary" });
  await f.event({ type: "result" });
  await waitFor(() =>
    expect(f.store.get(compact.id)).toMatchObject({
      delivery: "consumed",
      completion: "compacted",
      input: { status: "released", compaction: "compacted" },
    }),
  );
  await waitFor(() => expect(f.queue.depth).toBe(1));
  expect(f.queue.drain()[0]?.text).toBe("FOLLOW_UP");
  expect(f.store.get(follow.id)?.input?.status).toBe("released");
  expect(apiSessionState(f.process)).not.toBe("compacting");
  expect(await f.list()).toEqual([]);
});

it("compacts a Pi session with instructions, then releases the follow-up", async () => {
  const f = fixture({ provider: "pi" });
  await expect(
    f.create("compact-pi-00", {
      type: "compact",
      instructions: "keep decisions",
      afterCompaction: "continue",
    }),
  ).rejects.toMatchObject({ code: "compaction_continuation_unsupported" });
  const compact = await f.create("compact-pi-01", {
    type: "compact",
    instructions: "keep decisions",
  });
  await f.create("prompt-pi-01", { type: "prompt", text: "NEXT" });
  await f.event({ type: "result" });
  await waitFor(() =>
    expect(f.store.get(compact.id)?.completion).toBe("compacted"),
  );
  expect(f.run).toHaveBeenCalledWith("compact", "keep decisions");
  await waitFor(() => expect(f.queue.depth).toBe(1));
  expect(f.queue.drain()[0]?.text).toBe("NEXT");
});

it("reports a failed compaction, holds later input, and releases it when the compaction is cancelled", async () => {
  const f = fixture();
  const compact = await f.create("compact-0002", { type: "compact" });
  const follow = await f.create("follow-0002", {
    type: "prompt",
    text: "NEXT",
    delivery: "patient",
  });
  await f.event({ type: "result" });
  await waitFor(() => expect(f.run).toHaveBeenCalledWith("compact", ""));
  await f.event({ type: "error", error: "compact refused" });
  await f.event({ type: "result" });
  await waitFor(() =>
    expect(f.store.get(compact.id)).toMatchObject({
      completion: "failed",
      input: { compaction: "failed" },
      failure: { code: "compaction_failed", message: "compact refused" },
    }),
  );
  expect(await f.list()).toMatchObject([
    { id: compact.id, status: "failed", cancellable: true },
    { id: follow.id, delivery: "patient", status: "queued" },
  ]);
  expect(f.queue.depth).toBe(0);
  const cancelled = await f.cancel("cancel-0002", compact.id);
  expect(cancelled).toMatchObject({ kind: "cancelInput" });
  await waitFor(() =>
    expect(f.store.get(cancelled.id)).toMatchObject({
      state: "accepted",
      result: { cancelled: true, inputId: compact.id },
    }),
  );
  expect(f.store.get(compact.id)).toMatchObject({
    delivery: "cancelled",
    completion: "failed",
    input: { status: "cancelled" },
  });
  await waitFor(() => expect(f.queue.depth).toBe(1));
  expect(f.queue.drain()[0]?.text).toBe("NEXT");
});

it("cancels queued prompts, refuses unknown ids and unsupported compaction before any receipt", async () => {
  const f = fixture({ provider: "claude", commands: [] });
  await expect(
    f.create("compact-0003", { type: "compact" }),
  ).rejects.toMatchObject({ code: "compaction_unsupported", status: 409 });
  await expect(
    f.create("steer-compact", { type: "compact", delivery: "steer" }),
  ).rejects.toMatchObject({ code: "invalid_request", status: 400 });
  const queued = await f.create("prompt-0003", {
    type: "prompt",
    delivery: "deferred",
    text: "LATER",
  });
  expect(f.store.get(queued.id)?.input?.status).toBe("queued");
  await expect(f.cancel("cancel-0003", "missing")).rejects.toMatchObject({
    code: "input_not_pending",
    status: 409,
  });
  const cancelled = await f.cancel("cancel-0004", queued.id);
  await waitFor(() =>
    expect(f.store.get(cancelled.id)?.result).toEqual({
      cancelled: true,
      inputId: queued.id,
    }),
  );
  expect(f.store.get(queued.id)).toMatchObject({
    delivery: "cancelled",
    input: { status: "cancelled" },
  });
  // The identical retry replays the receipt instead of failing on absence.
  expect((await f.cancel("cancel-0004", queued.id)).id).toBe(cancelled.id);
  await f.event({ type: "result" });
  expect(f.queue.depth).toBe(0);
  expect(await f.list()).toEqual([]);
  // Owner loss after cancellation does not turn it into uncertain delivery.
  await f.process.abort();
  expect(f.store.get(queued.id)?.delivery).toBe("cancelled");
});

it("marks a cancelled unconsumed steer cancelled, and an interrupted compaction uncertain", async () => {
  const f = fixture();
  // No steering hook: the steer waits in the provider queue, unconsumed.
  const steer = await f.create("steer-0001", {
    type: "prompt",
    text: "NOW",
    delivery: "steer",
  });
  expect(f.store.get(steer.id)?.input?.status).toBe("released");
  expect(f.queue.depth).toBe(1);
  const cancelled = await f.cancel("cancel-steer", steer.id);
  await waitFor(() =>
    expect(f.store.get(cancelled.id)?.state).toBe("accepted"),
  );
  expect(f.queue.depth).toBe(0);
  expect(f.store.get(steer.id)).toMatchObject({
    delivery: "cancelled",
    input: { status: "cancelled" },
  });
  expect(f.store.get(steer.id)?.failure).toBeUndefined();

  const compact = await f.create("compact-ended", { type: "compact" });
  await f.event({ type: "result" });
  await waitFor(() =>
    expect(f.store.get(compact.id)?.input?.compaction).toBe("compacting"),
  );
  await f.process.abort();
  await waitFor(() =>
    expect(f.store.get(compact.id)).toMatchObject({
      delivery: "uncertain",
      failure: { code: "delivery_uncertain" },
    }),
  );
});

it("refuses input whose command authority ends during admission, without queueing it", async () => {
  let open!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  const f = fixture({ commandsGate: () => gate });
  const pending = f.create("revoked-0001", { type: "compact" });
  await Promise.resolve();
  f.disable();
  open();
  await expect(pending).rejects.toMatchObject({ status: 403 });
  expect(await f.list()).toEqual([]);
  expect(f.store.get("revoked-0001")).toBeUndefined();
});

it("lists and cancels a restart-paused patient item without a running process", async () => {
  await withSessionQueuePersistence(async ({ service, projectId }) => {
    const now = new Date().toISOString();
    await service.upsertItem({
      id: "persisted-1",
      sessionId: "target",
      projectId,
      projectPath: "/test",
      provider: "claude",
      kind: "patient",
      message: {
        text: "RESUME ME",
        tempId: "composer-temp-1",
        metadata: { deliveryIntent: "patient", origin: "user" },
      },
      createdAt: now,
      updatedAt: now,
      queuedAt: now,
      status: "paused-after-restart",
    });
    const f = fixture({ persistence: service, running: false });
    expect(await f.list()).toMatchObject([
      {
        id: "composer-temp-1",
        receiptId: null,
        type: "prompt",
        delivery: "patient",
        status: "paused-after-restart",
        cancellable: true,
        text: "RESUME ME",
        creator: { origin: "user" },
      },
    ]);
    await expect(
      f.create("stopped-0001", { type: "prompt", text: "x" }),
    ).rejects.toMatchObject({ code: "session_not_running" });
    const cancelled = await f.cancel("cancel-0005", "composer-temp-1");
    await waitFor(() =>
      expect(f.store.get(cancelled.id)?.result).toEqual({
        cancelled: true,
        inputId: "composer-temp-1",
      }),
    );
    expect(service.listSession("target")).toEqual([]);
  });
});

it("claims compaction only from its own confirmed outcome, not consumed command text or drains", async () => {
  const f = fixture({ provider: "claude" });
  const compact = await f.create("compact-claude", { type: "compact" });
  await f.event({ type: "result" });
  await waitFor(() => expect(f.queue.depth).toBe(1));
  // Claude consumes /compact, but no compact boundary has been observed.
  const input = f.queue.generator();
  await input.next();
  expect(await f.receipt(compact.id)).toMatchObject({
    delivery: "unknown",
    completion: "unknown",
  });
  await input.return();

  const g = fixture();
  const drained = await g.create("compact-drain", { type: "compact" });
  await g.event({ type: "result" });
  await waitFor(() =>
    expect(g.store.get(drained.id)?.input?.compaction).toBe("compacting"),
  );
  g.process.drainDeferredMessages();
  // Removal without its own confirmed outcome is not success.
  expect(g.store.get(drained.id)).toMatchObject({
    delivery: "unknown",
    completion: "unknown",
    input: { status: "queued", compaction: "compacting" },
  });
  await g.process.abort();
  await waitFor(() =>
    expect(g.store.get(drained.id)?.delivery).toBe("uncertain"),
  );
  expect(g.store.get(drained.id)?.completion).not.toBe("compacted");
});

it("keeps input queued when an interrupt drains and requeues it", async () => {
  const f = fixture();
  const compact = await f.create("compact-int", { type: "compact" });
  const prompt = await f.create("prompt-int", {
    type: "prompt",
    text: "AFTER",
  });
  expect(await f.process.interrupt()).toBe(true);
  expect(f.queue.depth).toBe(0);
  expect((await f.list()).map((item) => item.id)).toEqual([
    compact.id,
    prompt.id,
  ]);
  expect(f.store.get(prompt.id)?.input?.status).toBe("queued");
  expect(f.store.get(compact.id)?.input?.status).toBe("queued");
});

it("steers exact text without provider-command translation and releases observers on shutdown", async () => {
  const f = fixture();
  const { listeners } = (
    f.process as unknown as { lifecycle: { listeners: Set<unknown> } }
  ).lifecycle;
  const baseline = listeners.size;
  await f.create("steer-slash", {
    type: "prompt",
    text: "/compact",
    delivery: "steer",
  });
  expect(f.run).not.toHaveBeenCalled();
  expect(f.queue.drain()[0]?.text).toBe("/compact");
  await f.create("queued-close", {
    type: "prompt",
    delivery: "deferred",
    text: "LATER",
  });
  await f.create("compact-close", { type: "compact" });
  expect(listeners.size).toBeGreaterThan(baseline);
  f.commands.close();
  expect(listeners.size).toBe(baseline);
});

it.each([true, false])(
  "sends a steer after its sender's own queued input, in a running turn: %s",
  async (inTurn) => {
    const f = fixture({ provider: "claude", steers: true });
    if (!inTurn) await f.event({ type: "result" });
    const steer = { type: "prompt", delivery: "steer" };
    // Patient input waits even at rest, for the session's quiet interval.
    f.process.deferMessage({
      text: "from the user",
      tempId: "user-1",
      metadata: { deliveryIntent: "patient", origin: "user" },
    });
    const first = await f.create("order-first", {
      type: "prompt",
      text: "when done, FIRST",
      delivery: "patient",
    });
    const second = await f.create("order-second", { ...steer, text: "SECOND" });
    expect(f.queue.drain().map(({ text }) => text)).toEqual([
      "when done, FIRST",
      "SECOND",
    ]);
    expect((await f.list()).map(({ id }) => id)).toEqual(["user-1"]);
    for (const { id } of [first, second])
      expect(f.store.get(id)?.input?.status).toBe("released");
  },
);

it.each([true, false])(
  "steers by the user's own Steer now choice: %s",
  async (steerNowDefault) => {
    const f = fixture({
      provider: "claude",
      steers: true,
      steerNowDefault,
    });
    await f.create("queued-first", {
      type: "prompt",
      delivery: "deferred",
      text: "FIRST",
    });
    await f.create("then-steer", {
      type: "prompt",
      text: "SECOND",
      delivery: "steer",
    });
    expect(
      f.queue
        .drain()
        .map(({ metadata }) => [
          metadata?.deliveryIntent,
          metadata?.steerNow ?? false,
        ]),
    ).toEqual([
      ["steer", steerNowDefault],
      ["steer", steerNowDefault],
    ]);
  },
);

it("holds a steer behind its sender's queued compaction", async () => {
  const f = fixture();
  await f.create("own-compact", { type: "compact" });
  const steer = await f.create("steer-behind", {
    type: "prompt",
    text: "AFTER",
    delivery: "steer",
  });
  expect(f.queue.depth).toBe(0);
  expect(steer.input?.status).toBe("queued");
  expect(await f.list()).toMatchObject([
    { type: "compact" },
    { id: steer.id, delivery: "steer" },
  ]);
});

it("defaults prompt delivery to steer when neither delivery nor steerAfterSeconds is given", async () => {
  const f = fixture({ provider: "claude", steers: true });
  const steered = await f.create("default-steer-1", {
    type: "prompt",
    text: "URGENT",
  });
  expect(steered.input).toEqual({
    type: "prompt",
    delivery: "steer",
    status: "released",
  });
  // Explicit default delivery produces the same retry payload hash.
  expect(
    (
      await f.create("default-steer-1", {
        type: "prompt",
        text: "URGENT",
        delivery: "steer",
      })
    ).id,
  ).toBe(steered.id);
  expect(f.queue.drain().map(({ text }) => text)).toEqual(["URGENT"]);
  expect(await f.list()).toEqual([]);
});

it("lists a delivery deadline, and refuses one on an immediate steer", async () => {
  const f = fixture();
  const input = { type: "prompt", text: "SOON", steerAfterSeconds: 60 };
  const receipt = await f.create("deadline-1", input);
  expect(
    (await f.create("deadline-1", { ...input, delivery: "deferred" })).id,
  ).toBe(receipt.id);
  expect(await f.list()).toMatchObject([
    {
      id: receipt.id,
      delivery: "deferred",
      deliveryDeadlineAt: new Date(
        Date.parse(receipt.createdAt) + 60_000,
      ).toISOString(),
    },
  ]);
  await expect(
    f.create("deadline-2", { ...input, delivery: "steer" }),
  ).rejects.toMatchObject({ code: "invalid_request" });
});

it("keeps consumed input released when unrelated queued input is cancelled", async () => {
  const f = fixture();
  const first = await f.create("joined-1", {
    type: "prompt",
    delivery: "deferred",
    text: "ONE",
  });
  const second = await f.create("joined-2", {
    type: "prompt",
    delivery: "deferred",
    text: "TWO",
  });
  // Interrupt joins both into one provider turn.
  expect(await f.process.interrupt()).toBe(true);
  expect(f.queue.depth).toBe(1);
  const input = f.queue.generator();
  await input.next();
  await input.return();
  await waitFor(() =>
    expect(f.store.get(second.id)?.delivery).toBe("consumed"),
  );
  const later = await f.create("joined-3", {
    type: "prompt",
    delivery: "deferred",
    text: "THREE",
  });
  await f.cancel("cancel-later", later.id);
  await waitFor(() =>
    expect(f.store.get(later.id)?.delivery).toBe("cancelled"),
  );
  for (const id of [first.id, second.id])
    expect(f.store.get(id)).toMatchObject({
      delivery: "consumed",
      input: { status: "released" },
    });
});

it("keeps a restart-paused patient attachment after its reusable staged ID expires", async () => {
  const root = await mkdtemp(join(tmpdir(), "ya-v0-patient-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  let now = Date.now();
  const uploads = new ApiAttachmentUploads(root, undefined, () => now);
  const persistence = new SessionQueuePersistenceService({ dataDir: root });
  await persistence.initialize();
  const f = fixture({
    persistence,
    attachmentUploads: uploads,
    attachmentStoragePolicy: new ProjectStoragePolicy({
      dataDir: root,
      getMode: () => "app-data",
    }),
  });
  const bytes = Buffer.from("file survives the staging lifetime");
  const creator = f.commands.creator(launch);
  const uploaded = await uploads.upload(
    creator,
    "p",
    "patient-file-upload",
    0,
    {
      name: "patient.txt",
      mimeType: "text/plain",
      sha256: createHash("sha256").update(bytes).digest("hex"),
      size: bytes.length,
      data: bytes.toString("base64"),
    },
    () => {},
  );
  const body = {
    type: "prompt",
    text: "",
    delivery: "patient",
    attachmentIds: [uploaded.attachmentId],
  };
  const receipt = await f.create("patient-file-message", body);
  expect(receipt).toMatchObject({
    state: "accepted",
    input: { status: "queued" },
  });
  expect(persistence.listSession("target")).toHaveLength(1);
  now = Date.parse(uploaded.expiresAt) + 1;
  runIdleSweeps(now);
  await uploads.idle();
  expect(await f.create("patient-file-message", body)).toMatchObject({
    id: receipt.id,
  });
  await expect(f.create("patient-file-new-key", body)).rejects.toMatchObject({
    code: "attachment_not_found",
  });
  const reopened = new SessionQueuePersistenceService({ dataDir: root });
  await reopened.initialize();
  const [paused] = reopened.listSession("target");
  expect(paused).toMatchObject({ status: "paused-after-restart" });
  const [file] = paused?.message.attachments ?? [];
  expect(await readFile(file!.path)).toEqual(bytes);
  expect(f.queue.depth).toBe(0);
});

it("re-queues and restores receipt/persistence when a hosted worker rejects queuePush", async () => {
  await withSessionQueuePersistence(async ({ service: persistence }) => {
    const c = createControllableIterator();
    controllers.push(c);
    const sentFrames: unknown[] = [];
    const hostedQueue = new HostedMessageQueue(
      0,
      (frame) => sentFrames.push(frame),
      async () => Promise.reject(new Error("unused")),
    );
    const process = new Process(c.iterator, {
      projectPath: "/test",
      projectId: "p" as UrlProjectId,
      sessionId: "target",
      provider: "codex",
      queue: hostedQueue,
      sessionQueuePersistenceService: persistence,
      abortFn: async () => c.finish(),
      interruptFn: async () => true,
      idleTimeoutMs: 60_000,
    });
    const database = openSqliteOrThrow(":memory:");
    migrateDiscoveryDatabase(database);
    const store = new ApiReceiptStore(database);
    const commands = new SessionCommands(
      "A",
      store,
      nativeSessionCommandOwner({
        supervisor: {
          startSession: async () => {
            throw new Error("Unexpected launch");
          },
          getAllProcesses: () => [process],
          getProcessForSession: (id) => (id === "target" ? process : undefined),
        },
        sessionQueuePersistenceService: persistence,
        globalInstructions: () => undefined,
      }),
      () => true,
    );
    const core = new CoreApi("A", {
      commands,
      projects: async () => ({ items: [] }),
      providers: async () => [],
      sessions: async () => ({
        items: [
          {
            id: "target",
            projectId: "p",
            provider: "codex",
            title: null,
            updatedAt: "",
            state: "in-turn",
          },
        ],
      }),
    });
    cleanup.push(async () => {
      commands.close();
      await commands.idle();
      store.close();
      database.close();
    });
    const emitResult = async () => {
      const marker = Math.random();
      let resolve!: () => void;
      const seen = new Promise<void>((r) => (resolve = r));
      const off = process.subscribe((e) => {
        if (e.type === "message" && e.message.marker === marker) resolve();
      });
      c.push({ type: "result", marker, session_id: "target" } as SDKMessage);
      await seen;
      off();
      await Promise.resolve();
    };

    // 1. Queue a patient prompt while Codex is in-turn.
    const receipt = (await core.call("createInput", SUPERUSER, {
      sessionId: "target",
      launch,
      body: {
        requestId: "hosted-reject-requeue-01",
        type: "prompt",
        text: "BOSS_PROMPT",
        delivery: "patient",
      },
    })) as ApiReceipt;
    expect(receipt.input).toMatchObject({ status: "queued" });
    expect(persistence.listSession("target")).toHaveLength(1);

    // 2. Turn ends -> Hono promotes and sends queuePush with a numeric id.
    await emitResult();
    await waitFor(() =>
      expect(
        sentFrames.filter(
          (frame) => (frame as { type?: string }).type === "queuePush",
        ),
      ).toHaveLength(1),
    );
    const firstPush = sentFrames.find(
      (frame) => (frame as { type?: string }).type === "queuePush",
    ) as { id: number };
    expect(typeof firstPush.id).toBe("number");
    expect(store.get(receipt.id)?.input?.status).toBe("released");

    // An unrelated queued input cancelled before consumption must not cancel
    // the already-promoted prompt, and an unmatched push id must not reject it.
    const unrelated = (await core.call("createInput", SUPERUSER, {
      sessionId: "target",
      launch,
      body: {
        requestId: "hosted-unrelated-cancel-01",
        type: "prompt",
        text: "UNRELATED",
        delivery: "deferred",
      },
    })) as ApiReceipt;
    await core.call("cancelInput", SUPERUSER, {
      sessionId: "target",
      launch,
      inputId: unrelated.id,
      body: { requestId: "hosted-unrelated-cancel-02" },
    });
    expect(
      hostedQueue.rejectPushById(-9999, "unrelated error"),
    ).toBeUndefined();
    expect(store.get(receipt.id)?.input?.status).toBe("released");

    // 3. Simulate an incumbent worker echoing the push id in rpcResult error.
    hostedQueue.rejectPushById(
      firstPush.id,
      "A provider-host session turn is already active",
    );
    await process.waitForPatientQueuePersistenceIdle();
    expect(store.get(receipt.id)).toMatchObject({
      delivery: "unknown",
      input: { status: "queued" },
    });
    expect(persistence.listSession("target")).toHaveLength(1);
    const pending = (await core.call("inputs", SUPERUSER, {
      sessionId: "target",
      launch,
    })) as { items: ApiPendingInput[] };
    expect(pending.items.map((item) => item.id)).toEqual([receipt.id]);

    // 4. Next turn ends -> promoted again and confirmed yielded by the worker.
    await emitResult();
    await waitFor(() =>
      expect(
        sentFrames.filter(
          (frame) => (frame as { type?: string }).type === "queuePush",
        ),
      ).toHaveLength(2),
    );
    hostedQueue.notifyYielded([receipt.id]);
    expect(store.get(receipt.id)).toMatchObject({
      state: "accepted",
      delivery: "consumed",
      input: { status: "released" },
    });

    // 5. If the process is no longer admitting input when a push is rejected,
    // the receipt records a terminal input_rejected failure instead of staying
    // silently at released/unknown.
    const second = (await core.call("createInput", SUPERUSER, {
      sessionId: "target",
      launch,
      body: {
        requestId: "hosted-reject-terminal-02",
        type: "prompt",
        text: "SECOND_PROMPT",
        delivery: "patient",
      },
    })) as ApiReceipt;
    await emitResult();
    await waitFor(() =>
      expect(
        sentFrames.filter(
          (frame) => (frame as { type?: string }).type === "queuePush",
        ),
      ).toHaveLength(3),
    );
    // End the process before the worker rejection arrives.
    await process.abort();
    hostedQueue.rejectPendingPush(second.id, "Provider worker exited");
    expect(store.get(second.id)).toMatchObject({
      delivery: "uncertain",
      failure: {
        code: expect.stringMatching(/^(input_rejected|delivery_uncertain)$/),
      },
    });
  });
});
