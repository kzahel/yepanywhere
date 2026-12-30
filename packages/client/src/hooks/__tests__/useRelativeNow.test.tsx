// @vitest-environment jsdom

import { act, cleanup, render, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TemplateCreationProgress } from "../../components/TemplateCreationProgress";
import { I18nProvider } from "../../i18n";
import { useSecondNow } from "../useRelativeNow";

const START = Date.parse("2026-01-01T00:00:00Z");

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(START);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("useSecondNow", () => {
  it("shares one timer that stops with its last subscriber", () => {
    const first = renderHook(() => useSecondNow());
    act(() => void vi.advanceTimersByTime(400));
    const second = renderHook(() => useSecondNow());
    expect(vi.getTimerCount()).toBe(1);

    act(() => void vi.advanceTimersByTime(600));
    expect(first.result.current).toBe(START + 1000);
    expect(second.result.current).toBe(START + 1000);

    first.unmount();
    expect(vi.getTimerCount()).toBe(1);
    second.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("holds no timer while disabled and reads the current time when resumed", () => {
    const rendered: number[] = [];
    const { rerender } = renderHook(
      ({ enabled }) => {
        rendered.push(useSecondNow(enabled));
      },
      { initialProps: { enabled: false } },
    );
    expect(vi.getTimerCount()).toBe(0);

    act(() => void vi.advanceTimersByTime(90_000));
    rendered.length = 0;
    rerender({ enabled: true });
    // The first frame must not show the time the clock last stopped.
    expect(rendered[0]).toBe(START + 90_000);
    expect(vi.getTimerCount()).toBe(1);
  });

  it("catches up when the reader returns to a throttled tab", () => {
    const { result } = renderHook(() => useSecondNow());
    vi.setSystemTime(START + 45_000);
    act(() => void window.dispatchEvent(new Event("focus")));
    expect(result.current).toBe(START + 45_000);
  });

  it("keeps the disabled snapshot stable if time crosses a period during render", () => {
    const { rerender } = renderHook(
      ({ tick }) => {
        // Advance wall time past the 1s period inside render, as happens when
        // a slow render crosses a second boundary between React's snapshot read
        // and its dev-mode getSnapshot stability check.
        vi.setSystemTime(START + 999 + tick * 2);
        return useSecondNow(false);
      },
      { initialProps: { tick: 0 } },
    );
    rerender({ tick: 1 });
    expect(vi.getTimerCount()).toBe(0);
  });
});

it("freezes a template's elapsed time once creation settles", () => {
  const view = render(<TemplateCreationProgress operation={null} />, {
    wrapper: I18nProvider,
  });
  const elapsed = () => view.container.querySelector("small")?.textContent;
  act(() => void vi.advanceTimersByTime(3000));
  const settled = elapsed();
  expect(settled).toContain("3");

  const failed = { phase: "failed", log: "" } as Parameters<
    typeof TemplateCreationProgress
  >[0]["operation"];
  view.rerender(<TemplateCreationProgress operation={failed} />);
  act(() => void vi.advanceTimersByTime(5000));
  expect(elapsed()).toBe(settled);
  expect(vi.getTimerCount()).toBe(0);
});
