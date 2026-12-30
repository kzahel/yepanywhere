import { describe, expect, it, vi } from "vitest";
import {
  MessageQueue,
  Process,
  createControllableIterator,
  createMockIterator,
  waitFor,
} from "./process.test-support.js";
import type { SDKMessage, UrlProjectId } from "./process.test-support.js";
import type { UserMessage } from "../src/sdk/types.js";

describe("MessageQueue", () => {
  it("reports whether the provider read a note put on its input", async () => {
    const controlled = createControllableIterator();
    const queue = new MessageQueue();
    const settled: string[] = [];
    let release!: () => void;
    const changing = new Promise<void>((done) => {
      release = done;
    });
    const process = new Process(controlled.iterator, {
      projectPath: "/test",
      projectId: "proj-1" as UrlProjectId,
      sessionId: "receiver",
      provider: "claude",
      queue,
      prepareInputFn: (_id, message) => ({
        ...message,
        heldNote: { id: `note ${message.text}`, block: "" },
      }),
      noteSettledFn: (_id, note, read) =>
        settled.push(`${note} ${read ? "read" : "lost"}`),
      setModelFn: () => changing,
      setEffortFn: async () => {},
    });
    try {
      process.queueMessage({ text: "a", tempId: "a" });
      expect(await process.cancelUnconfirmedSteerMessage("a")).toBe(true);
      expect(settled).toEqual(["note a lost"]);

      const change = process.setModelAndEffort({
        model: "m",
        requestedModel: "m",
      });
      for (const tempId of ["b", "c"])
        process.deferMessage({
          text: tempId,
          tempId,
          metadata: { deliveryIntent: "patient" },
        });
      expect(process.steerQueuedMessagesThrough("b").success).toBe(false);
      expect(settled.splice(0)).toEqual(["note a lost", "note b lost"]);
      release();
      await change;
      process.cancelDeferredMessage("b");
      process.cancelDeferredMessage("c");

      process.queueMessage({ text: "d" });
      await queue[Symbol.asyncIterator]().next();
      expect(settled.splice(0)).toEqual(["note d read"]);
      process.queueMessage({ text: "e" });
      controlled.finish();
      await process.abort();
      expect(settled).toEqual(["note e lost"]);
    } finally {
      release();
      controlled.finish();
      await process.abort();
    }
  });

  it("owes a note again when input behind it was read first", async () => {
    const controlled = createControllableIterator();
    let yielded!: (messages: UserMessage[]) => void;
    const pushed: UserMessage[] = [];
    const settled: string[] = [];
    const process = new Process(controlled.iterator, {
      projectPath: "/test",
      projectId: "proj-1" as UrlProjectId,
      sessionId: "receiver",
      provider: "claude",
      queue: {
        depth: 0,
        push: (message: UserMessage) => pushed.push(message),
        subscribeYielded(listener: typeof yielded) {
          yielded = listener;
          return () => {};
        },
        drain: () => [],
        removeByTempId: () => [],
      } as never,
      prepareInputFn: (_id, message) =>
        message.text === "refused"
          ? { ...message, heldNote: { id: "note", block: "" } }
          : message,
      noteSettledFn: (_id, note, read) =>
        settled.push(`${note} ${read ? "read" : "lost"}`),
    });
    try {
      for (const text of ["before", "refused", "after"])
        process.queueMessage({ text });
      yielded([pushed[0]!]);
      expect(settled).toEqual([]);
      yielded([pushed[2]!]);
      expect(settled).toEqual(["note lost"]);
    } finally {
      controlled.finish();
      await process.abort();
    }
  });

  it("settles a pending iterator return without another queued message", async () => {
    const queue = new MessageQueue();
    const iterator = queue.generator();
    const pendingNext = iterator.next();
    await waitFor(() => expect(queue.isWaiting).toBe(true));

    let timeout: ReturnType<typeof setTimeout> | null = null;
    const returnResult = await Promise.race([
      iterator
        .return()
        .then((result) => ({ type: "returned" as const, result })),
      new Promise<{ type: "timeout" }>((resolve) => {
        timeout = setTimeout(() => resolve({ type: "timeout" }), 100);
      }),
    ]);
    if (timeout) clearTimeout(timeout);

    expect(returnResult.type).toBe("returned");
    if (returnResult.type === "returned") {
      expect(returnResult.result).toEqual({ done: true, value: undefined });
    }
    await expect(pendingNext).resolves.toEqual({
      done: true,
      value: undefined,
    });
  });
});

describe("Process", () => {
  describe("message queue", () => {
    it("raises delivery attention only when external input reaches the provider", async () => {
      const controlled = createControllableIterator();
      const queue = new MessageQueue();
      const process = new Process(controlled.iterator, {
        projectPath: "/test",
        projectId: "proj-1" as UrlProjectId,
        sessionId: "receiver",
        provider: "claude",
        queue,
      });
      const deliveries = vi.fn();
      process.subscribe((event) => {
        if (event.type === "non-human-user-turn") deliveries(event.turn);
      });
      try {
        process.deferMessage({
          text: "cancel this",
          tempId: "cancelled",
          metadata: { sourceSessionId: "sender" },
        });
        expect(process.cancelDeferredMessage("cancelled")).toBe(true);
        expect(deliveries).not.toHaveBeenCalled();
        process.queueMessage({
          text: "cancel this direct input",
          tempId: "cancelled-direct",
          metadata: { sourceSessionId: "sender" },
        });
        expect(
          await process.cancelUnconfirmedSteerMessage("cancelled-direct"),
        ).toBe(true);
        process.queueMessage({ text: "human" });
        process.queueMessage({
          text: "external",
          metadata: { sourceSessionId: "sender" },
        });
        expect(deliveries).not.toHaveBeenCalled();
        const input = queue[Symbol.asyncIterator]();
        expect((await input.next()).value?.message.content).toBe("human");
        expect(deliveries).not.toHaveBeenCalled();
        const delivered = await input.next();
        expect(delivered.value?.message.content).toBe("external");
        expect(deliveries).toHaveBeenCalledTimes(1);
        expect(deliveries).toHaveBeenCalledWith(
          expect.objectContaining({
            messageId: delivered.value?.uuid,
            sourceSessionId: "sender",
          }),
        );
      } finally {
        controlled.finish();
        await process.abort();
      }
    });

    it("reports when a human turn is yielded to provider input", async () => {
      let resolveIterator!: (result: IteratorResult<SDKMessage>) => void;
      const iterator: AsyncIterator<SDKMessage> = {
        next: () =>
          new Promise((resolve) => {
            resolveIterator = resolve;
          }),
      };
      const queue = new MessageQueue();
      const process = new Process(iterator, {
        projectPath: "/test",
        projectId: "proj-1" as UrlProjectId,
        sessionId: "sess-1",
        provider: "claude",
        idleTimeoutMs: 100,
        queue,
      });
      const started = vi.fn();
      const accepted = vi.fn();
      process.subscribe((event) => {
        if (event.type === "provider-turn-started") {
          started(event.startedAtMs, event.turnKind);
        } else if (event.type === "user-turn-accepted") {
          accepted(event.startedAtMs);
        }
      });

      const serverReceivedAt = new Date().toISOString();
      process.queueMessage({
        text: "provider-bound",
        metadata: { serverReceivedAt },
      });
      await queue[Symbol.asyncIterator]().next();

      expect(accepted).toHaveBeenCalledWith(Date.parse(serverReceivedAt));
      expect(started).toHaveBeenCalledTimes(1);
      expect(started).toHaveBeenCalledWith(expect.any(Number), "human");
      resolveIterator({ done: true, value: undefined });
      await process.abort();
    });

    it("reports automatic provider-input turns separately", async () => {
      let resolveIterator!: (result: IteratorResult<SDKMessage>) => void;
      const iterator: AsyncIterator<SDKMessage> = {
        next: () =>
          new Promise((resolve) => {
            resolveIterator = resolve;
          }),
      };
      const queue = new MessageQueue();
      const process = new Process(iterator, {
        projectPath: "/test",
        projectId: "proj-1" as UrlProjectId,
        sessionId: "sess-1",
        provider: "claude",
        idleTimeoutMs: 100,
        queue,
      });
      const started = vi.fn();
      process.subscribe((event) => {
        if (event.type === "provider-turn-started") {
          started(event.startedAtMs, event.turnKind);
        }
      });

      process.queueMessage({
        text: "wake continuation",
        automaticSource: "wake",
      });
      await queue[Symbol.asyncIterator]().next();

      expect(started).toHaveBeenCalledWith(expect.any(Number), "automatic");
      resolveIterator({ done: true, value: undefined });
      await process.abort();
    });

    it("queues messages and returns position", async () => {
      const iterator = createMockIterator([
        { type: "system", session_id: "sess-1" },
      ]);

      const process = new Process(iterator, {
        queue: new MessageQueue(),
        projectPath: "/test",
        projectId: "proj-1" as UrlProjectId,
        sessionId: "sess-1",
        provider: "claude",
        idleTimeoutMs: 100,
      });

      const result1 = process.queueMessage({ text: "first" });
      const result2 = process.queueMessage({ text: "second" });

      expect(result1.success).toBe(true);
      expect(result1.position).toBe(1);
      expect(result2.success).toBe(true);
      expect(result2.position).toBe(2);
    });

    it("reports queue depth", async () => {
      const iterator = createMockIterator([
        { type: "system", session_id: "sess-1" },
      ]);

      const process = new Process(iterator, {
        queue: new MessageQueue(),
        projectPath: "/test",
        projectId: "proj-1" as UrlProjectId,
        sessionId: "sess-1",
        provider: "claude",
        idleTimeoutMs: 100,
      });

      process.queueMessage({ text: "first" });
      process.queueMessage({ text: "second" });

      expect(process.queueDepth).toBe(2);
    });

    it("prefers steerFn for in-turn messages when available", async () => {
      let resolveIterator!: () => void;
      const iterator: AsyncIterator<SDKMessage> = {
        next: () =>
          new Promise((resolve) => {
            resolveIterator = () => resolve({ done: true, value: undefined });
          }),
      };
      const queue = new MessageQueue();
      const steerFn = vi.fn(async () => true);

      const process = new Process(iterator, {
        projectPath: "/test",
        projectId: "proj-1" as UrlProjectId,
        sessionId: "sess-1",
        provider: "claude",
        idleTimeoutMs: 100,
        queue,
        steerFn,
      });

      const result = process.queueMessage({ text: "steer me" });

      expect(result.success).toBe(true);
      expect(result.position).toBe(0);
      expect(steerFn).toHaveBeenCalledTimes(1);
      expect(process.queueDepth).toBe(0);

      // Let the iterator complete so abort() doesn't hang
      resolveIterator?.();
      await process.abort();
    });

    it("replays steer echoes until the provider turn ends", async () => {
      vi.useFakeTimers();
      try {
        let resolveIterator!: (result: IteratorResult<SDKMessage>) => void;
        const iterator: AsyncIterator<SDKMessage> = {
          next: () =>
            new Promise((resolve) => {
              resolveIterator = resolve;
            }),
        };
        const process = new Process(iterator, {
          projectPath: "/test",
          projectId: "proj-1" as UrlProjectId,
          sessionId: "sess-1",
          provider: "codex",
          idleTimeoutMs: 1_000_000,
          queue: new MessageQueue(),
          steerFn: vi.fn(async () => true),
        });

        process.queueMessage({
          text: "survive a reload",
          tempId: "temp-steer",
          metadata: { deliveryIntent: "steer" },
        });

        // Roll both ordinary 15-second history buckets out. The steer has no
        // durable provider row yet, so reconnect replay must still include it.
        vi.advanceTimersByTime(31_000);
        expect(
          process.getMessageHistory().map((message) => message.tempId),
        ).toContain("temp-steer");

        resolveIterator({
          done: false,
          value: { type: "result" } as SDKMessage,
        });
        await Promise.resolve();
        await Promise.resolve();

        // The turn boundary moves the aged echo back into ordinary replay to
        // cover the short durable-write gap.
        expect(
          process.getMessageHistory().map((message) => message.tempId),
        ).toContain("temp-steer");

        // Retention is still bounded: ordinary buckets expire both messages.
        vi.advanceTimersByTime(31_000);
        expect(process.getMessageHistory()).toEqual([]);

        resolveIterator({ done: true, value: undefined });
        await Promise.resolve();
        await process.abort();
      } finally {
        vi.useRealTimers();
      }
    });

    it("retires steer echoes from extended replay once the provider emits that user turn", async () => {
      vi.useFakeTimers();
      try {
        let resolveIterator!: (result: IteratorResult<SDKMessage>) => void;
        const iterator: AsyncIterator<SDKMessage> = {
          next: () =>
            new Promise((resolve) => {
              resolveIterator = resolve;
            }),
        };
        const steeredUuids: string[] = [];
        const process = new Process(iterator, {
          projectPath: "/test",
          projectId: "proj-1" as UrlProjectId,
          sessionId: "sess-1",
          provider: "antigravity",
          idleTimeoutMs: 1_000_000,
          queue: new MessageQueue(),
          steerFn: vi.fn(async (msg) => {
            if (msg.uuid) steeredUuids.push(msg.uuid);
            return true;
          }),
        });

        process.queueMessage({
          text: "first steer",
          tempId: "temp-steer-1",
          metadata: { deliveryIntent: "steer" },
        });
        await Promise.resolve();
        expect(steeredUuids).toHaveLength(1);

        // Provider records and echoes the steered user turn while staying in-turn.
        resolveIterator({
          done: false,
          value: {
            type: "user",
            uuid: steeredUuids[0],
            message: { role: "user", content: "first steer" },
          } as SDKMessage,
        });
        await Promise.resolve();
        await Promise.resolve();

        // Still available in the ordinary replay window right after emission.
        expect(
          process.getMessageHistory().map((message) => message.uuid),
        ).toContain(steeredUuids[0]);

        // Once ordinary replay buckets expire while the turn stays open,
        // the already-emitted steer must not linger in extended replay.
        vi.advanceTimersByTime(31_000);
        expect(process.getMessageHistory()).toEqual([]);

        // A second steer that waits >30s before the provider emits it stays
        // replayable while pending, then moves to ordinary replay once emitted.
        process.queueMessage({
          text: "delayed steer",
          tempId: "temp-steer-2",
          metadata: { deliveryIntent: "steer" },
        });
        await Promise.resolve();
        expect(steeredUuids).toHaveLength(2);

        vi.advanceTimersByTime(31_000);
        expect(
          process.getMessageHistory().map((message) => message.uuid),
        ).toEqual([steeredUuids[1]]);

        resolveIterator({
          done: false,
          value: {
            type: "user",
            uuid: steeredUuids[1],
            message: { role: "user", content: "delayed steer" },
          } as SDKMessage,
        });
        await Promise.resolve();
        await Promise.resolve();

        // Still replayable for the ordinary flush-gap window.
        expect(
          process.getMessageHistory().map((message) => message.uuid),
        ).toEqual([steeredUuids[1]]);

        // Then expires cleanly even though the turn never ended.
        vi.advanceTimersByTime(31_000);
        expect(process.getMessageHistory()).toEqual([]);

        resolveIterator({ done: true, value: undefined });
        await Promise.resolve();
        await process.abort();
      } finally {
        vi.useRealTimers();
      }
    });

    it("cancels a steered message before the provider queue consumes it", async () => {
      let resolveIterator!: () => void;
      const iterator: AsyncIterator<SDKMessage> = {
        next: () =>
          new Promise((resolve) => {
            resolveIterator = () => resolve({ done: true, value: undefined });
          }),
      };
      const queue = new MessageQueue();
      const steerFn = vi.fn(async (message) => {
        queue.push(message);
        return true;
      });

      const process = new Process(iterator, {
        projectPath: "/test",
        projectId: "proj-1" as UrlProjectId,
        sessionId: "sess-1",
        provider: "claude",
        idleTimeoutMs: 100,
        queue,
        steerFn,
        steerUsesMessageQueue: true,
      });

      const deliveries = vi.fn();
      process.subscribe((event) => {
        if (event.type === "non-human-user-turn") deliveries(event.turn);
      });

      process.queueMessage({
        text: "cancel me",
        tempId: "temp-steer",
        metadata: { deliveryIntent: "steer", sourceSessionId: "sender" },
      });

      expect(process.queueDepth).toBe(1);
      expect(
        process.getMessageHistory().map((message) => message.tempId),
      ).toEqual(["temp-steer"]);
      expect(await process.cancelUnconfirmedSteerMessage("temp-steer")).toBe(
        true,
      );
      expect(process.queueDepth).toBe(0);
      expect(process.getMessageHistory()).toEqual([]);
      expect(await process.cancelUnconfirmedSteerMessage("temp-steer")).toBe(
        false,
      );
      await Promise.resolve();
      expect(deliveries).not.toHaveBeenCalled();

      resolveIterator?.();
      await process.abort();
    });

    it("does not cancel steering after the provider queue consumes it", async () => {
      let resolveIterator!: () => void;
      const iterator: AsyncIterator<SDKMessage> = {
        next: () =>
          new Promise((resolve) => {
            resolveIterator = () => resolve({ done: true, value: undefined });
          }),
      };
      const queue = new MessageQueue();
      const steerFn = vi.fn(async (message) => {
        queue.push(message);
        return true;
      });

      const process = new Process(iterator, {
        projectPath: "/test",
        projectId: "proj-1" as UrlProjectId,
        sessionId: "sess-1",
        provider: "claude",
        idleTimeoutMs: 100,
        queue,
        steerFn,
      });

      process.queueMessage({
        text: "already consumed",
        tempId: "temp-steer",
        metadata: { deliveryIntent: "steer" },
      });
      await queue[Symbol.asyncIterator]().next();

      expect(await process.cancelUnconfirmedSteerMessage("temp-steer")).toBe(
        false,
      );
      expect(process.getMessageHistory()).toHaveLength(1);

      resolveIterator?.();
      await process.abort();
    });

    it("passes immediate-steering intent to the provider adapter", async () => {
      let resolveIterator!: () => void;
      const iterator: AsyncIterator<SDKMessage> = {
        next: () =>
          new Promise((resolve) => {
            resolveIterator = () => resolve({ done: true, value: undefined });
          }),
      };
      const queue = new MessageQueue();
      const steerFn = vi.fn(async () => true);

      const process = new Process(iterator, {
        projectPath: "/test",
        projectId: "proj-1" as UrlProjectId,
        sessionId: "sess-1",
        provider: "claude",
        idleTimeoutMs: 100,
        queue,
        steerFn,
      });

      process.queueMessage({
        text: "steer immediately",
        metadata: { deliveryIntent: "steer", steerNow: true },
      });

      expect(steerFn).toHaveBeenCalledWith(
        expect.objectContaining({
          text: "steer immediately",
          metadata: { deliveryIntent: "steer", steerNow: true },
        }),
      );

      resolveIterator?.();
      await process.abort();
    });

    it("falls back to queue when steerFn returns false", async () => {
      let resolveIterator!: () => void;
      const iterator: AsyncIterator<SDKMessage> = {
        next: () =>
          new Promise((resolve) => {
            resolveIterator = () => resolve({ done: true, value: undefined });
          }),
      };
      const queue = new MessageQueue();
      const steerFn = vi.fn(async () => false);

      const process = new Process(iterator, {
        projectPath: "/test",
        projectId: "proj-1" as UrlProjectId,
        sessionId: "sess-1",
        provider: "claude",
        idleTimeoutMs: 100,
        queue,
        steerFn,
      });

      const result = process.queueMessage({ text: "fallback me" });
      expect(result.success).toBe(true);
      expect(result.position).toBe(0);

      // steerFn returns a resolved promise, then .then() pushes to queue —
      // need 2 microtask ticks for both to settle
      await Promise.resolve();
      await Promise.resolve();
      expect(process.queueDepth).toBe(1);

      // Let the iterator complete so abort() doesn't hang
      resolveIterator?.();
      await process.abort();
    });

    it("reports handled:false for providers without native command dispatch", async () => {
      let resolveIterator!: () => void;
      const iterator: AsyncIterator<SDKMessage> = {
        next: () =>
          new Promise((resolve) => {
            resolveIterator = () => resolve({ done: true, value: undefined });
          }),
      };
      const process = new Process(iterator, {
        projectPath: "/test",
        projectId: "proj-1" as UrlProjectId,
        sessionId: "sess-1",
        provider: "claude",
        idleTimeoutMs: 100,
        queue: new MessageQueue(),
      });

      const result = await process.runProviderCommand("compact", "preserve X");
      expect(result).toEqual({ handled: false });

      resolveIterator?.();
      await process.abort();
    });

    it("delegates native commands to runProviderCommandFn", async () => {
      let resolveIterator!: () => void;
      const iterator: AsyncIterator<SDKMessage> = {
        next: () =>
          new Promise((resolve) => {
            resolveIterator = () => resolve({ done: true, value: undefined });
          }),
      };
      const runProviderCommandFn = vi.fn(async () => ({ handled: true }));
      const process = new Process(iterator, {
        projectPath: "/test",
        projectId: "proj-1" as UrlProjectId,
        sessionId: "sess-1",
        provider: "codex",
        idleTimeoutMs: 100,
        queue: new MessageQueue(),
        runProviderCommandFn,
      });

      const result = await process.runProviderCommand("compact", "preserve X");
      expect(result).toEqual({ handled: true });
      expect(runProviderCommandFn).toHaveBeenCalledWith(
        "compact",
        "preserve X",
      );

      resolveIterator?.();
      await process.abort();
    });

    it("publishes provider command output for live delivery and replay", async () => {
      let resolveIterator!: () => void;
      const iterator: AsyncIterator<SDKMessage> = {
        next: () =>
          new Promise((resolve) => {
            resolveIterator = () => resolve({ done: true, value: undefined });
          }),
      };
      const process = new Process(iterator, {
        projectPath: "/test",
        projectId: "proj-1" as UrlProjectId,
        sessionId: "sess-1",
        provider: "codex",
        idleTimeoutMs: 100,
        queue: new MessageQueue(),
        runProviderCommandFn: vi.fn(async () => ({
          handled: true,
          output: {
            summary: "/status",
            details: ["Model: gpt-5.6"],
          },
        })),
      });
      const liveMessages: SDKMessage[] = [];
      const unsubscribe = process.subscribe((event) => {
        if (event.type === "message") liveMessages.push(event.message);
      });

      const persistOutput = vi.fn(async () => {
        expect(liveMessages).toEqual([]);
      });
      await process.runProviderCommand("status", undefined, {
        tempId: "pending-command",
        persistOutput,
      });

      const expected = expect.objectContaining({
        type: "system",
        subtype: "local_command",
        content: "/status",
        details: ["Model: gpt-5.6"],
        tempId: "pending-command",
        session_id: "sess-1",
        isSynthetic: true,
      });
      expect(liveMessages).toEqual([expected]);
      expect(process.getMessageHistory()).toEqual([expected]);
      expect(persistOutput).toHaveBeenCalledWith(liveMessages[0]);

      unsubscribe();
      resolveIterator?.();
      await process.abort();
    });

    it.each([false, true])(
      "orders goal receipts against streaming output while saving (save fails: %s)",
      async (saveFails) => {
        const controlled = createControllableIterator();
        const process = new Process(controlled.iterator, {
          projectPath: "/test",
          projectId: "proj-1" as UrlProjectId,
          sessionId: "sess-1",
          provider: "codex",
          idleTimeoutMs: 100,
          queue: new MessageQueue(),
          runProviderCommandFn: async () => ({
            handled: true,
            output: { summary: "/goal", details: ["Keep working", "Goal set"] },
          }),
        });
        process.accumulateStreamingText("draft", "Visible assistant draft");
        const live: SDKMessage[] = [];
        process.subscribe((event) => {
          if (event.type === "message") live.push(event.message);
        });
        let finishSave!: () => void;
        const saving = new Promise<void>((resolve, reject) => {
          finishSave = () =>
            saveFails ? reject(new Error("disk failure")) : resolve();
        });
        const persistOutput = vi.fn(() => saving);
        const command = process
          .runProviderCommand("goal", "Keep working", { persistOutput })
          .then(
            () => "saved",
            (error: Error) => error.message,
          );
        try {
          await vi.waitFor(() => expect(persistOutput).toHaveBeenCalledOnce());
          controlled.push({
            type: "assistant",
            uuid: "next",
            message: { content: "Later assistant output" },
          });
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(live).toEqual([]);
          expect(persistOutput).toHaveBeenCalledWith(
            expect.objectContaining({ placementAfterMessageId: "draft" }),
          );
          finishSave();
          expect(await command).toBe(saveFails ? "disk failure" : "saved");
          await vi.waitFor(() =>
            expect(live.some((message) => message.uuid === "next")).toBe(true),
          );
          expect(
            live.map((message) => message.subtype ?? message.type),
          ).toEqual(saveFails ? ["assistant"] : ["local_command", "assistant"]);
        } finally {
          finishSave();
          await command;
          controlled.finish();
          await process.abort();
        }
      },
    );

    it("saves queried and streamed command state before exposing it", async () => {
      const controlled = createControllableIterator();
      const commands = [{ name: "goal", description: "Keep working" }];
      let finishSave!: () => void;
      const saving = new Promise<void>((resolve) => {
        finishSave = resolve;
      });
      const onCommandsObserved = vi.fn(async () => saving);
      const process = new Process(controlled.iterator, {
        queue: new MessageQueue(),
        projectPath: "/test",
        projectId: "proj-1" as UrlProjectId,
        sessionId: "sess-1",
        provider: "claude",
        supportedCommandsFn: async () => commands,
        onCommandsObserved,
      });
      const live: SDKMessage[] = [];
      process.subscribe((event) => {
        if (event.type === "message") live.push(event.message);
      });
      let queryFinished = false;
      const query = process.supportedCommands().then(() => {
        queryFinished = true;
      });
      try {
        await vi.waitFor(() =>
          expect(onCommandsObserved).toHaveBeenCalledOnce(),
        );
        expect(queryFinished).toBe(false);
        controlled.push({
          type: "system",
          subtype: "commands_changed",
          slash_command_inventory: commands,
        });
        await vi.waitFor(() =>
          expect(onCommandsObserved).toHaveBeenCalledTimes(2),
        );
        expect(live).toEqual([]);
        expect(onCommandsObserved).toHaveBeenCalledWith("sess-1", commands);
        finishSave();
        await query;
        await vi.waitFor(() => expect(live).toHaveLength(1));
      } finally {
        finishSave();
        controlled.finish();
        await process.abort();
      }
    });

    it("expands cached slash-command emulation before queueing", async () => {
      let resolveIterator!: () => void;
      const iterator: AsyncIterator<SDKMessage> = {
        next: () =>
          new Promise((resolve) => {
            resolveIterator = () => resolve({ done: true, value: undefined });
          }),
      };
      const queue = new MessageQueue();
      const process = new Process(iterator, {
        projectPath: "/test",
        projectId: "proj-1" as UrlProjectId,
        sessionId: "sess-1",
        provider: "claude",
        idleTimeoutMs: 100,
        queue,
        supportedCommandsFn: async () => [
          {
            name: "goal",
            description: "Keep working until done",
            emulation: { providerText: "/loop wish {{argument}}" },
          },
        ],
      });

      await process.supportedCommands();
      const result = process.queueMessage({
        text: "/goal Make tests pass",
      });

      expect(result.success).toBe(true);
      expect(process.getMessageHistory()[0]?.message?.content).toBe(
        "/loop wish Make tests pass",
      );
      const queuedProviderTurn = await queue[Symbol.asyncIterator]().next();
      expect(queuedProviderTurn.value?.message.content).toBe(
        "/loop wish Make tests pass",
      );

      resolveIterator?.();
      await process.abort();
    });

    it("expands hyphenated slash-command emulation before queueing", async () => {
      let resolveIterator!: () => void;
      const iterator: AsyncIterator<SDKMessage> = {
        next: () =>
          new Promise((resolve) => {
            resolveIterator = () => resolve({ done: true, value: undefined });
          }),
      };
      const queue = new MessageQueue();
      const process = new Process(iterator, {
        projectPath: "/test",
        projectId: "proj-1" as UrlProjectId,
        sessionId: "sess-1",
        provider: "claude",
        idleTimeoutMs: 100,
        queue,
        supportedCommandsFn: async () => [
          {
            name: "harsh-review",
            description: "Strict review",
            emulation: { providerText: "@harsh-review {{argument}}" },
          },
        ],
      });

      await process.supportedCommands();
      const result = process.queueMessage({
        text: "/harsh-review on last 3 commits",
      });

      expect(result.success).toBe(true);
      expect(process.getMessageHistory()[0]?.message?.content).toBe(
        "@harsh-review on last 3 commits",
      );
      const queuedProviderTurn = await queue[Symbol.asyncIterator]().next();
      expect(queuedProviderTurn.value?.message.content).toBe(
        "@harsh-review on last 3 commits",
      );

      resolveIterator?.();
      await process.abort();
    });

    it("keeps unknown Codex slash-shaped text literal", async () => {
      let resolveIterator!: () => void;
      const iterator: AsyncIterator<SDKMessage> = {
        next: () =>
          new Promise((resolve) => {
            resolveIterator = () => resolve({ done: true, value: undefined });
          }),
      };
      const queue = new MessageQueue();
      const process = new Process(iterator, {
        projectPath: "/test",
        projectId: "proj-1" as UrlProjectId,
        sessionId: "sess-1",
        idleTimeoutMs: 100,
        queue,
        provider: "codex",
        supportedCommandsFn: async () => [
          {
            name: "goal",
            description: "Keep working until done",
          },
        ],
      });

      await process.supportedCommands();
      const result = process.queueMessage({
        text: "/harsh-review on last 3 commits",
      });

      expect(result.success).toBe(true);
      expect(process.getMessageHistory()[0]?.message?.content).toBe(
        "/harsh-review on last 3 commits",
      );
      const queuedProviderTurn = await queue[Symbol.asyncIterator]().next();
      expect(queuedProviderTurn.value?.message.content).toBe(
        "/harsh-review on last 3 commits",
      );

      resolveIterator?.();
      await process.abort();
    });

    it("canonicalizes recognized Codex skills anywhere in the message", async () => {
      let resolveIterator!: () => void;
      const iterator: AsyncIterator<SDKMessage> = {
        next: () =>
          new Promise((resolve) => {
            resolveIterator = () => resolve({ done: true, value: undefined });
          }),
      };
      const queue = new MessageQueue();
      const process = new Process(iterator, {
        projectPath: "/test",
        projectId: "proj-1" as UrlProjectId,
        sessionId: "sess-1",
        idleTimeoutMs: 100,
        queue,
        provider: "codex",
        supportedCommandsFn: async () => [
          {
            name: "doubt",
            description: "Verify independently",
            invocation: { kind: "skill", prefix: "$" },
          },
        ],
      });

      await process.supportedCommands();
      const result = process.queueMessage({
        text: "Check this with /doubt and leave /unknown literal",
      });

      expect(result.success).toBe(true);
      expect(process.getMessageHistory()[0]?.message?.content).toBe(
        "Check this with $doubt and leave /unknown literal",
      );
      const queuedProviderTurn = await queue[Symbol.asyncIterator]().next();
      expect(queuedProviderTurn.value?.message.content).toBe(
        "Check this with $doubt and leave /unknown literal",
      );

      resolveIterator?.();
      await process.abort();
    });

    it("keeps native Codex slash commands as slash commands", async () => {
      let resolveIterator!: () => void;
      const iterator: AsyncIterator<SDKMessage> = {
        next: () =>
          new Promise((resolve) => {
            resolveIterator = () => resolve({ done: true, value: undefined });
          }),
      };
      const queue = new MessageQueue();
      const process = new Process(iterator, {
        projectPath: "/test",
        projectId: "proj-1" as UrlProjectId,
        sessionId: "sess-1",
        idleTimeoutMs: 100,
        queue,
        provider: "codex",
        supportedCommandsFn: async () => [
          {
            name: "goal",
            description: "Keep working until done",
          },
        ],
      });

      await process.supportedCommands();
      const result = process.queueMessage({
        text: "/goal Make tests pass",
      });

      expect(result.success).toBe(true);
      expect(process.getMessageHistory()[0]?.message?.content).toBe(
        "/goal Make tests pass",
      );
      const queuedProviderTurn = await queue[Symbol.asyncIterator]().next();
      expect(queuedProviderTurn.value?.message.content).toBe(
        "/goal Make tests pass",
      );

      resolveIterator?.();
      await process.abort();
    });

    it("keeps native Codex compact as a slash command before commands are cached", async () => {
      let resolveIterator!: () => void;
      const iterator: AsyncIterator<SDKMessage> = {
        next: () =>
          new Promise((resolve) => {
            resolveIterator = () => resolve({ done: true, value: undefined });
          }),
      };
      const queue = new MessageQueue();
      const process = new Process(iterator, {
        projectPath: "/test",
        projectId: "proj-1" as UrlProjectId,
        sessionId: "sess-1",
        idleTimeoutMs: 100,
        queue,
        provider: "codex",
        supportedCommandsFn: async () => [],
      });

      const result = process.queueMessage({
        text: "/compact",
      });

      expect(result.success).toBe(true);
      expect(process.getMessageHistory()[0]?.message?.content).toBe("/compact");
      const queuedProviderTurn = await queue[Symbol.asyncIterator]().next();
      expect(queuedProviderTurn.value?.message.content).toBe("/compact");

      resolveIterator?.();
      await process.abort();
    });
  });
});
