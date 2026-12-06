// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { connectRelaySocket } from "../connectRelaySocket";
import { SecureConnection } from "../SecureConnection";
import { ScriptedResumeSocket, resumeSession } from "./ScriptedResumeSocket";

vi.mock("../connectRelaySocket", async (importActual) => {
  const actual = await importActual<typeof import("../connectRelaySocket")>();
  return { connectRelaySocket: vi.fn(actual.connectRelaySocket) };
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe.each(["relay", "direct"] as const)("%s resume evidence", (mode) => {
  function attempt(socket: ScriptedResumeSocket, established = vi.fn()) {
    if (mode === "relay")
      return SecureConnection.forResumeOnlyWithSocket(socket, resumeSession, {
        onSessionEstablished: established,
      });
    vi.stubGlobal("WebSocket", function WebSocketMock() {
      queueMicrotask(() => socket.onopen?.());
      return socket;
    });
    const connection = SecureConnection.forResumeOnly(resumeSession, {
      onSessionEstablished: established,
    });
    return connection.fetch("/auth/status").then(() => connection);
  }

  it.each(["silent", "silent-proof"] as const)(
    "preserves the credential after %s timeout, then resumes successfully",
    async (silence) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const socket = new ScriptedResumeSocket();
      socket.mode = silence;
      const original = { ...resumeSession };
      const established = vi.fn();
      const pending = attempt(socket, established);
      const assertion = expect(pending).rejects.toMatchObject({
        kind: "timeout",
      });
      await vi.advanceTimersByTimeAsync(5000);
      await assertion;
      expect(established).not.toHaveBeenCalled();
      expect(resumeSession).toEqual(original);
      expect(socket.readyState).toBe(3);
      // A late verdict must not revive a failed handshake.
      socket.receive({ type: "srp_invalid", reason: "expired" });
      const recovered = await attempt(new ScriptedResumeSocket(), established);
      expect(established).toHaveBeenCalledOnce();
      recovered.close();
    },
  );

  it("preserves explicit rejection evidence", async () => {
    const socket = new ScriptedResumeSocket();
    socket.mode = "rejected";
    await expect(attempt(socket)).rejects.toMatchObject({
      kind: "rejected",
      message: expect.stringContaining("expired"),
    });
  });
});

it("closes a relay reconnect socket that opens after close()", async () => {
  const first = new ScriptedResumeSocket();
  let deliver!: (socket: ScriptedResumeSocket) => void;
  let reconnectSignal: AbortSignal | undefined;
  const openSocket = vi.fn((options: { signal?: AbortSignal }) => {
    reconnectSignal = options.signal;
    return new Promise<ScriptedResumeSocket>((resolve) => {
      deliver = resolve;
    });
  });
  const connection = await SecureConnection.forResumeOnlyWithSocket(
    first,
    resumeSession,
    {},
    { relayUrl: "wss://relay.test/ws", relayUsername: "alpha", openSocket },
  );
  first.close(1006, "relay dropped");
  const fetching = connection.fetch("/auth/status");
  const settled = expect(fetching).rejects.toBeTruthy();
  await vi.waitFor(() => expect(openSocket).toHaveBeenCalledOnce());

  connection.close();
  expect(reconnectSignal?.aborted).toBe(true);
  const late = new ScriptedResumeSocket();
  deliver(late);

  await settled;
  expect(late.readyState).toBe(3);
  expect(late.sent).toEqual([]);
  expect(openSocket).toHaveBeenCalledOnce();
});

it("closes a reconnect socket when close() lands after the relay helper returns it", async () => {
  const first = new ScriptedResumeSocket();
  const connection = await SecureConnection.forResumeOnlyWithSocket(
    first,
    resumeSession,
    {},
    { relayUrl: "wss://relay.test/ws", relayUsername: "alpha" },
  );
  const late = new ScriptedResumeSocket();
  // The helper's own abort check has passed; close() runs before adoption.
  vi.mocked(connectRelaySocket).mockImplementationOnce(async () => {
    connection.close();
    return late;
  });
  first.close(1006, "relay dropped");

  await expect(connection.fetch("/auth/status")).rejects.toBeTruthy();
  expect(late.readyState).toBe(3);
  expect(late.sent).toEqual([]);
});
