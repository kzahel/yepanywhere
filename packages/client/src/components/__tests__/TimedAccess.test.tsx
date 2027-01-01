import type {
  TimedAccessSnapshot,
  TimedAccessState,
} from "@yep-anywhere/shared";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useTimedAccess } from "../../hooks/useTimedAccess";
import { I18nProvider } from "../../i18n";
import { activityBus } from "../../lib/activityBus";
import { formatRemaining } from "../../lib/timedAccessTime";
import { TimedAccessChip } from "../TimedAccessChip";
import { TimedAccessPanel } from "../TimedAccessPanel";

const { fetch } = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("../../contexts/SourceRuntimeContext", () => {
  const runtime = { transport: { fetch } };
  return { useCurrentSourceRuntime: () => runtime };
});
vi.mock("../../hooks/useVersion", () => ({
  useVersion: () => ({ version: { current: "99.0.0" } }),
}));

const closed: TimedAccessState = {
  id: "dev",
  label: "Dev server",
  open: false,
  expiresAt: null,
  canClose: false,
  busy: null,
  error: null,
  request: null,
  codeDigits: 6,
  defaultHours: 8,
  maxHours: 12,
};
let served: TimedAccessSnapshot;

function publish(change: Partial<TimedAccessState>) {
  served = { enabled: true, accesses: [{ ...closed, ...change }] };
  act(() =>
    activityBus.emitLocal("timed-access-changed", {
      type: "timed-access-changed",
      snapshot: served,
      timestamp: new Date().toISOString(),
    }),
  );
}

function Page() {
  const access = useTimedAccess("session-1", "session-1", true);
  return (
    <I18nProvider>
      <textarea aria-label="Composer" />
      <TimedAccessChip access={access} />
      <TimedAccessPanel access={access} />
    </I18nProvider>
  );
}

beforeEach(() => {
  served = { enabled: true, accesses: [closed] };
  fetch.mockReset().mockImplementation(async () => served);
});
afterEach(cleanup);

const question = (sessionIds: string[]) => ({
  request: { since: 1, waiting: 1, sessionIds },
});

describe("timed access in a session", () => {
  it("opens for this session's question and sends the code once complete", async () => {
    render(<Page />);
    await screen.findByTestId("timed-access-chip");
    expect(screen.queryByTestId("timed-access-panel")).toBeNull();
    publish(question(["session-1"]));
    const input = screen.getByLabelText("One-time code");
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: "493 81" } });
    expect(fetch).not.toHaveBeenCalledWith(
      "/timed-access/dev/open",
      expect.anything(),
    );
    await act(async () => {
      fireEvent.change(input, { target: { value: "493 817" } });
    });
    expect(fetch).toHaveBeenCalledWith("/timed-access/dev/open", {
      method: "POST",
      body: JSON.stringify({ code: "493817", hours: 8 }),
    });
    expect(input).toHaveProperty("value", "");
  });

  it("closes by itself once the access is open", async () => {
    render(<Page />);
    await screen.findByTestId("timed-access-chip");
    publish(question(["session-1"]));
    vi.useFakeTimers();
    try {
      publish({ open: true, expiresAt: Date.now() + 2 * 3_600_000 });
      expect(screen.getByTestId("timed-access-panel")).toBeTruthy();
      act(() => vi.advanceTimersByTime(3000));
      expect(screen.queryByTestId("timed-access-panel")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves another session's question and the user's typing alone", async () => {
    render(<Page />);
    const chip = await screen.findByTestId("timed-access-chip");
    publish(question(["session-2"]));
    expect(screen.queryByTestId("timed-access-panel")).toBeNull();
    expect(chip.dataset.accessState).toBe("asking");

    const composer = screen.getByLabelText("Composer");
    fireEvent.change(composer, { target: { value: "half a sent" } });
    composer.focus();
    publish(question(["session-1"]));
    expect(screen.getByTestId("timed-access-panel")).toBeTruthy();
    expect(document.activeElement).toBe(composer);
  });

  it("does not reopen a panel the user closed", async () => {
    render(<Page />);
    await screen.findByTestId("timed-access-chip");
    publish(question(["session-1"]));
    fireEvent.click(screen.getByLabelText("Close panel"));
    publish(question(["session-1"]));
    expect(screen.queryByTestId("timed-access-panel")).toBeNull();
  });

  it("revokes an open access only after a confirmation", async () => {
    render(<Page />);
    fireEvent.click(await screen.findByTestId("timed-access-chip"));
    publish({ open: true, expiresAt: Date.now() + 3_600_000 });
    expect(screen.queryByText("Revoke access")).toBeNull();
    publish({
      open: true,
      canClose: true,
      expiresAt: Date.now() + 3_600_000,
    });
    const revoked = ["/timed-access/dev/close", { method: "POST" }] as const;
    fireEvent.click(screen.getByText("Revoke access"));
    expect(document.activeElement?.textContent).toBe("Keep it open");
    fireEvent.click(screen.getByText("Keep it open"));
    expect(fetch).not.toHaveBeenCalledWith(...revoked);
    fireEvent.click(screen.getByText("Revoke access"));
    await act(async () => {
      fireEvent.click(screen.getByText("Revoke access"));
    });
    expect(fetch).toHaveBeenCalledWith(...revoked);
  });

  it("writes the time left compactly", () => {
    expect(formatRemaining(3 * 3_600_000 + 5 * 60_000)).toBe("3 h 05");
    expect(formatRemaining(12.9 * 60_000)).toBe("12 min");
    expect(formatRemaining(44_100)).toBe("45 s");
  });
});
