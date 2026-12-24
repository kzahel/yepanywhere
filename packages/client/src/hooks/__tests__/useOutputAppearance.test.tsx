import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UI_KEYS } from "../../lib/storageKeys";
import type { WebFontLoadResult } from "../../lib/webFontLoader";
import {
  OUTPUT_APPEARANCE_CHANGE_EVENT,
  useOutputAppearance,
} from "../useOutputAppearance";

const loader = vi.hoisted(() => ({
  cached: null as WebFontLoadResult | null,
  finish: (_result: WebFontLoadResult) => {},
}));

vi.mock("../../lib/webFontLoader", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/webFontLoader")>()),
  getCachedWebFontResult: () => loader.cached,
  ensureWebFontLoaded: () =>
    loader.cached
      ? Promise.resolve(loader.cached)
      : new Promise<WebFontLoadResult>((resolve) => {
          loader.finish = resolve;
        }),
}));

function result(status: WebFontLoadResult["status"]): WebFontLoadResult {
  return { status, family: "Test", axes: { opsz: null, wdth: null } };
}

describe("prose web font announcement", () => {
  const announced = vi.fn();

  beforeEach(() => {
    localStorage.setItem(UI_KEYS.outputProseFont, "webfont");
    loader.cached = null;
    announced.mockClear();
    window.addEventListener(OUTPUT_APPEARANCE_CHANGE_EVENT, announced);
  });

  afterEach(() => {
    cleanup();
    window.removeEventListener(OUTPUT_APPEARANCE_CHANGE_EVENT, announced);
    localStorage.clear();
    document.documentElement.removeAttribute("style");
  });

  it("announces the font once more when it has loaded", async () => {
    renderHook(() => useOutputAppearance());
    expect(announced).toHaveBeenCalledTimes(1);
    await act(async () => loader.finish(result("loaded")));
    expect(announced).toHaveBeenCalledTimes(2);
  });

  it("announces nothing more for a font that was already loaded", async () => {
    loader.cached = result("loaded");
    await act(async () => {
      renderHook(() => useOutputAppearance());
    });
    expect(announced).toHaveBeenCalledTimes(1);
  });

  it("announces nothing more for a font that failed to load", async () => {
    renderHook(() => useOutputAppearance());
    await act(async () => loader.finish(result("error")));
    expect(announced).toHaveBeenCalledTimes(1);
  });
});
