// @vitest-environment jsdom

import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  __resetDeveloperModeForTest,
  useDeveloperMode,
} from "../../../hooks/useDeveloperMode";
import { debugLog } from "../debugLog";

beforeEach(() => {
  __resetDeveloperModeForTest();
  vi.stubEnv("DEV", false);
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it("is silent in production until a diagnostics setting is enabled", () => {
  const { result } = renderHook(() => useDeveloperMode());
  debugLog("[SecureConnection] quiet");
  expect(console.log).not.toHaveBeenCalled();

  act(() => result.current.setRemoteLogCollectionEnabled(true));
  debugLog("[SecureConnection] Closed:", 1006);
  expect(console.log).toHaveBeenLastCalledWith(
    "[SecureConnection] Closed:",
    1006,
  );

  act(() => {
    result.current.setRemoteLogCollectionEnabled(false);
    result.current.setRelayDebugEnabled(true);
  });
  debugLog("[ConnectionManager] connected");
  expect(console.log).toHaveBeenLastCalledWith("[ConnectionManager] connected");

  act(() => result.current.setRelayDebugEnabled(false));
  debugLog("[ConnectionManager] quiet");
  expect(console.log).toHaveBeenCalledTimes(2);
});
