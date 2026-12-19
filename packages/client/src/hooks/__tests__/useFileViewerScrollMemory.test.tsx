import { fireEvent, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useFileViewerScrollMemory } from "../useFileViewerScrollMemory";

let layoutChanged: () => void;

beforeEach(() => {
  layoutChanged = () => {};
  vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => {
    run(0);
    return 1;
  });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        layoutChanged = callback;
      }
      observe() {}
      disconnect() {
        layoutChanged = () => {};
      }
    },
  );
});

afterEach(() => vi.unstubAllGlobals());

/** A body that clamps its offset to `limit`, as a scroll container does. */
function createBody(limit: number) {
  const body = document.createElement("div");
  let top = 0;
  const layout = { limit };
  Object.defineProperty(body, "scrollTop", {
    get: () => top,
    set: (value: number) => {
      top = Math.min(value, layout.limit);
    },
  });
  return { body, layout };
}

function restoreAt(limit: number) {
  const { body, layout } = createBody(limit);
  const save = vi.fn();
  const memory = { initialTop: 3952, save };
  renderHook(() => useFileViewerScrollMemory(memory, body, "content"));
  return { body, layout, save };
}

it("finishes a restore that was out of reach until the layout settled", () => {
  // The toolbar wraps after content renders, shortening the body by one row.
  const { body, layout, save } = restoreAt(3920);
  expect(body.scrollTop).toBe(3920);
  fireEvent.scroll(body);
  expect(save).not.toHaveBeenCalled();

  layout.limit = 3952;
  layoutChanged();
  expect(body.scrollTop).toBe(3952);
  body.scrollTop = 100;
  layoutChanged();
  expect(body.scrollTop).toBe(100);
  fireEvent.scroll(body);
  expect(save).toHaveBeenLastCalledWith(100);
});

it("gives up an unfinished restore once the reader acts", () => {
  const { body, layout, save } = restoreAt(3920);
  fireEvent.wheel(window);
  layout.limit = 3952;
  layoutChanged();
  expect(body.scrollTop).toBe(3920);
  fireEvent.scroll(body);
  expect(save).toHaveBeenLastCalledWith(3920);
});
