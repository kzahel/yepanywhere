import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CodexProviderWorkTracker } from "../../../src/sdk/providers/codex-provider-work.js";
import { SUBAGENT_CHECK_MS } from "../../../src/sdk/providers/codex-subagent-work.js";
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

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse("2026-12-23T10:00:00.000Z") });
});
const trackers: CodexProviderWorkTracker[] = [];
afterEach(() => {
  // The sweep is process-wide, so no test may leave a tracker in it.
  for (const tracker of trackers.splice(0)) tracker.close();
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
});

function fixture() {
  const onChange = vi.fn();
  /** What `thread/read` answers per thread; a function decides when. */
  const threads = new Map<string, () => Promise<unknown>>();
  const request = vi.fn(
    async (method: string, params: { threadId?: string }) =>
      method === "thread/read" ? await threads.get(params.threadId!)?.() : null,
  );
  const tracker = new CodexProviderWorkTracker(onChange, request);
  trackers.push(tracker);
  return {
    tracker,
    onChange,
    threads,
    reads: () =>
      request.mock.calls.filter(([method]) => method === "thread/read").length,
    observe: (...frames: Frame[]) => {
      for (const frame of frames) tracker.observe(frame, ROOT);
    },
    running: () =>
      tracker.getSnapshot().backgroundWork?.map((work) => work.label),
    retained: () => tracker.getSnapshot().retained,
    states: () =>
      Object.fromEntries(
        (tracker.getSnapshot().subagents ?? []).map((s) => [s.id, s.status]),
      ),
  };
}
const reads = (type: string) => async () => ({ thread: { status: { type } } });
const answered = () => vi.advanceTimersByTimeAsync(0);
const rootTurnEnds = turnCompleted(ROOT, "root-turn");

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
    [
      "an interrupt_agent call",
      [
        ...activity("interrupted", "child"),
        status("child", "idle"),
        turnCompleted("child", "child-turn-1", "interrupted"),
      ],
    ],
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

  it.each([
    ["completed", activity("completed", "child", { turn: "child-turn-1" })],
    ["interrupted", activity("interrupted", "child")],
  ])("keeps a restarted child through a stale %s activity", (_kind, stale) => {
    const f = fixture();
    f.observe(...spawned("child"));
    f.observe(status("child", "idle"), turnCompleted("child", "child-turn-1"));
    f.onChange.mockClear();
    // Codex announces the new run before it names the run's turn.
    f.observe(status("child", "active"), ...stale);
    expect(f.retained()).toBe(true);
    f.observe(turnStarted("child", "child-turn-2"), ...stale);
    expect(f.retained()).toBe(true);
    expect(f.onChange).toHaveBeenCalledOnce();
    f.observe(...succeeded("child", "child-turn-2"));
    expect(f.retained()).toBe(false);
  });

  it("keeps a second run through the first one's late completion, whose own was lost", () => {
    const f = fixture();
    f.observe(...spawned("child"), status("child", "idle"));
    const late = activity("completed", "child", { turn: "child-turn-1" });
    f.observe(status("child", "active"), ...late);
    expect(f.retained()).toBe(true);
    f.observe(turnStarted("child", "child-turn-2"), ...late);
    f.observe(turnCompleted("child", "child-turn-1"));
    expect(f.retained()).toBe(true);
    f.observe(...failed("child", "child-turn-2"));
    expect(f.states()).toEqual({ child: "failed" });
  });

  it("never gives a run the outcome of an earlier one", () => {
    const f = fixture();
    const first = [
      turnCompleted("child", "child-turn-1"),
      ...activity("completed", "child", { turn: "child-turn-1" }),
    ];
    f.observe(...spawned("child"), ...succeeded("child"));
    f.observe(status("child", "active"), turnStarted("child", "child-turn-2"));
    f.observe(...failed("child", "child-turn-2"), ...first);
    // A repeated start of a finished turn opens no run either.
    f.observe(turnStarted("child", "child-turn-1"));
    expect(f.states()).toEqual({ child: "failed" });

    // A third run whose turn was never reported ends without an outcome.
    f.observe(status("child", "active"), status("child", "idle"), ...first);
    expect(f.states()).toEqual({ child: "settled" });
    f.observe(turnCompleted("child", "child-turn-2", "failed"));
    expect(f.states()).toEqual({ child: "settled" });
  });

  it("does not take a completion it cannot place for the end of a launch", async () => {
    const f = fixture();
    f.observe(...activity("started", "child"));
    f.observe(...activity("completed", "child", { turn: "unseen-turn" }));
    expect(f.retained()).toBe(true);
    // It shows that the child had a turn, so an idle answer now ends it.
    f.threads.set("child", reads("idle"));
    f.observe(rootTurnEnds);
    await answered();
    expect(f.states()).toEqual({ child: "settled" });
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
    // Its thread, not the call, reports the turn that closing it aborted.
    f.observe(call("closeAgent"));
    expect(f.retained()).toBe(true);
    f.observe(status("v1-agent", "idle"));
    expect(f.retained()).toBe(false);
  });

  it("retains for a v1 agent's own agent", () => {
    const f = fixture();
    const spawn = (reporter: string, name: string) =>
      item("completed", reporter, {
        type: "collabAgentToolCall",
        id: `spawn-${name}`,
        tool: "spawnAgent",
        status: "completed",
        receiverThreadIds: [name],
      });
    f.observe(spawn("unrelated", "stranger"), spawn(ROOT, "v1-agent"));
    f.observe(spawn("v1-agent", "v1-nested"), status("v1-nested", "active"));
    f.observe(status("v1-agent", "active"), ...failed("v1-agent"));
    expect(f.tracker.getSnapshot().backgroundWork).toMatchObject([
      { id: "v1-nested", parentId: "v1-agent" },
    ]);
    f.observe(...failed("v1-nested"));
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
    await answered();
    expect(f.retained()).toBe(true);
  });

  describe("when a notification was lost", () => {
    it("releases ended children at the parent's next turn boundary", async () => {
      const f = fixture();
      f.observe(...spawned("ended"), ...spawned("gone"), ...spawned("busy"));
      f.threads.set("ended", reads("idle"));
      // Codex refuses a thread it no longer has.
      f.threads.set("gone", async () => {
        throw Object.assign(new Error("thread not loaded"), {
          jsonRpcCode: -32600,
        });
      });
      // Any other failure says nothing about the child.
      f.threads.set("busy", async () => {
        throw new Error("overloaded");
      });
      f.observe(rootTurnEnds);
      await answered();
      expect(f.running()).toEqual(["busy"]);
    });

    it("releases a quiet session from the sweep, which it leaves at its release", async () => {
      const f = fixture();
      f.observe(...spawned("child"));
      f.threads.set("child", reads("active"));
      await vi.advanceTimersByTimeAsync(SUBAGENT_CHECK_MS - 1);
      expect(f.reads()).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(f.reads()).toBe(1);
      expect(f.retained()).toBe(true);

      f.onChange.mockClear();
      f.threads.set("child", reads("idle"));
      await vi.advanceTimersByTimeAsync(SUBAGENT_CHECK_MS);
      expect(f.reads()).toBe(2);
      expect(f.retained()).toBe(false);
      expect(f.onChange).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    });

    it.each([
      ["reset", (f: ReturnType<typeof fixture>) => f.tracker.reset()],
      ["close", (f: ReturnType<typeof fixture>) => f.tracker.close()],
    ])("leaves the sweep on %s", (_name, stop) => {
      const f = fixture();
      f.observe(...spawned("child"));
      expect(vi.getTimerCount()).toBe(1);
      stop(f);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("asks nothing when only the snapshot is read", async () => {
      const f = fixture();
      f.observe(...spawned("child"));
      vi.setSystemTime(Date.now() + 10 * SUBAGENT_CHECK_MS);
      for (let i = 0; i < 5; i++) f.tracker.getSnapshot();
      await answered();
      expect(f.reads()).toBe(0);
    });

    it("keeps one unanswered request per child", async () => {
      const f = fixture();
      f.observe(...spawned("child"));
      let answer!: (value: unknown) => void;
      f.threads.set(
        "child",
        () => new Promise((resolve) => (answer = resolve)),
      );
      for (let i = 0; i < 10; i++) f.observe(rootTurnEnds);
      await vi.advanceTimersByTimeAsync(3 * SUBAGENT_CHECK_MS);
      expect(f.reads()).toBe(1);
      answer({ thread: { status: { type: "active" } } });
      await answered();
      f.observe(rootTurnEnds);
      expect(f.reads()).toBe(2);
    });

    it("does not take a new thread's idle for an ending, until it stays idle", async () => {
      const f = fixture();
      f.observe(...activity("started", "child"), status("child", "idle"));
      f.threads.set("child", reads("idle"));
      f.observe(rootTurnEnds);
      await answered();
      expect(f.reads()).toBe(1);
      expect(f.retained()).toBe(true);
      // Every notification of its only run was lost.
      await vi.advanceTimersByTimeAsync(SUBAGENT_CHECK_MS);
      expect(f.retained()).toBe(false);
    });

    it("finds a follow-up whose start was lost, with one check per message", async () => {
      const f = fixture();
      f.observe(...spawned("child"), ...succeeded("child"));
      f.threads.set("child", reads("idle"));
      // An ordinary message starts nothing.
      f.observe(...activity("interacted", "child"), rootTurnEnds);
      await answered();
      f.observe(rootTurnEnds);
      await answered();
      expect(f.reads()).toBe(1);
      expect(f.retained()).toBe(false);

      f.threads.set("child", reads("active"));
      f.observe(...activity("interacted", "child"));
      expect(f.retained()).toBe(false);
      f.observe(rootTurnEnds);
      await answered();
      expect(f.running()).toEqual(["child"]);
      f.observe(...succeeded("child", "child-turn-2"));
      expect(f.retained()).toBe(false);
    });

    it("takes an error status for a stop, and the turn's completion for its outcome", async () => {
      const f = fixture();
      f.observe(...spawned("child"));
      f.threads.set("child", reads("systemError"));
      f.observe(rootTurnEnds);
      await answered();
      expect(f.states()).toEqual({ child: "settled" });
      f.observe(turnCompleted("child", "child-turn-1", "interrupted"));
      expect(f.states()).toEqual({ child: "interrupted" });
    });

    it("bounds the checks of messaged children, and does not repeat failed ones", async () => {
      const f = fixture();
      for (let i = 0; i < 200; i++) {
        f.observe(...spawned(`child-${i}`), ...succeeded(`child-${i}`));
        f.observe(...activity("interacted", `child-${i}`));
        f.threads.set(`child-${i}`, async () => {
          throw new Error("timed out");
        });
      }
      f.observe(rootTurnEnds);
      await answered();
      expect(f.reads()).toBe(64);
      f.observe(rootTurnEnds);
      await answered();
      expect(f.reads()).toBe(64);
    });

    it("changes nothing after close, when an answer is still due", async () => {
      const f = fixture();
      f.observe(...spawned("child"));
      let answer!: (value: unknown) => void;
      f.threads.set(
        "child",
        () => new Promise((resolve) => (answer = resolve)),
      );
      f.observe(rootTurnEnds);
      f.tracker.close();
      f.onChange.mockClear();
      answer({ thread: { status: { type: "idle" } } });
      await answered();
      expect(f.onChange).not.toHaveBeenCalled();
      expect(f.retained()).toBe(true);
    });

    it("ignores an answer older than a turn that started meanwhile", async () => {
      const f = fixture();
      f.observe(...spawned("child"));
      let answer!: (value: unknown) => void;
      f.threads.set(
        "child",
        () => new Promise((resolve) => (answer = resolve)),
      );
      f.observe(rootTurnEnds);
      f.observe(turnStarted("child", "child-turn-2"));
      answer({ thread: { status: { type: "idle" } } });
      await answered();
      expect(f.retained()).toBe(true);
    });
  });

  it("keeps an unexplained ending until the turn's own completion explains it", async () => {
    const f = fixture();
    f.observe(...spawned("child"));
    f.threads.set("child", reads("idle"));
    f.observe(rootTurnEnds);
    await answered();
    expect(f.states()).toEqual({ child: "settled" });
    f.observe(turnCompleted("child", "child-turn-1", "failed"));
    expect(f.states()).toEqual({ child: "failed" });
    expect(f.onChange).toHaveBeenCalledTimes(3);
    f.observe(...activity("completed", "child", { turn: "child-turn-1" }));
    expect(f.states()).toEqual({ child: "failed" });
  });

  it("does not end a turn at an error status before its completion", () => {
    const f = fixture();
    f.observe(...spawned("child"), status("child", "systemError"));
    expect(f.states()).toEqual({ child: "running" });
    f.observe(turnCompleted("child", "child-turn-1", "failed"));
    expect(f.states()).toEqual({ child: "failed" });
  });

  it("lists running children, then the latest ended ones, up to the limit", () => {
    const f = fixture();
    f.observe(...spawned("outliving"));
    for (let i = 0; i < 40; i++)
      f.observe(...spawned(`child-${i}`), ...failed(`child-${i}`));
    const ids = Object.keys(f.states());
    expect(ids).toHaveLength(32);
    expect(ids.slice(0, 2)).toEqual(["outliving", "child-39"]);
    expect(ids.at(-1)).toBe("child-9");
  });

  it("announces a listed child that other threads push out", () => {
    const f = fixture();
    f.observe(...spawned("child"), ...succeeded("child"));
    f.onChange.mockClear();
    for (let i = 0; i < 63; i++) f.observe(status(`other-${i}`, "idle"));
    expect(f.states()).toEqual({ child: "completed" });
    expect(f.onChange).not.toHaveBeenCalled();
    f.observe(status("one-more", "idle"));
    expect(f.states()).toEqual({});
    expect(f.onChange).toHaveBeenCalledOnce();
  });

  it("forgets the longest settled threads, never a running one", () => {
    const f = fixture();
    f.observe(...spawned("outliving"));
    for (let i = 0; i < 80; i++)
      f.observe(...spawned(`child-${i}`), ...succeeded(`child-${i}`));
    expect(f.running()).toEqual(["outliving"]);
    // A name is remembered with its thread.
    f.observe(status("child-0", "active"), status("child-79", "active"));
    expect(f.running()).toEqual(["outliving", "child-79"]);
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
