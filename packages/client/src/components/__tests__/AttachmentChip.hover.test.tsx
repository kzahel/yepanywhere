// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import { asClientSummarySourceKey } from "../../lib/clientSummaryStore";
import type { YaSourceRuntime } from "../../lib/sourceRuntimeTypes";
import { SourceRuntimeProvider } from "../../lib/sourceRuntimeReact";
import { FakeSourceTransport } from "../../lib/transport";
import { AttachmentChip, HOVER_PREVIEW_LINGER_MS } from "../AttachmentChip";

function createRuntime(
  transport = new FakeSourceTransport({
    capabilities: { sameOriginUrls: true },
  }),
): YaSourceRuntime {
  return {
    sourceKey: asClientSummarySourceKey("test:attachment-chip"),
    transport,
    api: {} as YaSourceRuntime["api"],
    summary: {} as YaSourceRuntime["summary"],
    sessionDetails: {} as YaSourceRuntime["sessionDetails"],
  };
}

function Wrapper({ children }: { children: ReactNode }) {
  return (
    <SourceRuntimeProvider runtime={createRuntime()}>
      <I18nProvider>{children}</I18nProvider>
    </SourceRuntimeProvider>
  );
}

describe("AttachmentChip hover preview", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("shows a full-size preview from the local object URL after linger", () => {
    render(
      <Wrapper>
        <AttachmentChip
          originalName="image.png"
          mimeType="image/png"
          sizeLabel="101 kb"
          imageWidth={759}
          imageHeight={668}
          previewUrl="blob:local-preview"
        />
      </Wrapper>,
    );

    fireEvent.mouseEnter(
      screen.getByRole("button", { name: "Open image.png" }),
    );
    expect(screen.queryByTestId("attachment-hover-preview")).toBeNull();

    act(() => {
      vi.advanceTimersByTime(HOVER_PREVIEW_LINGER_MS);
    });

    const preview = screen.getByTestId("attachment-hover-preview");
    expect(preview.querySelector("img")?.getAttribute("src")).toBe(
      "blob:local-preview",
    );
  });
});

describe("relayed AttachmentChip", () => {
  afterEach(() => {
    cleanup();
    Reflect.deleteProperty(URL, "createObjectURL");
    Reflect.deleteProperty(URL, "revokeObjectURL");
  });

  it("shows a thumbnail and loads the original only for the hover preview", async () => {
    Object.assign(URL, {
      createObjectURL: (blob: Blob) => `blob:${blob.type}`,
      revokeObjectURL: () => {},
    });
    const fetchBlob = vi.fn(
      async () => new Blob(["original"], { type: "image/png" }),
    );
    const fetchResponse = vi.fn(
      async (_path: string) =>
        new Response("webp", {
          headers: { "Content-Type": "image/webp", "X-Yep-Thumbnail": "1" },
        }),
    );
    const runtime = createRuntime(
      new FakeSourceTransport({ kind: "secure", fetchBlob, fetchResponse }),
    );
    render(
      <SourceRuntimeProvider runtime={runtime}>
        <I18nProvider>
          <AttachmentChip
            originalName="image.png"
            path="/tmp/outside/image.png"
            mimeType="image/png"
            sizeLabel="5 mb"
            imageWidth={2000}
            imageHeight={1000}
          />
        </I18nProvider>
      </SourceRuntimeProvider>,
    );
    const chip = screen.getByRole("button", { name: "Open image.png" });
    await waitFor(() =>
      expect(chip.querySelector("img")?.getAttribute("src")).toBe(
        "blob:image/webp",
      ),
    );
    expect(fetchResponse.mock.calls.map(([path]) => path)).toEqual([
      "/local-image?path=%2Ftmp%2Foutside%2Fimage.png&w=360",
    ]);
    expect(fetchBlob).not.toHaveBeenCalled();

    fireEvent.mouseEnter(chip);
    const preview = await screen.findByTestId("attachment-hover-preview");
    expect(preview.querySelector("img")?.getAttribute("src")).toBe(
      "blob:image/png",
    );
    expect(fetchBlob).toHaveBeenCalledExactlyOnceWith(
      "/local-image?path=%2Ftmp%2Foutside%2Fimage.png",
    );
    expect(chip.querySelector("img")?.getAttribute("src")).toBe(
      "blob:image/webp",
    );
  });
});
