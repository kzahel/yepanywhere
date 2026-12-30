import { PassThrough } from "node:stream";
import { expect, it } from "vitest";
import { ProviderRuntimeTurnLedger } from "../../../../../scripts/provider-runtime-turns.mjs";
import { ProviderSessionOwner } from "../../../src/sdk/providers/provider-session-owner.js";
import { startFakeProviderSession } from "./provider-runtime-fake.js";

it("queues two receipt-keyed turns behind busy provider work without steering or merging", async () => {
  let ledger: InstanceType<typeof ProviderRuntimeTurnLedger>;
  const records: Record<string, unknown>[] = [];
  const receipts: Record<string, unknown>[][] = [];
  const owner = new ProviderSessionOwner({
    runtimeId: "runtime",
    emitSupervisor: (message) => ledger.handleWorkerMessage(runtime, message),
  });
  const runtime = {
    runtimeId: "runtime",
    harness: "codex",
    providerSessionId: "target",
    child: {
      connected: true,
      send: (message: unknown) => owner.handleSupervisorMessage(message),
    },
  };
  ledger = new ProviderRuntimeTurnLedger({
    resolveRuntime: async () => runtime,
    writeReceipts: (rows) => {
      receipts.push(rows);
    },
  });
  await owner.start(async (hooks) => ({
    session: await startFakeProviderSession({}, hooks),
  }));
  owner.attach("controller", "generation", () => {});
  owner.begin();
  const send = async (submissionId: string, eventual: boolean) => {
    const socket = new PassThrough();
    socket.on("data", (data) => records.push(JSON.parse(data.toString())));
    await ledger.open(
      {
        id: submissionId,
        submissionId,
        target: { harness: "codex", providerSessionId: "target" },
        message: { text: submissionId },
        eventual,
      },
      socket,
    );
  };
  try {
    await owner.handleControllerRequest("controller", {
      type: "queuePush",
      message: { text: "hold" },
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    await send("immediate", false);
    expect(records.find((row) => row.id === "immediate")).toMatchObject({
      type: "error",
      outcome: "busy",
      accepted: false,
    });
    await send("first", true);
    await send("second", true);
    await send("first", true);
    expect(ledger.status("first")).toMatchObject({
      accepted: true,
      delivery: "queued",
    });
    expect(receipts.at(-1)?.filter((row) => row.accepted)).toHaveLength(2);
    expect(records.some((row) => row.type === "started")).toBe(false);
    await send("cancelled", true);
    expect(ledger.interrupt("cancelled").requested).toBe(true);
    expect(ledger.status("cancelled")).toMatchObject({
      delivery: "queued",
      outcome: "interrupted",
    });
    expect(records.some((row) => row.type === "started")).toBe(false);
    await owner.handleControllerRequest("controller", {
      type: "rpc",
      id: 1,
      method: "interrupt",
      args: [],
    });
    await expect.poll(() => ledger.status("second").state).toBe("terminal");
    for (const id of ["first", "second"]) {
      expect(ledger.status(id)).toMatchObject({
        accepted: true,
        delivery: "started",
        outcome: "completed",
      });
    }
    const events = records.filter(
      (row) => row.type === "providerEvent" && row.id === "second",
    );
    expect(JSON.stringify(events)).toContain("echo:second");
    expect(JSON.stringify(events)).not.toContain("echo:first");
    await owner.handleControllerRequest("controller", {
      type: "queuePush",
      message: { text: "hold" },
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    await send("doomed", true);
    await owner.shutdown("recipient died");
    expect(ledger.status("doomed")).toMatchObject({
      accepted: true,
      delivery: "queued",
      outcome: "not-alive",
    });
    await send("dead", true);
    expect(ledger.status("dead")).toMatchObject({
      accepted: false,
      outcome: "not-alive",
    });
  } finally {
    ledger.shutdown();
    await owner.shutdown("test cleanup");
  }
});

it("buffers controller queuePush behind an active auxiliary session-turn and delivers it next", async () => {
  let ledger: InstanceType<typeof ProviderRuntimeTurnLedger>;
  const records: Record<string, unknown>[] = [];
  const controllerFrames: Record<string, unknown>[] = [];
  const owner = new ProviderSessionOwner({
    runtimeId: "runtime-race",
    emitSupervisor: (message) => ledger.handleWorkerMessage(runtime, message),
  });
  const runtime = {
    runtimeId: "runtime-race",
    harness: "codex",
    providerSessionId: "target",
    child: {
      connected: true,
      send: (message: unknown) => owner.handleSupervisorMessage(message),
    },
  };
  ledger = new ProviderRuntimeTurnLedger({
    resolveRuntime: async () => runtime,
    writeReceipts: () => {},
  });
  await owner.start(async (hooks) => ({
    session: await startFakeProviderSession({}, hooks),
  }));
  owner.attach("controller", "generation", (frame) => {
    controllerFrames.push(frame as Record<string, unknown>);
  });
  owner.begin();
  const send = async (submissionId: string, text = submissionId) => {
    const socket = new PassThrough();
    socket.on("data", (data) => records.push(JSON.parse(data.toString())));
    await ledger.open(
      {
        id: submissionId,
        submissionId,
        target: { harness: "codex", providerSessionId: "target" },
        message: { text },
        eventual: true,
      },
      socket,
    );
  };
  try {
    // 1. Occupy the provider with an active turn and queue two auxiliary turns.
    // aux-1 uses text "hold" so it stays actively in-turn (auxiliarySubmission !== null)
    // while Hono's queuePush arrives.
    await owner.handleControllerRequest("controller", {
      type: "queuePush",
      message: { uuid: "hold-1", text: "hold" },
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    await send("aux-1", "hold");
    await send("aux-2");

    // 2. End hold-1; drainDeferredSubmissions() immediately starts aux-1.
    await owner.handleControllerRequest("controller", {
      type: "rpc",
      id: 1,
      method: "interrupt",
      args: [],
    });
    await expect.poll(() => ledger.status("aux-1").delivery).toBe("started");

    // 3. While aux-1 is active (auxiliarySubmission !== null), Hono
    // promotes a queued prompt and also cancels another buffered prompt.
    await owner.handleControllerRequest("controller", {
      type: "queuePush",
      message: {
        uuid: "hono-boss-1",
        tempId: "hono-boss-1",
        text: "boss-prompt",
      },
    });
    await owner.handleControllerRequest("controller", {
      type: "queuePush",
      message: {
        uuid: "hono-cancel-me",
        tempId: "hono-cancel-me",
        text: "cancel-me",
      },
    });
    await owner.handleControllerRequest("controller", {
      type: "removeQueued",
      tempId: "hono-cancel-me",
    });
    const replace = async (id: number, ...args: unknown[]) => {
      await owner.handleControllerRequest("controller", {
        type: "rpc",
        id,
        method: "replaceQueued",
        args,
      });
      return controllerFrames.find(
        (frame) => frame.type === "rpcResult" && frame.id === id,
      )?.result;
    };
    // One it holds back is replaced; one its provider has read is not.
    expect(
      await replace(10, "hono-boss-1", {
        uuid: "hono-boss-rest",
        text: "boss-prompt",
      }),
    ).toBe(true);
    expect(await replace(11, "hold-1", { uuid: "again", text: "hold" })).toBe(
      false,
    );

    // 4. End aux-1; what replaced hono-boss-1 must drain and run before aux-2.
    await owner.handleControllerRequest("controller", {
      type: "rpc",
      id: 2,
      method: "interrupt",
      args: [],
    });
    await expect.poll(() => ledger.status("aux-2").state).toBe("terminal");

    // Both auxiliary turns completed, and hono-boss-rest was yielded between them
    // while hono-cancel-me was removed cleanly without ever running.
    const yieldedUuids = controllerFrames
      .filter((frame) => frame.type === "queueYielded")
      .flatMap((frame) => frame.uuids as string[]);
    expect(yieldedUuids).toContain("hono-boss-rest");
    expect(yieldedUuids).not.toContain("hono-boss-1");
    expect(yieldedUuids).not.toContain("again");
    expect(yieldedUuids).not.toContain("hono-cancel-me");

    const assistantTexts = controllerFrames
      .filter(
        (frame) =>
          frame.type === "event" &&
          (frame.message as { type?: string }).type === "assistant",
      )
      .map((frame) => JSON.stringify(frame.message));
    const bossIdx = assistantTexts.findIndex((t) =>
      t.includes("echo:boss-prompt"),
    );
    const aux2Idx = assistantTexts.findIndex((t) => t.includes("echo:aux-2"));
    expect(bossIdx).toBeGreaterThanOrEqual(0);
    expect(aux2Idx).toBeGreaterThan(bossIdx);

    // Structured queuePushRejected frame when emitControllerError handles queuePush.
    owner.emitControllerError(
      {
        type: "queuePush",
        message: { uuid: "bad-1", tempId: "bad-1", text: "bad" },
      },
      new Error("Provider session is not ready"),
    );
    expect(controllerFrames.at(-1)).toEqual({
      type: "queuePushRejected",
      uuid: "bad-1",
      tempId: "bad-1",
      error: "Provider session is not ready",
    });
  } finally {
    ledger.shutdown();
    await owner.shutdown("test cleanup");
  }
});
