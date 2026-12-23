import { describe, expect, it, vi } from "vitest";
import { CodexProviderWorkTracker } from "../../../src/sdk/providers/codex-provider-work.js";
import {
  activity,
  failed,
  item,
  ROOT,
  spawned,
  status,
  succeeded,
  turnCompleted,
  turnStarted,
} from "../../support/codex-subagent-frames.js";

type Frame = { method: string; params: Record<string, unknown> };

function fixture() {
  let now = Date.parse("2026-12-23T10:00:00.000Z");
  const onChange = vi.fn();
  /** What `thread/read` answers per thread; a function decides when. */
  const threads = new Map<string, () => Promise<unknown>>();
  const request = vi.fn(
    async (method: string, params: { threadId?: string }) =>
      method === "thread/read" ? await threads.get(params.threadId!)?.() : null,
  );
  const tracker = new CodexProviderWorkTracker(
    onChange,
    request,
    () => new Date(now),
  );
  return {
    tracker,
    onChange,
    threads,
    advance: (ms: number) => (now += ms),
    reads: () =>
      request.mock.calls.filter(([method]) => method === "thread/read").length,
    observe: (...frames: Frame[]) => {
      for (const frame of frames) tracker.observe(frame, ROOT);
    },
    running: () =>
      tracker.getSnapshot().backgroundWork?.map((work) => work.label),
    retained: () => tracker.getSnapshot().retained,
  };
}
const reads = (type: string) => async () => ({ thread: { status: { type } } });

describe("Codex subagent retention", () => {
  it("retains from launch, across the parent's turn end, until the child finishes", () => {
    const f = fixture();
    // The idle a new thread reports before its first turn is not an ending.
    for (const frame of spawned("probe_silent")) {
      f.observe(frame);
      expect(f.retained()).toBe(true);
    }
    expect(f.onChange).toHaveBeenCalledOnce();
    f.threads.set("probe_silent", reads("active"));
    f.observe(turnCompleted(ROOT, "root-turn"));
    expect(f.tracker.getSnapshot()).toMatchObject({
      retained: true,
      reasons: ["codex-running-subagents:1"],
      liveTaskCount: 1,
      backgroundWork: [
        {
          id: "probe_silent",
          kind: "subagent",
          label: "probe_silent",
          startedAt: "2026-12-23T10:00:00.000Z",
          source: "codex:subAgentActivity",
        },
      ],
    });

    f.onChange.mockClear();
    f.observe(...succeeded("probe_silent"));
    expect(f.tracker.getSnapshot()).toMatchObject({
      retained: false,
      reasons: [],
      backgroundWork: [],
    });
    // Its thread and the parent both report the end; it is one change.
    expect(f.onChange).toHaveBeenCalledOnce();
  });

  it.each([
    ["a failure the parent never hears about", failed("child")],
    ["an interrupt_agent call", activity("interrupted", "child")],
    [
      "an abort on the child's own thread",
      [turnCompleted("child", "child-turn-1", "interrupted")],
    ],
    ["its thread unloading", [status("child", "notLoaded")]],
    [
      "its thread closing",
      [{ method: "thread/closed", params: { threadId: "child" } }],
    ],
    [
      "a completed item alone",
      activity("completed", "child", { turn: "child-turn-1" }),
    ],
    [
      "the session's thread closing",
      [{ method: "thread/closed", params: { threadId: ROOT } }],
    ],
  ])("releases on %s", (_name, frames) => {
    const f = fixture();
    f.observe(...spawned("child"));
    f.observe(...frames);
    expect(f.retained()).toBe(false);
  });

  it("keeps retaining when only the parent's turn is interrupted", () => {
    const f = fixture();
    f.observe(...spawned("child"));
    f.observe(turnCompleted(ROOT, "root-turn", "interrupted"));
    expect(f.retained()).toBe(true);
  });

  it("does not list a child that failed before the parent named it", () => {
    const f = fixture();
    const [started, startedDone, ...own] = spawned("child");
    f.observe(...own, ...failed("child"), started!, startedDone!);
    expect(f.running()).toEqual([]);
  });

  it("retains a finished child again when a follow-up task restarts it", () => {
    const f = fixture();
    f.observe(...spawned("child"), ...succeeded("child"));
    // The child's turn starts before the parent reports the interaction, and
    // Codex sends no new `started`.
    f.observe(status("child", "active"), turnStarted("child", "child-turn-2"));
    f.observe(...activity("interacted", "child"));
    expect(f.running()).toEqual(["child"]);

    // The first turn's completion, delivered late, is not about this turn.
    f.observe(...activity("completed", "child", { turn: "child-turn-1" }));
    expect(f.retained()).toBe(true);
    f.observe(...succeeded("child", "child-turn-2"));
    expect(f.retained()).toBe(false);

    // A message that starts no turn leaves it finished.
    f.observe(...activity("interacted", "child"));
    expect(f.retained()).toBe(false);
  });

  it("names a child that a resumed session restarts", () => {
    const f = fixture();
    f.observe(status("earlier", "idle"), status("earlier", "active"));
    expect(f.retained()).toBe(false);
    f.observe(...activity("interacted", "earlier"));
    expect(f.running()).toEqual(["earlier"]);
  });

  it("retains for a subagent's own subagent, and for no other thread", () => {
    const f = fixture();
    f.observe(...spawned("child"));
    f.observe(
      ...activity("started", "nested", {
        reporter: "child",
        path: "/root/child/nested",
      }),
      // A child messaging its parent names the session's own thread.
      ...activity("interacted", ROOT, { reporter: "child", path: "/root" }),
      status("unrelated", "active"),
      turnStarted("unrelated", "unrelated-turn"),
    );
    f.observe(...succeeded("child"));
    expect(f.tracker.getSnapshot().backgroundWork).toMatchObject([
      { id: "nested", label: "nested", parentId: "child" },
    ]);
  });

  it("follows v1 agents, which only tool calls name", () => {
    const f = fixture();
    const call = (tool: string) =>
      item("completed", ROOT, {
        type: "collabAgentToolCall",
        id: `call-${tool}`,
        tool,
        status: "completed",
        receiverThreadIds: ["v1-agent"],
      });
    f.observe(call("spawnAgent"));
    expect(f.running()).toEqual(["v1-agent"]);
    f.observe(status("v1-agent", "active"), ...failed("v1-agent"));
    expect(f.retained()).toBe(false);
    f.observe(status("v1-agent", "active"), call("sendInput"));
    expect(f.retained()).toBe(true);
    f.observe(call("closeAgent"));
    expect(f.retained()).toBe(false);
  });

  it("drops the children of a replaced app-server, even mid-read", async () => {
    const f = fixture();
    f.observe(...spawned("child"));
    let answer!: (value: unknown) => void;
    f.threads.set("child", () => new Promise((resolve) => (answer = resolve)));
    f.observe(turnCompleted(ROOT, "root-turn"));
    f.tracker.reset();
    expect(f.retained()).toBe(false);
    f.observe(...spawned("child"));
    answer({ thread: { status: { type: "idle" } } });
    await Promise.resolve();
    expect(f.retained()).toBe(true);
  });

  describe("when the child's end was lost", () => {
    it("releases at the parent's next turn boundary", async () => {
      const f = fixture();
      f.observe(...spawned("ended"), ...spawned("gone"), ...spawned("busy"));
      f.threads.set("ended", reads("idle"));
      // Codex refuses a thread it no longer has.
      f.threads.set("gone", async () => {
        throw Object.assign(new Error("thread not loaded"), {
          jsonRpcCode: -32600,
        });
      });
      // A timeout says nothing about the child.
      f.threads.set("busy", async () => {
        throw new Error("timed out");
      });
      f.observe(turnCompleted(ROOT, "root-turn"));
      await vi.waitFor(() => expect(f.running()).toEqual(["busy"]));
    });

    it("releases on a later retention read, checking at most once a minute", async () => {
      const f = fixture();
      f.observe(...spawned("child"));
      f.threads.set("child", reads("active"));
      f.observe(turnCompleted(ROOT, "root-turn"));
      expect(f.reads()).toBe(1);
      for (let i = 0; i < 5; i++) f.tracker.readSnapshot();
      expect(f.reads()).toBe(1);

      f.threads.set("child", reads("idle"));
      f.advance(60_000);
      expect(f.tracker.readSnapshot().retained).toBe(true);
      await vi.waitFor(() => expect(f.retained()).toBe(false));
      expect(f.reads()).toBe(2);

      f.advance(600_000);
      f.tracker.readSnapshot();
      expect(f.reads()).toBe(2);
    });

    it("ignores an answer older than a turn that started meanwhile", async () => {
      const f = fixture();
      f.observe(...spawned("child"));
      let answer!: (value: unknown) => void;
      f.threads.set(
        "child",
        () => new Promise((resolve) => (answer = resolve)),
      );
      f.observe(turnCompleted(ROOT, "root-turn"));
      f.observe(turnStarted("child", "child-turn-2"));
      answer({ thread: { status: { type: "idle" } } });
      await new Promise((resolve) => setImmediate(resolve));
      expect(f.retained()).toBe(true);
    });
  });

  it("names what wait_agent waits for", () => {
    const f = fixture();
    const wait = (id: string, receiverThreadIds: string[]) => ({
      type: "collabAgentToolCall",
      id,
      tool: "wait",
      status: "inProgress",
      receiverThreadIds,
    });
    const waits = () =>
      f.tracker
        .getSnapshot()
        .foregroundWaits?.map(({ id, kind, label }) => [id, kind, label]);
    f.observe(item("started", ROOT, wait("none", [])));
    f.observe(...spawned("probe_quick"), ...spawned("probe_silent"));
    f.observe(
      item("started", ROOT, wait("running", [])),
      item("started", ROOT, wait("named", ["probe_silent"])),
      item("started", ROOT, wait("unknown", ["never-seen"])),
    );
    expect(waits()).toEqual([
      ["none", "subagent", "wait_agent"],
      ["running", "subagent", "probe_quick, probe_silent"],
      ["named", "subagent", "probe_silent"],
      ["unknown", "subagent", "wait_agent"],
    ]);
    f.observe(
      item("completed", ROOT, { ...wait("running", []), status: "completed" }),
    );
    expect(waits()).toHaveLength(3);
    f.observe(turnCompleted(ROOT, "root-turn"));
    expect(waits()).toEqual([]);
  });
});
