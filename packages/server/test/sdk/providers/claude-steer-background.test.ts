import { describe, expect, it, vi } from "vitest";
import { MessageQueue } from "../../../src/sdk/messageQueue.js";
import { prepareClaudeInput } from "../../../src/sdk/providers/claude-delivery.js";
import {
  ClaudeSteerBackgroundController,
  waitForMessageYield,
} from "../../../src/sdk/providers/claude-steer-background.js";
import type { SDKMessage } from "../../../src/sdk/types.js";

function assistantTools(
  tools: Array<{
    id: string;
    name: string;
    input: Record<string, unknown>;
  }>,
  parentToolUseId?: string,
): SDKMessage {
  return {
    type: "assistant",
    ...(parentToolUseId ? { parent_tool_use_id: parentToolUseId } : {}),
    message: {
      content: tools.map((tool) => ({ type: "tool_use" as const, ...tool })),
    },
  };
}

function toolResult(toolUseId: string): SDKMessage {
  return {
    type: "user",
    message: {
      content: [{ type: "tool_result", tool_use_id: toolUseId }],
    },
  };
}

describe("ClaudeSteerBackgroundController", () => {
  it("uses the now lane only while no tool call could be cancelled", () => {
    const controller = new ClaudeSteerBackgroundController({
      settings: { allowRegex: ".*", denyRegex: "" },
      backgroundTask: async () => true,
    });
    const priority = () =>
      prepareClaudeInput(
        controller.withoutToolCancellation({
          text: "also consider this",
          uuid: "steer-1",
          metadata: { deliveryIntent: "steer", steerNow: true },
        }),
      ).priority;
    expect(priority()).toBe("now");
    const compacting = (status: string | null) =>
      controller.observe({ type: "system", subtype: "status", status });
    compacting("compacting");
    expect(priority()).toBe("next");
    compacting(null);
    expect(priority()).toBe("now");
    controller.observe({
      type: "stream_event",
      event: {
        type: "content_block_start",
        content_block: { type: "tool_use", id: "running", name: "Bash" },
      },
    } as SDKMessage);
    expect(priority()).toBe("next");
    controller.observe(
      assistantTools([
        { id: "running", name: "Bash", input: { command: "sleep 30" } },
        { id: "waiting", name: "Edit", input: {} },
      ]),
    );
    expect(priority()).toBe("next");
    controller.observe(toolResult("running"));
    expect(priority()).toBe("next");
    controller.observe(toolResult("waiting"));
    expect(priority()).toBe("now");
    controller.observe(
      assistantTools([{ id: "lost", name: "Bash", input: { command: "x" } }]),
    );
    controller.observe({ type: "result" } as SDKMessage);
    expect(priority()).toBe("now");
  });

  it.each([true, false])(
    "backgrounds the running Bash once Claude's queue sends a steer (now: %s)",
    async (steerNow) => {
      const backgroundTask = vi.fn(async () => true);
      const controller = new ClaudeSteerBackgroundController({
        settings: { allowRegex: ".*", denyRegex: "" },
        backgroundTask,
      });
      controller.observe(
        assistantTools([
          { id: "long", name: "Bash", input: { command: "sleep 30" } },
        ]),
      );
      // The real preparation copies a steer to set its priority.
      const queue = new MessageQueue(prepareClaudeInput);
      const input = queue.generator();
      const steer = {
        text: "status?",
        uuid: "steer-1",
        metadata: { deliveryIntent: "steer" as const, steerNow },
      };
      const yielded = waitForMessageYield(
        queue,
        steer,
        new AbortController().signal,
      );
      queue.push(steer);
      const backgrounded = controller.backgroundAfter(yielded);
      expect(backgroundTask).not.toHaveBeenCalled();
      await input.next();
      await backgrounded;
      expect(backgroundTask).toHaveBeenCalledExactlyOnceWith("long");
    },
  );

  it("waits for what replaces a message that lost a joined part", async () => {
    const queue = new MessageQueue();
    const wait = (uuid: string) =>
      waitForMessageYield(
        queue,
        { uuid, text: uuid },
        new AbortController().signal,
      );
    const kept = wait("joined");
    const dropped = wait("dropped");
    queue.push({ uuid: "joined", text: "one two" });
    queue.push({ uuid: "dropped", text: "dropped" });
    queue.replaceUnread(
      { uuid: "joined", text: "" },
      { uuid: "rest", text: "one" },
    );
    queue.replaceUnread({ uuid: "dropped", text: "" });
    await queue[Symbol.asyncIterator]().next();
    await expect(kept).resolves.toBe(true);
    await expect(dropped).resolves.toBe(false);
  });

  it("targets only allowed foreground Bash calls", async () => {
    const backgroundTask = vi.fn(async () => true);
    const controller = new ClaudeSteerBackgroundController({
      settings: { allowRegex: "sleep .*", denyRegex: "sleep 5" },
      backgroundTask,
    });
    controller.observe(
      assistantTools([
        { id: "allowed", name: "Bash", input: { command: "sleep 30" } },
        { id: "denied", name: "Bash", input: { command: "sleep 5" } },
        {
          id: "already-backgrounded",
          name: "Bash",
          input: { command: "sleep 30", run_in_background: true },
        },
        { id: "edit", name: "Edit", input: { command: "sleep 30" } },
      ]),
    );
    controller.observe(
      assistantTools(
        [
          {
            id: "subagent-bash",
            name: "Bash",
            input: { command: "sleep 30" },
          },
        ],
        "task-tool-use",
      ),
    );

    await controller.backgroundEligible();

    expect(backgroundTask).toHaveBeenCalledTimes(1);
    expect(backgroundTask).toHaveBeenCalledWith("allowed");
  });

  it("retries an early registration miss for the exact tool id", async () => {
    const backgroundTask = vi
      .fn<(toolUseId: string) => Promise<boolean>>()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    const retryDelay = vi.fn(async () => {});
    const controller = new ClaudeSteerBackgroundController({
      settings: { allowRegex: ".*", denyRegex: "" },
      backgroundTask,
      retryDelay,
      maxAttempts: 4,
    });
    controller.observe(
      assistantTools([
        { id: "bash-1", name: "Bash", input: { command: "sleep 30" } },
      ]),
    );

    await controller.backgroundEligible();

    expect(backgroundTask).toHaveBeenCalledTimes(3);
    expect(backgroundTask).toHaveBeenNthCalledWith(1, "bash-1");
    expect(backgroundTask).toHaveBeenNthCalledWith(3, "bash-1");
    expect(retryDelay).toHaveBeenCalledTimes(2);
  });

  it("stops retrying when the foreground tool returns", async () => {
    const backgroundTask = vi.fn(async () => false);
    let controller: ClaudeSteerBackgroundController;
    const retryDelay = vi.fn(async () => {
      controller.observe(toolResult("bash-1"));
    });
    controller = new ClaudeSteerBackgroundController({
      settings: { allowRegex: ".*", denyRegex: "" },
      backgroundTask,
      retryDelay,
      maxAttempts: 4,
    });
    controller.observe(
      assistantTools([
        { id: "bash-1", name: "Bash", input: { command: "sleep 1" } },
      ]),
    );

    await controller.backgroundEligible();

    expect(backgroundTask).toHaveBeenCalledTimes(1);
    expect(retryDelay).toHaveBeenCalledTimes(1);
  });

  it("coalesces concurrent retry loops for the same Bash call", async () => {
    let release!: () => void;
    const firstAttempt = new Promise<void>((resolve) => {
      release = resolve;
    });
    const backgroundTask = vi.fn(async () => {
      await firstAttempt;
      return true;
    });
    const controller = new ClaudeSteerBackgroundController({
      settings: { allowRegex: ".*", denyRegex: "" },
      backgroundTask,
    });
    controller.observe(
      assistantTools([
        { id: "bash-1", name: "Bash", input: { command: "sleep 30" } },
      ]),
    );

    const first = controller.backgroundEligible();
    const second = controller.backgroundEligible();
    release();
    await Promise.all([first, second]);

    expect(backgroundTask).toHaveBeenCalledTimes(1);
  });
});
