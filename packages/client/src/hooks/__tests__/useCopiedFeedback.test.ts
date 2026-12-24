import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { COPIED_FEEDBACK_MS, useCopiedFeedback } from "../useCopiedFeedback";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

it("keeps a repeated copy's feedback for its whole period", () => {
  const { result } = renderHook(() => useCopiedFeedback());
  act(() => result.current[1]());
  act(() => void vi.advanceTimersByTime(COPIED_FEEDBACK_MS - 10));
  act(() => result.current[1]());
  act(() => void vi.advanceTimersByTime(COPIED_FEEDBACK_MS - 10));
  expect(result.current[0]).toBe(true);
  act(() => void vi.advanceTimersByTime(10));
  expect(result.current[0]).toBe(false);
});
