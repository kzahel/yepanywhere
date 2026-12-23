import { afterEach, describe, expect, it, vi } from "vitest";
import { nativeFixture } from "./fixture.js";
import type { Exchange } from "./model-server.js";
import { isCodex } from "./runtimes.js";
import { providers } from "./selection.js";

let fixture: Awaited<ReturnType<typeof nativeFixture>> | undefined;
afterEach(async () => {
  await fixture?.close();
  fixture = undefined;
});

describe.each(providers.filter(isCodex))(
  "native child retention: %s",
  (provider) => {
    it("retains an idle session while a child runs, and releases one that fails", async () => {
      const f = await nativeFixture(provider);
      fixture = f;
      const thread = (exchange: Exchange) =>
        (exchange.body.client_metadata as { thread_id: string }).thread_id;
      const first = await f.model.next();
      const root = thread(first);
      const retention = () => f.proc.getProviderRetentionSnapshot();
      /** Start a child; the parent's and child's requests race. */
      const spawn = async (parent: Exchange, name: string) => {
        parent.tool(
          "spawn_agent",
          { task_name: name, message: "CHILD_INPUT", fork_turns: "none" },
          "collaboration",
        );
        const a = await f.model.next(),
          b = await f.model.next();
        return thread(a) === root
          ? { parent: a, child: b }
          : { parent: b, child: a };
      };

      const outliving = await spawn(first, "outliving");
      outliving.parent.finish("PARENT_DONE");
      await f.idle();
      expect(f.proc.isRetainingProviderWork()).toBe(true);
      expect(retention().backgroundWork).toMatchObject([
        { kind: "subagent", label: "outliving" },
      ]);

      // A new turn runs beside the child, and interrupting it spares both.
      expect(f.proc.queueMessage({ text: "SECOND_INPUT" }).success).toBe(true);
      const second = await spawn(await f.model.next(), "failing");
      await f.proc.interrupt();
      await f.idle();
      expect(retention().backgroundWork?.map((work) => work.label)).toEqual([
        "outliving",
        "failing",
      ]);

      // Codex tells the parent about the success, but not about the failure.
      outliving.child.finish("CHILD_DONE");
      await vi.waitFor(
        () =>
          expect(retention().reasons).toEqual(["codex-running-subagents:1"]),
        { timeout: 5_000 },
      );
      second.child.fail(400, "owned child failure");
      await vi.waitFor(() => expect(retention().retained).toBe(false), {
        timeout: 5_000,
      });
      // Codex names children by thread, so match the outcomes alone.
      expect(
        retention()
          .subagents?.map((child) => child.status)
          .sort(),
      ).toEqual(["completed", "failed"]);
      expect(f.proc.state.type).toBe("idle");
      expect(f.proc.isProcessAlive).toBe(true);
    }, 60_000);
  },
);
