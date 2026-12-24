import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runIdleSweeps } from "../../src/lib/processIdleSweep.js";
import type { SDKMessage } from "../../src/sdk/types.js";
import { ReplayBuffer } from "../../src/supervisor/replay-buffer.js";
import {
  PROCESS_REPLAY_BUCKET_MS as BUCKET,
  PROCESS_REPLAY_RETENTION_MS as RETENTION,
} from "../../src/supervisor/replay-window.js";
import {
  createControllableIterator,
  MessageQueue,
  Process,
  type UrlProjectId,
} from "../process.test-support.js";

const row = (uuid: string) =>
  ({ type: "assistant", uuid }) as unknown as SDKMessage;
const uuids = (buffer: ReplayBuffer) =>
  buffer.messages().map(({ uuid }) => uuid);
/** What the buffer still references, read without rotating it. */
const held = (buffer: ReplayBuffer) => {
  const { current, previous } = buffer as unknown as {
    current: SDKMessage[];
    previous: SDKMessage[];
  };
  return current.length + previous.length;
};

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("ReplayBuffer", () => {
  it("rotates on the grid a repeating timer would have kept", () => {
    const buffer = new ReplayBuffer();
    const buckets: { previous: string[]; current: string[] } = {
      previous: [],
      current: [],
    };
    const reference = setInterval(() => {
      buckets.previous = buckets.current;
      buckets.current = [];
    }, BUCKET);
    try {
      // Uneven gaps cross zero, one, two and several boundaries, and land on
      // a boundary exactly. Reads alternate so that appends also catch up.
      const gaps = [0, 4_000, 11_000, 1, 14_999, 7_000, 23_000, 30_000, 8_000];
      gaps.push(...gaps.map((gap) => gap * 3 + 500), 1_000, 1_000);
      gaps.forEach((gap, index) => {
        vi.advanceTimersByTime(gap);
        if (index % 3 !== 0) {
          expect(uuids(buffer)).toEqual([
            ...buckets.previous,
            ...buckets.current,
          ]);
        }
        buffer.append(row(`row-${index}`));
        buckets.current.push(`row-${index}`);
      });
      expect(uuids(buffer)).toEqual([...buckets.previous, ...buckets.current]);
    } finally {
      clearInterval(reference);
      buffer.stop();
    }
  });

  it("ignores wall-clock changes", () => {
    const buffer = new ReplayBuffer();
    buffer.append(row("kept"));
    vi.setSystemTime(Date.now() + 86_400_000);
    expect(uuids(buffer)).toEqual(["kept"]);
    vi.setSystemTime(0);
    vi.advanceTimersByTime(RETENTION);
    expect(uuids(buffer)).toEqual([]);
  });

  it("releases messages nobody reads, then leaves the idle sweep", () => {
    const buffer = new ReplayBuffer();
    expect(vi.getTimerCount()).toBe(0);
    buffer.append(row("first"));
    // The process-wide sweep, shared by every buffer.
    const other = new ReplayBuffer();
    other.append(row("other"));
    expect(vi.getTimerCount()).toBe(1);

    vi.advanceTimersByTime(BUCKET);
    runIdleSweeps(Date.now());
    expect(held(buffer)).toBe(1);
    expect(vi.getTimerCount()).toBe(1);

    vi.advanceTimersByTime(BUCKET);
    expect(held(buffer)).toBe(1);
    runIdleSweeps(Date.now());
    expect(held(buffer)).toBe(0);
    expect(vi.getTimerCount()).toBe(0);

    buffer.append(row("second"));
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(120_000);
    expect(held(buffer)).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps the last readable messages once stopped, without a sweep", () => {
    const buffer = new ReplayBuffer();
    buffer.append(row("expired"));
    vi.advanceTimersByTime(RETENTION);
    buffer.append(row("recent"));
    buffer.stop();
    buffer.append(row("final"));
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(RETENTION * 4);
    expect(uuids(buffer)).toEqual(["recent", "final"]);
  });
});

it("holds no timer for a process with nothing to replay", async () => {
  const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
  const { iterator, push, finish } = createControllableIterator();
  const process = new Process(iterator, {
    queue: new MessageQueue(),
    projectPath: "/test",
    projectId: "proj-1" as UrlProjectId,
    sessionId: "sess-1",
    provider: "claude",
    idleTimeoutMs: 1_000_000,
  });
  try {
    expect(setIntervalSpy).not.toHaveBeenCalled();

    push(row("reply"));
    await vi.waitFor(() =>
      expect(process.getMessageHistory()).toMatchObject([{ uuid: "reply" }]),
    );
    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(vi.getTimerCount()).toBe(0);
    expect(process.getMessageHistory()).toEqual([]);
  } finally {
    finish();
    await process.abort();
    setIntervalSpy.mockRestore();
  }
});
