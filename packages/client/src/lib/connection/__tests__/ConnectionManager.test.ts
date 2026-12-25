// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import {
  ConnectionManager,
  type ConnectionState,
  type ReconnectFn,
  type SendPingFn,
} from "../ConnectionManager";
import { RelayReconnectRequiredError, WebSocketCloseError } from "../types";
import { MockTimers, MockVisibility } from "./ConnectionSimulator";

/** Flush the microtask queue (needed for promise chains in reconnectFn) */
function flush() {
  return new Promise((r) => setTimeout(r, 0));
}

function setup(
  overrides: {
    maxAttempts?: number;
    baseDelayMs?: number;
    maxDelayMs?: number;
    jitterFactor?: number;
    staleThresholdMs?: number;
    staleCheckIntervalMs?: number;
    pongTimeoutMs?: number;
  } = {},
) {
  const timers = new MockTimers();
  const visibility = new MockVisibility();
  const reconnectFn = vi.fn<ReconnectFn>(() => Promise.resolve());
  const sendPing = vi.fn<SendPingFn>();
  const stateChanges: Array<{
    state: ConnectionState;
    prev: ConnectionState;
  }> = [];
  const reconnectFailures: Error[] = [];

  const cm = new ConnectionManager({
    timers,
    visibility,
    jitterFactor: 0, // deterministic by default
    ...overrides,
  });

  cm.on("stateChange", (state, prev) => {
    stateChanges.push({ state, prev });
  });
  cm.on("reconnectFailed", (error) => {
    reconnectFailures.push(error);
  });

  return {
    cm,
    timers,
    visibility,
    reconnectFn,
    sendPing,
    stateChanges,
    reconnectFailures,
  };
}

describe("ConnectionManager", () => {
  describe("state transitions", () => {
    it("starts in disconnected state before start()", () => {
      const { cm } = setup();
      expect(cm.state).toBe("disconnected");
    });

    it("ignores markConnected() before start()", () => {
      const { cm, stateChanges } = setup();

      cm.markConnected();

      expect(cm.state).toBe("disconnected");
      expect(stateChanges).toEqual([]);
    });

    it("transitions to connected on start()", () => {
      const { cm, reconnectFn, stateChanges } = setup();
      cm.start(reconnectFn);
      expect(cm.state).toBe("connected");
      expect(stateChanges).toEqual([
        { state: "connected", prev: "disconnected" },
      ]);
    });

    it("connected → reconnecting → connected", async () => {
      const { cm, reconnectFn, timers, stateChanges } = setup();
      cm.start(reconnectFn);
      stateChanges.length = 0;

      cm.handleClose();
      expect(cm.state).toBe("reconnecting");

      timers.advance(1000);
      await flush();

      cm.markConnected();
      expect(cm.state).toBe("connected");
      expect(stateChanges).toEqual([
        { state: "reconnecting", prev: "connected" },
        { state: "connected", prev: "reconnecting" },
      ]);
    });

    it("passive start observes reconnecting without driving reconnect", async () => {
      const { cm, reconnectFn, timers, stateChanges } = setup();
      cm.start(reconnectFn, { driveReconnect: false });
      stateChanges.length = 0;

      cm.handleClose();
      expect(cm.state).toBe("reconnecting");

      timers.advance(1000);
      await flush();

      expect(reconnectFn).not.toHaveBeenCalled();
      cm.markConnected();
      expect(cm.state).toBe("connected");
      expect(stateChanges).toEqual([
        { state: "reconnecting", prev: "connected" },
        { state: "connected", prev: "reconnecting" },
      ]);
    });

    it("keeps exhausted retryable connections recoverable", async () => {
      const { cm, reconnectFn, timers, stateChanges, reconnectFailures } =
        setup({ maxAttempts: 3 });
      reconnectFn.mockRejectedValue(new Error("fail"));
      cm.start(reconnectFn);
      stateChanges.length = 0;

      cm.handleClose();
      expect(cm.state).toBe("reconnecting");

      // Attempt 1: delay 1s
      timers.advance(1000);
      await flush();
      // Attempt 2: delay 2s
      timers.advance(2000);
      await flush();
      // Attempt 3: delay 4s
      timers.advance(4000);
      await flush();

      expect(cm.state).toBe("reconnecting");
      expect(cm.waitingForRecovery).toBe(true);
      expect(reconnectFn).toHaveBeenCalledTimes(3);
      expect(reconnectFailures).toHaveLength(0);
    });

    it("transitions to disconnected on stop()", () => {
      const { cm, reconnectFn } = setup();
      cm.start(reconnectFn);
      expect(cm.state).toBe("connected");
      cm.stop();
      expect(cm.state).toBe("disconnected");
    });
  });

  describe("exponential backoff", () => {
    it("out-of-band recovery cancels pending reconnect backoff", () => {
      const { cm, reconnectFn, timers } = setup();
      cm.start(reconnectFn);
      cm.markConnected();

      cm.handleError(new Error("socket closed"));
      expect(cm.state).toBe("reconnecting");

      cm.markConnected();

      expect(cm.state).toBe("connected");
      timers.advance(1000);
      expect(reconnectFn).not.toHaveBeenCalled();
    });

    it("delays increase: 1s, 2s, 4s, 8s, 16s, 30s (capped)", async () => {
      const { cm, reconnectFn, timers } = setup({
        maxAttempts: 7,
        maxDelayMs: 30000,
      });
      const callTimes: number[] = [];
      reconnectFn.mockImplementation(async () => {
        callTimes.push(timers.now());
        throw new Error("fail");
      });

      cm.start(reconnectFn);
      cm.handleClose();

      const expectedDelays = [1000, 2000, 4000, 8000, 16000, 30000];
      for (const delay of expectedDelays) {
        timers.advance(delay);
        await flush();
      }

      expect(callTimes).toEqual([1000, 3000, 7000, 15000, 31000, 61000]);
      expect(reconnectFn).toHaveBeenCalledTimes(6);
    });

    it("restarts from the base delay after a successful reconnect", async () => {
      const { cm, reconnectFn, timers } = setup();
      const callTimes: number[] = [];
      reconnectFn.mockImplementation(async () => {
        callTimes.push(timers.now());
        if (callTimes.length !== 4) throw new Error("fail");
      });
      cm.start(reconnectFn);

      cm.handleClose();
      for (const delay of [1000, 2000, 4000, 8000]) {
        timers.advance(delay);
        await flush();
      }
      cm.markConnected();
      expect(cm.state).toBe("connected");
      expect(cm.reconnectAttempts).toBe(0);

      cm.handleClose();
      timers.advance(1000);
      await flush();

      expect(callTimes).toEqual([1000, 3000, 7000, 15000, 16000]);
    });
  });

  describe("non-retryable errors", () => {
    it("handleError with non-retryable error → immediate disconnected", () => {
      const { cm, reconnectFn, stateChanges, reconnectFailures } = setup();
      cm.start(reconnectFn);
      stateChanges.length = 0;

      const error = new WebSocketCloseError(4001, "Authentication required");
      cm.handleError(error);

      expect(cm.state).toBe("disconnected");
      expect(reconnectFn).not.toHaveBeenCalled();
      expect(reconnectFailures).toHaveLength(1);
      expect(reconnectFailures[0]).toBe(error);
    });

    it("handleClose with non-retryable close code → immediate disconnected", () => {
      const { cm, reconnectFn, reconnectFailures } = setup();
      cm.start(reconnectFn);

      const error = new WebSocketCloseError(4003, "Forbidden");
      cm.handleClose(error);

      expect(cm.state).toBe("disconnected");
      expect(reconnectFn).not.toHaveBeenCalled();
      expect(reconnectFailures).toHaveLength(1);
    });

    it("non-retryable error during reconnect → disconnected", async () => {
      const { cm, reconnectFn, timers, reconnectFailures } = setup();
      reconnectFn.mockRejectedValue(
        new WebSocketCloseError(4001, "Auth required"),
      );
      cm.start(reconnectFn);

      cm.handleClose();
      timers.advance(1000);
      await flush();

      expect(cm.state).toBe("disconnected");
      expect(reconnectFailures).toHaveLength(1);
    });
  });

  describe("relay error retryability", () => {
    it("relay timeout → retryable, ConnectionManager retries and succeeds", async () => {
      const { cm, reconnectFn, timers, reconnectFailures } = setup({
        maxAttempts: 3,
      });
      reconnectFn
        .mockRejectedValueOnce(
          new RelayReconnectRequiredError(
            new Error("Relay connection timeout"),
          ),
        )
        .mockResolvedValueOnce(undefined);
      cm.start(reconnectFn);

      cm.handleClose();
      timers.advance(1000);
      await flush();
      expect(cm.state).toBe("reconnecting");

      timers.advance(2000);
      await flush();
      cm.markConnected();

      expect(cm.state).toBe("connected");
      expect(reconnectFn).toHaveBeenCalledTimes(2);
      expect(reconnectFailures).toHaveLength(0);
    });

    it("server_offline → retryable, ConnectionManager retries", async () => {
      const { cm, reconnectFn, timers, reconnectFailures } = setup({
        maxAttempts: 3,
      });
      reconnectFn
        .mockRejectedValueOnce(
          new RelayReconnectRequiredError(new Error("server_offline")),
        )
        .mockResolvedValueOnce(undefined);
      cm.start(reconnectFn);

      cm.handleClose();
      timers.advance(1000);
      await flush();
      timers.advance(2000);
      await flush();
      cm.markConnected();

      expect(cm.state).toBe("connected");
      expect(reconnectFn).toHaveBeenCalledTimes(2);
      expect(reconnectFailures).toHaveLength(0);
    });

    it("unknown_username → non-retryable, immediate disconnect", async () => {
      const { cm, reconnectFn, timers, reconnectFailures } = setup();
      reconnectFn.mockRejectedValue(
        new RelayReconnectRequiredError(new Error("unknown_username")),
      );
      cm.start(reconnectFn);

      cm.handleClose();
      timers.advance(1000);
      await flush();

      expect(cm.state).toBe("disconnected");
      expect(reconnectFn).toHaveBeenCalledTimes(1);
      expect(reconnectFailures).toHaveLength(1);
    });

    it("missing relay config → non-retryable, immediate disconnect", async () => {
      const { cm, reconnectFn, timers, reconnectFailures } = setup();
      reconnectFn.mockRejectedValue(
        new RelayReconnectRequiredError(
          new Error("Missing relay config or stored session"),
        ),
      );
      cm.start(reconnectFn);

      cm.handleClose();
      timers.advance(1000);
      await flush();

      expect(cm.state).toBe("disconnected");
      expect(reconnectFn).toHaveBeenCalledTimes(1);
      expect(reconnectFailures).toHaveLength(1);
    });

    it("no cause → retryable", async () => {
      const { cm, reconnectFn, timers, reconnectFailures } = setup({
        maxAttempts: 3,
      });
      reconnectFn
        .mockRejectedValueOnce(new RelayReconnectRequiredError())
        .mockResolvedValueOnce(undefined);
      cm.start(reconnectFn);

      cm.handleClose();
      timers.advance(1000);
      await flush();
      timers.advance(2000);
      await flush();
      cm.markConnected();

      expect(cm.state).toBe("connected");
      expect(reconnectFn).toHaveBeenCalledTimes(2);
      expect(reconnectFailures).toHaveLength(0);
    });
  });

  describe("stale detection", () => {
    it("fires after staleThresholdMs of no events (if heartbeat seen)", () => {
      const { cm, reconnectFn, timers } = setup({
        staleThresholdMs: 45000,
        staleCheckIntervalMs: 10000,
      });
      cm.start(reconnectFn);

      cm.recordHeartbeat();
      timers.advance(50000);

      expect(cm.state).toBe("reconnecting");
    });

    it("does NOT fire without heartbeats", () => {
      const { cm, reconnectFn, timers } = setup({
        staleThresholdMs: 45000,
        staleCheckIntervalMs: 10000,
      });
      cm.start(reconnectFn);

      timers.advance(60000);

      expect(cm.state).toBe("connected");
    });

    it("resets stale timer on recordEvent()", () => {
      const { cm, reconnectFn, timers } = setup({
        staleThresholdMs: 45000,
        staleCheckIntervalMs: 10000,
      });
      cm.start(reconnectFn);
      cm.recordHeartbeat();

      timers.advance(40000);
      cm.recordEvent();

      timers.advance(40000);
      expect(cm.state).toBe("connected");

      timers.advance(10000);
      expect(cm.state).toBe("reconnecting");
    });
  });

  describe("visibilityRestored event", () => {
    it("emits visibilityRestored when page becomes visible while connected", () => {
      const { cm, reconnectFn, sendPing, visibility } = setup();
      const restored: number[] = [];
      cm.on("visibilityRestored", () => restored.push(1));
      cm.start(reconnectFn, { sendPing });

      visibility.hide();
      visibility.show();

      expect(restored).toHaveLength(1);
    });

    it("emits visibilityRestored even without sendPing", () => {
      const { cm, reconnectFn, visibility } = setup();
      const restored: number[] = [];
      cm.on("visibilityRestored", () => restored.push(1));
      cm.start(reconnectFn); // no sendPing

      visibility.hide();
      visibility.show();

      expect(restored).toHaveLength(1);
    });

    it("does NOT emit visibilityRestored when reconnecting", () => {
      const { cm, reconnectFn, sendPing, visibility } = setup();
      const restored: number[] = [];
      cm.on("visibilityRestored", () => restored.push(1));
      cm.start(reconnectFn, { sendPing });

      cm.handleClose();
      expect(cm.state).toBe("reconnecting");

      visibility.hide();
      visibility.show();

      expect(restored).toHaveLength(0);
    });

    it("does NOT emit visibilityRestored when disconnected", () => {
      const { cm, visibility } = setup();
      const restored: number[] = [];
      cm.on("visibilityRestored", () => restored.push(1));
      // Don't start — stays disconnected

      visibility.hide();
      visibility.show();

      expect(restored).toHaveLength(0);
    });

    it("emits on every visibility restore (no debounce)", () => {
      const { cm, reconnectFn, sendPing, visibility } = setup();
      const restored: number[] = [];
      cm.on("visibilityRestored", () => restored.push(1));
      cm.start(reconnectFn, { sendPing });

      visibility.hide();
      visibility.show();
      visibility.hide();
      visibility.show();
      visibility.hide();
      visibility.show();

      expect(restored).toHaveLength(3);
    });
  });

  describe("visibility ping/pong", () => {
    it("sends ping when page becomes visible", () => {
      const { cm, reconnectFn, sendPing, visibility } = setup();
      cm.start(reconnectFn, { sendPing });

      visibility.hide();
      visibility.show();

      expect(sendPing).toHaveBeenCalledTimes(1);
      expect(sendPing).toHaveBeenCalledWith("1");
    });

    it("default pong timeout is 2000ms", () => {
      const { cm, reconnectFn, sendPing, timers, visibility } = setup();
      cm.start(reconnectFn, { sendPing });

      visibility.hide();
      visibility.show();

      // Should still be connected at 1999ms
      timers.advance(1999);
      expect(cm.state).toBe("connected");

      // Should reconnect at 2000ms
      timers.advance(1);
      expect(cm.state).toBe("reconnecting");
    });

    it("forces reconnect if pong times out", () => {
      const { cm, reconnectFn, sendPing, timers, visibility } = setup({
        pongTimeoutMs: 5000,
      });
      cm.start(reconnectFn, { sendPing });

      visibility.hide();
      visibility.show();
      expect(cm.state).toBe("connected");

      // Pong timeout fires
      timers.advance(5000);
      expect(cm.state).toBe("reconnecting");
    });

    it("stays connected if pong received before timeout", () => {
      const { cm, reconnectFn, sendPing, timers, visibility } = setup({
        pongTimeoutMs: 5000,
      });
      cm.start(reconnectFn, { sendPing });

      visibility.hide();
      visibility.show();

      // Pong arrives quickly
      cm.receivePong("1");

      // Timeout would have fired but pong already received
      timers.advance(5000);
      expect(cm.state).toBe("connected");
    });

    it("ignores stale pong with wrong id", () => {
      const { cm, reconnectFn, sendPing, timers, visibility } = setup({
        pongTimeoutMs: 5000,
      });
      cm.start(reconnectFn, { sendPing });

      visibility.hide();
      visibility.show();

      // Stale pong with wrong id
      cm.receivePong("wrong-id");

      // Timeout fires — pong wasn't matched
      timers.advance(5000);
      expect(cm.state).toBe("reconnecting");
    });

    it("forces reconnect immediately if sendPing throws", () => {
      const { cm, reconnectFn, timers, visibility } = setup();
      const failingPing = vi.fn(() => {
        throw new Error("WebSocket not connected");
      });
      cm.start(reconnectFn, { sendPing: failingPing });

      visibility.hide();
      visibility.show();

      expect(cm.state).toBe("reconnecting");
      // No pong timeout should be pending
      expect(timers.pendingCount).toBe(2); // stale check + backoff only
    });

    it("handles rapid visible/hidden toggling (only latest ping matters)", () => {
      const { cm, reconnectFn, sendPing, timers, visibility } = setup({
        pongTimeoutMs: 5000,
      });
      cm.start(reconnectFn, { sendPing });

      // First visibility cycle
      visibility.hide();
      visibility.show();
      expect(sendPing).toHaveBeenCalledWith("1");

      // Rapidly toggle again before pong arrives
      visibility.hide();
      visibility.show();
      expect(sendPing).toHaveBeenCalledWith("2");

      // Pong for first ping arrives (stale, should be ignored)
      cm.receivePong("1");

      // Pong for second ping arrives
      cm.receivePong("2");

      // No reconnect should happen
      timers.advance(5000);
      expect(cm.state).toBe("connected");
    });

    it("rapid toggling: stale pong doesn't prevent timeout for latest ping", () => {
      const { cm, reconnectFn, sendPing, timers, visibility } = setup({
        pongTimeoutMs: 5000,
      });
      cm.start(reconnectFn, { sendPing });

      // First visibility cycle
      visibility.hide();
      visibility.show();

      // Second visibility cycle
      visibility.hide();
      visibility.show();

      // Only the stale pong arrives
      cm.receivePong("1");

      // Timeout for ping "2" fires
      timers.advance(5000);
      expect(cm.state).toBe("reconnecting");
    });

    it("no-op if no sendPing provided", () => {
      const { cm, reconnectFn, timers, visibility } = setup();
      cm.start(reconnectFn); // no sendPing

      visibility.hide();
      timers.advance(10000);
      visibility.show();

      expect(cm.state).toBe("connected");
    });

    it("skips ping if already reconnecting", () => {
      const { cm, reconnectFn, sendPing, visibility } = setup();
      cm.start(reconnectFn, { sendPing });

      cm.handleClose();
      expect(cm.state).toBe("reconnecting");

      visibility.hide();
      visibility.show();

      expect(sendPing).not.toHaveBeenCalled();
    });

    it("skips visibility ping during critical operation", () => {
      const { cm, reconnectFn, sendPing, visibility } = setup();
      cm.start(reconnectFn, { sendPing });

      const endCriticalOperation = cm.beginCriticalOperation("upload");

      visibility.hide();
      visibility.show();

      expect(sendPing).not.toHaveBeenCalled();
      expect(cm.state).toBe("connected");

      endCriticalOperation();
    });

    it("critical operation cancels pending visibility pong timeout", () => {
      const { cm, reconnectFn, sendPing, timers, visibility } = setup({
        pongTimeoutMs: 5000,
      });
      cm.start(reconnectFn, { sendPing });

      visibility.hide();
      visibility.show();
      expect(sendPing).toHaveBeenCalledWith("1");

      const endCriticalOperation = cm.beginCriticalOperation("upload");
      timers.advance(5000);

      expect(cm.state).toBe("connected");
      expect(reconnectFn).not.toHaveBeenCalled();

      endCriticalOperation();
    });

    it("stop() clears pending pong timeout", () => {
      const { cm, reconnectFn, sendPing, timers, visibility } = setup({
        pongTimeoutMs: 5000,
      });
      cm.start(reconnectFn, { sendPing });

      visibility.hide();
      visibility.show();

      cm.stop();
      expect(timers.pendingCount).toBe(0);
    });
  });

  describe("forceReconnect", () => {
    it("cancels pending backoff timer and reconnects with reset delay", async () => {
      const { cm, reconnectFn, timers } = setup();
      reconnectFn
        .mockRejectedValueOnce(new Error("fail1"))
        .mockResolvedValueOnce(undefined);
      cm.start(reconnectFn);

      cm.handleClose();
      timers.advance(1000);
      await flush();
      // Failed, now waiting on 2s backoff (attempt 2)

      cm.forceReconnect();
      // Resets attempts to 0, schedules with base delay (1s)
      timers.advance(1000);
      await flush();

      expect(reconnectFn).toHaveBeenCalledTimes(2);
      cm.markConnected();
      expect(cm.reconnectAttempts).toBe(0);
    });

    it("resets backoff delay to base after forceReconnect", () => {
      const { cm, reconnectFn } = setup();
      cm.start(reconnectFn);

      cm.handleClose(); // schedules attempt 0 → attempts becomes 1
      cm.forceReconnect(); // resets to 0 → schedules attempt 0 → attempts becomes 1

      // The key behavior: delay is base (1s), not escalated
      expect(cm.state).toBe("reconnecting");
    });

    it("suppresses health-check reconnects during critical operation", () => {
      const { cm, reconnectFn } = setup();
      cm.start(reconnectFn);

      const endCriticalOperation = cm.beginCriticalOperation("upload");
      cm.forceReconnect("pong-timeout");

      expect(cm.state).toBe("connected");
      expect(reconnectFn).not.toHaveBeenCalled();

      endCriticalOperation();
      cm.forceReconnect("manual");

      expect(cm.state).toBe("reconnecting");
    });
  });

  describe("deduplication", () => {
    it("handleClose during reconnecting → no-op", () => {
      const { cm, reconnectFn, stateChanges } = setup();
      cm.start(reconnectFn);
      stateChanges.length = 0;

      cm.handleClose();
      expect(cm.state).toBe("reconnecting");

      cm.handleClose();
      expect(stateChanges).toEqual([
        { state: "reconnecting", prev: "connected" },
      ]);
    });

    it("handleError during reconnecting → no-op", () => {
      const { cm, reconnectFn, stateChanges } = setup();
      cm.start(reconnectFn);
      stateChanges.length = 0;

      cm.handleClose();
      cm.handleError(new Error("some error"));

      expect(stateChanges).toEqual([
        { state: "reconnecting", prev: "connected" },
      ]);
    });

    it("concurrent reconnects are serialized (one in-flight at a time)", async () => {
      const { cm, reconnectFn, timers } = setup();
      let resolveReconnect: () => void = () => {};
      reconnectFn.mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            resolveReconnect = resolve;
          }),
      );

      cm.start(reconnectFn);
      cm.handleClose();

      timers.advance(1000);
      expect(reconnectFn).toHaveBeenCalledTimes(1);

      // A second close while the attempt is in flight must not start another,
      // however long the backoff it would have been given.
      cm.handleClose();
      timers.advance(60000);
      expect(reconnectFn).toHaveBeenCalledTimes(1);

      resolveReconnect();
      await flush();

      cm.markConnected();
      expect(cm.state).toBe("connected");
      expect(reconnectFn).toHaveBeenCalledTimes(1);
    });

    it("ignores stale failure from a superseded reconnect attempt", async () => {
      const { cm, reconnectFn, timers } = setup();
      const pending: Array<{
        resolve: () => void;
        reject: (err: Error) => void;
      }> = [];

      reconnectFn.mockImplementation(
        () =>
          new Promise<void>((resolve, reject) => {
            pending.push({
              resolve,
              reject: (err: Error) => reject(err),
            });
          }),
      );
      cm.start(reconnectFn);

      cm.handleClose();
      timers.advance(1000);
      await flush();
      expect(reconnectFn).toHaveBeenCalledTimes(1);

      // Start a new reconnect cycle while the first attempt is still pending.
      cm.forceReconnect();
      timers.advance(1000);
      await flush();
      expect(reconnectFn).toHaveBeenCalledTimes(2);

      // Newer attempt succeeds first.
      pending[1]?.resolve();
      await flush();
      expect(cm.state).toBe("connected");

      // Older attempt fails later; must be ignored (no new reconnect scheduled).
      pending[0]?.reject(new Error("WebSocket connection timeout"));
      await flush();
      expect(cm.state).toBe("connected");

      timers.advance(60000);
      await flush();
      expect(reconnectFn).toHaveBeenCalledTimes(2);
    });
  });

  describe("stop()", () => {
    it("clears all timers", () => {
      const { cm, reconnectFn, timers } = setup();
      cm.start(reconnectFn);
      cm.recordHeartbeat();

      cm.stop();

      expect(timers.pendingCount).toBe(0);
    });

    it("prevents further reconnection after stop", () => {
      const { cm, reconnectFn, timers } = setup();
      cm.start(reconnectFn);
      cm.handleClose();
      cm.stop();

      timers.advance(100000);
      expect(reconnectFn).not.toHaveBeenCalled();
    });
  });

  describe("event listeners", () => {
    it("on() returns unsubscribe function", () => {
      const { cm, reconnectFn } = setup();
      const states: ConnectionState[] = [];
      const unsub = cm.on("stateChange", (state) => {
        states.push(state);
      });

      cm.start(reconnectFn);
      expect(states).toEqual(["connected"]);

      unsub();
      cm.stop();
      expect(states).toEqual(["connected"]);
    });

    it("does not emit a terminal failure on max attempts", async () => {
      const { cm, reconnectFn, timers, reconnectFailures } = setup({
        maxAttempts: 1,
      });
      reconnectFn.mockRejectedValue(new Error("fail"));
      cm.start(reconnectFn);

      cm.handleClose();
      timers.advance(1000);
      await flush();

      expect(reconnectFailures).toHaveLength(0);
    });
  });

  describe("start() idempotency", () => {
    it("calling start() multiple times does not create duplicate listeners", () => {
      const { cm } = setup();
      const fn1 = vi.fn<ReconnectFn>(() => Promise.resolve());
      const fn2 = vi.fn<ReconnectFn>(() => Promise.resolve());

      cm.start(fn1);
      cm.start(fn2);

      cm.handleClose();

      expect(fn1).not.toHaveBeenCalled();
    });
  });
});
