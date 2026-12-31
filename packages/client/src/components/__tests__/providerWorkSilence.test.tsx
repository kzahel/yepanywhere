import { act, cleanup, render, screen } from "@testing-library/react";
import type {
  ProviderWorkItem,
  SessionProviderPhase,
} from "@yep-anywhere/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import { COMMAND_SILENCE_WARNING_MS } from "../../lib/providerWorkSilence";
import { SessionProviderPhasePill } from "../SessionProviderPhase";

const NOW = Date.parse("2026-12-31T12:00:00.000Z");
const MINUTE = 60_000;
const iso = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();

const command = (fields: Partial<ProviderWorkItem>): ProviderWorkItem => ({
  id: "call-1",
  kind: "shell",
  label: "make",
  command: "make",
  startedAt: iso(-60 * MINUTE),
  source: "antigravity-acp-tool-call",
  ...fields,
});

function pill(work: ProviderWorkItem[], phase: SessionProviderPhase["phase"]) {
  render(
    <I18nProvider>
      <SessionProviderPhasePill providerPhase={{ phase, work }} />
    </I18nProvider>,
  );
  return () => document.querySelector("[data-provider-phase-pill]");
}

describe("silent command warning on the provider phase pill", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it.each(["waiting", "background"] as const)(
    "appears on the minute clock while a %s command stays quiet",
    (phase) => {
      const current = pill(
        [
          command({
            lastProgressAt: iso(-COMMAND_SILENCE_WARNING_MS + MINUTE / 2),
          }),
        ],
        phase,
      );
      expect(current()?.textContent).toBe("1h · make");
      act(() => vi.advanceTimersByTime(MINUTE));
      expect(current()?.textContent).toBe("10m no output · make");
      expect(current()?.className).toContain("warning");
    },
  );

  it("names the silent command ahead of one still printing", () => {
    pill(
      [
        command({ id: "a", label: "serve", lastProgressAt: iso(-MINUTE) }),
        command({ id: "b", label: "poll", lastProgressAt: iso(-600 * MINUTE) }),
      ],
      "background",
    );
    expect(screen.getByText("10h no output · 2 tasks · poll")).toBeTruthy();
  });

  it("does not call a command silent when its output is unknown", () => {
    const current = pill(
      [command({ notificationTimeoutSeconds: null })],
      "waiting",
    );
    expect(current()?.textContent).toBe("1h · make");
    expect(current()?.className).not.toContain("warning");
  });
});
