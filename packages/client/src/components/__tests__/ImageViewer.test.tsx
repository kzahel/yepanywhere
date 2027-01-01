import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import { ImageViewer } from "../ImageViewer";

const MB = 1024 * 1024;
const PROGRESS = { loaded: 4.2 * MB, total: 18.6 * MB };

function renderViewer(props: Partial<ComponentProps<typeof ImageViewer>>) {
  return render(
    <I18nProvider>
      <ImageViewer fileName="plot.png" {...props} />
    </I18nProvider>,
  );
}

afterEach(cleanup);

describe("ImageViewer download progress", () => {
  it("fills an empty stage with the transfer and repeats it in the status", () => {
    renderViewer({ downloadProgress: PROGRESS, loadingFileName: "plot.png" });
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe(
      "23",
    );
    expect(screen.getByRole("status").textContent).toBe(
      "Loading plot.png (4.2 / 18.6 MB · 23%)",
    );
  });

  it("keeps the displayed image while the next file downloads", () => {
    renderViewer({
      downloadProgress: PROGRESS,
      loadingFileName: "video.mp4",
      navigation: {
        count: 4,
        current: 1,
        onNext: vi.fn(),
        onPrevious: vi.fn(),
      },
      url: "blob:plot",
    });
    expect(screen.getByRole("img", { name: "plot.png" })).toBeTruthy();
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(
      screen.getByText("1 of 4 · Loading video.mp4 (4.2 / 18.6 MB · 23%)"),
    ).toBeTruthy();
  });

  it("leaves the stage to callers that track no transfer", () => {
    renderViewer({ loadingFileName: "plot.png" });
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(screen.getByRole("status").textContent).toBe("Loading image…");
  });
});

describe("ImageViewer download", () => {
  it("links to the image unless the caller handles the download", () => {
    renderViewer({ url: "blob:plot" });
    expect(
      screen
        .getByRole("link", { name: "Download plot.png" })
        .getAttribute("href"),
    ).toBe("blob:plot");
    cleanup();

    const onDownload = vi.fn();
    renderViewer({ onDownload, url: "blob:plot" });
    expect(screen.queryByRole("link")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Download plot.png" }));
    expect(onDownload).toHaveBeenCalledTimes(1);
  });
});
