// @vitest-environment jsdom

import { cleanup, render, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message } from "@yep-anywhere/shared/transcript/message";
import { useNonHumanUserTurnNavigation } from "../useNonHumanUserTurnNavigation";

const { markSessionSeen } = vi.hoisted(() => ({
  markSessionSeen: vi.fn(),
}));

vi.mock("../../api/client", () => ({ api: { markSessionSeen } }));

function Harness({
  onError,
  messages = [{ uuid: "turn-1" }],
  jump = (_target, onResolved) => onResolved(true),
}: {
  onError: (
    kind: "unavailable" | "acknowledgement",
    dismiss?: () => void,
  ) => void;
  messages?: Message[];
  jump?: (target: string, onResolved: (found: boolean) => void) => void;
}) {
  useNonHumanUserTurnNavigation({
    sessionId: "receiver",
    messages,
    loading: false,
    loadingOlder: false,
    hasOlder: false,
    loadOlder: async () => {},
    jump,
    onError,
  });
  return null;
}

function renderNavigation(
  onError: (
    kind: "unavailable" | "acknowledgement",
    dismiss?: () => void,
  ) => void,
  messages?: Message[],
  jump?: (target: string, onResolved: (found: boolean) => void) => void,
) {
  render(
    <MemoryRouter initialEntries={["/?nonHumanTurn=turn-1"]}>
      <Harness onError={onError} messages={messages} jump={jump} />
    </MemoryRouter>,
  );
}

describe("useNonHumanUserTurnNavigation", () => {
  beforeEach(() => {
    markSessionSeen.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  it("reports an acknowledgement the server refused", async () => {
    markSessionSeen.mockResolvedValue({ marked: true, acknowledged: false });
    const onError = vi.fn();

    renderNavigation(onError);

    await waitFor(() =>
      expect(onError).toHaveBeenCalledWith("acknowledgement"),
    );
  });

  it("stays quiet when the visited turn is acknowledged", async () => {
    markSessionSeen.mockResolvedValue({ marked: true, acknowledged: true });
    const onError = vi.fn();

    renderNavigation(onError);

    await waitFor(() =>
      expect(markSessionSeen).toHaveBeenCalledWith(
        "receiver",
        undefined,
        "turn-1",
        "turn-1",
      ),
    );
    expect(onError).not.toHaveBeenCalled();
  });

  it("jumps to the durable queue row and acknowledges its command UUID", async () => {
    markSessionSeen.mockResolvedValue({ marked: true, acknowledged: true });
    const onError = vi.fn();
    const jump = vi.fn(
      (_target: string, onResolved: (found: boolean) => void) =>
        onResolved(true),
    );
    const id = "queue-operation-217-2026-07-03T20:30:24.635Z";
    renderNavigation(
      onError,
      [
        {
          type: "user",
          id,
          deferredSource: "queue-operation",
          inputMessageIds: ["turn-1"],
        },
      ],
      jump,
    );

    await waitFor(() =>
      expect(markSessionSeen).toHaveBeenCalledExactlyOnceWith(
        "receiver",
        undefined,
        "turn-1",
        "turn-1",
      ),
    );
    expect(jump).toHaveBeenCalledExactlyOnceWith(id, expect.any(Function));
    expect(onError).not.toHaveBeenCalled();
  });

  it("stays quiet when an older server answers without the field", async () => {
    markSessionSeen.mockResolvedValue({ marked: true });
    const onError = vi.fn();

    renderNavigation(onError);

    await waitFor(() => expect(markSessionSeen).toHaveBeenCalled());
    expect(onError).not.toHaveBeenCalled();
  });

  it("offers a dismiss callback when the delivered turn cannot be located", async () => {
    markSessionSeen.mockResolvedValue({ marked: true, acknowledged: true });
    const onError = vi.fn();

    renderNavigation(onError, [{ uuid: "other-turn" }]);

    await waitFor(() =>
      expect(onError).toHaveBeenCalledWith("unavailable", expect.any(Function)),
    );
    expect(markSessionSeen).not.toHaveBeenCalled();

    const dismiss = onError.mock.calls[0]?.[1] as (() => void) | undefined;
    dismiss?.();

    await waitFor(() =>
      expect(markSessionSeen).toHaveBeenCalledWith(
        "receiver",
        undefined,
        "turn-1",
        "turn-1",
      ),
    );
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("reports acknowledgement failure when dismissing an unavailable turn fails", async () => {
    markSessionSeen.mockResolvedValue({ marked: true, acknowledged: false });
    const onError = vi.fn();

    renderNavigation(onError, [{ uuid: "other-turn" }]);

    await waitFor(() =>
      expect(onError).toHaveBeenCalledWith("unavailable", expect.any(Function)),
    );
    const dismiss = onError.mock.calls[0]?.[1] as (() => void) | undefined;
    dismiss?.();

    await waitFor(() =>
      expect(onError).toHaveBeenCalledWith("acknowledgement"),
    );
  });
});
