import { act, cleanup, render } from "@testing-library/react";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OUTPUT_APPEARANCE_CHANGE_EVENT } from "../../../hooks/useOutputAppearance";
import { I18nProvider } from "../../../i18n";
import { ToolCallRow } from "../ToolCallRow";
import { useDeferredPreviewTypographyMetrics } from "../toolRowPreviewMetrics";

vi.mock("../../../contexts/SchemaValidationContext", () => ({
  useSchemaValidationContext: () => ({ enabled: false }),
}));

const PROBE_CHARS = 62;

let charWidthPx = 7;
let measurements = 0;
let renders = 0;
const seen = new Set<object>();

function Consumer() {
  const metrics = useDeferredPreviewTypographyMetrics();
  renders += 1;
  seen.add(metrics);
  return <i>{metrics.averageCharWidthPx}</i>;
}

function Consumers({ count }: { count: number }) {
  return Array.from({ length: count }, (_, index) => <Consumer key={index} />);
}

function changeAppearance() {
  act(() => {
    window.dispatchEvent(new Event(OUTPUT_APPEARANCE_CHANGE_EVENT));
  });
}

/** Pixel-ratio queries with a listener; each matches until the ratio moves. */
const watchedQueries = new Map<string, Set<() => void>>();

function changePixelRatio(ratio: number) {
  const fired = [
    ...(watchedQueries.get(`(resolution: ${window.devicePixelRatio}dppx)`) ??
      []),
  ];
  vi.stubGlobal("devicePixelRatio", ratio);
  act(() => {
    for (const listener of fired) listener();
  });
}

function listenerCount() {
  return [...watchedQueries.values()].reduce((sum, { size }) => sum + size, 0);
}

beforeEach(() => {
  charWidthPx = 7;
  measurements = 0;
  renders = 0;
  seen.clear();
  watchedQueries.clear();
  vi.stubGlobal("devicePixelRatio", 1);
  vi.stubGlobal("matchMedia", (query: string) => {
    const listeners = watchedQueries.get(query) ?? new Set();
    watchedQueries.set(query, listeners);
    return {
      matches: true,
      addEventListener: (_: string, listener: () => void) =>
        listeners.add(listener),
      removeEventListener: (_: string, listener: () => void) =>
        listeners.delete(listener),
    };
  });
  const original = Element.prototype.getBoundingClientRect;
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
    function (this: Element) {
      if (this.textContent?.length !== PROBE_CHARS) return original.call(this);
      measurements += 1;
      return new DOMRect(0, 0, charWidthPx * PROBE_CHARS, 18);
    },
  );
});

afterEach(() => {
  cleanup();
  document.documentElement.removeAttribute("style");
  Reflect.deleteProperty(document, "fonts");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("shared preview typography metrics", () => {
  it("measures once for many mounting tool rows", () => {
    const rows = (count: number) => (
      <I18nProvider>
        {Array.from({ length: count }, (_, index) => (
          <ToolCallRow
            key={index}
            id={`tool-${index}`}
            toolName="Bash"
            toolInput={{ command: "true" }}
            toolResult={{ content: `output ${index}`, isError: false }}
            status="complete"
          />
        ))}
      </I18nProvider>
    );
    const { container, rerender } = render(rows(100));
    expect(container.textContent).toContain("output 99");
    expect(measurements).toBe(1);

    rerender(rows(120));
    expect(container.textContent).toContain("output 119");
    expect(measurements).toBe(1);
  });

  it("re-measures once per change and renders only for new values", () => {
    const { container } = render(<Consumers count={100} />);
    expect([measurements, renders, seen.size]).toEqual([1, 100, 1]);

    changeAppearance();
    changePixelRatio(2);
    expect([measurements, renders, seen.size]).toEqual([3, 100, 1]);

    charWidthPx = 9;
    changeAppearance();
    expect([measurements, renders, seen.size]).toEqual([4, 200, 2]);
    expect(container.textContent).toBe("9".repeat(100));

    // The query is re-armed for the ratio the page moved to.
    charWidthPx = 8;
    changePixelRatio(1.5);
    expect([measurements, renders, seen.size]).toEqual([5, 300, 3]);
    expect(container.textContent).toBe("8".repeat(100));
    expect(listenerCount()).toBe(1);
  });

  it("measures again once the font the probe asked for has loaded", async () => {
    let load = () => {};
    const fonts = {
      size: 1,
      status: "loading",
      ready: new Promise<void>((resolve) => {
        load = resolve;
      }),
    };
    Object.defineProperty(document, "fonts", {
      configurable: true,
      value: fonts,
    });
    const { container } = render(<Consumers count={3} />);
    expect(container.textContent).toBe("777");

    charWidthPx = 6;
    await act(async () => load());
    // `status` is still "loading": the settled promise must not be reused.
    expect(container.textContent).toBe("666");
    expect(measurements).toBe(2);
  });

  it("notices a change made while nothing was subscribed", () => {
    // A server-style render reads the defaults and leaves nothing behind.
    expect(renderToString(<Consumer />)).toBe("<i>7.5</i>");
    expect(measurements).toBe(0);

    function ChangesBeforeEffects() {
      document.documentElement.style.setProperty(
        "--output-prose-font-size",
        "20px",
      );
      charWidthPx = 10;
      return null;
    }
    const { container } = render(
      <>
        <Consumers count={3} />
        <ChangesBeforeEffects />
      </>,
    );
    expect(container.textContent).toBe("101010");
    expect(measurements).toBe(2);
  });

  it("stops watching with the last row and measures afresh for the next", () => {
    const added = vi.spyOn(window, "addEventListener");
    const removed = vi.spyOn(window, "removeEventListener");
    const appearanceCalls = (spy: typeof added | typeof removed) =>
      spy.mock.calls.filter(
        ([type]) => String(type) === OUTPUT_APPEARANCE_CHANGE_EVENT,
      ).length;

    const { rerender, unmount } = render(<Consumers count={100} />);
    rerender(<Consumers count={1} />);
    expect([appearanceCalls(added), appearanceCalls(removed)]).toEqual([1, 0]);
    expect(listenerCount()).toBe(1);

    unmount();
    expect([appearanceCalls(added), appearanceCalls(removed)]).toEqual([1, 1]);
    expect(listenerCount()).toBe(0);
    changeAppearance();
    expect(measurements).toBe(1);

    charWidthPx = 12;
    const next = render(<Consumers count={2} />);
    expect(next.container.textContent).toBe("1212");
    expect(measurements).toBe(2);
  });
});
