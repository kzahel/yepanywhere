// @vitest-environment jsdom

import type { DeviceInfo } from "@yep-anywhere/shared";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "../../api/client";
import { useEmulators } from "../useEmulators";

vi.mock("../../api/client", () => ({ api: { getDevices: vi.fn() } }));

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it("stops polling when unmounted during a poll", async () => {
  const getDevices = vi.mocked(api.getDevices).mockResolvedValue([]);
  const { unmount } = renderHook(() => useEmulators(1000));
  await act(() => vi.advanceTimersByTimeAsync(0));

  let answer!: (devices: DeviceInfo[]) => void;
  getDevices.mockReturnValueOnce(
    new Promise<DeviceInfo[]>((resolve) => {
      answer = resolve;
    }),
  );
  await act(() => vi.advanceTimersByTimeAsync(1000));
  expect(getDevices).toHaveBeenCalledTimes(2);

  unmount();
  answer([]);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(getDevices).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
});
