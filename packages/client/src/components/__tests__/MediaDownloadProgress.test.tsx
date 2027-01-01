import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { I18nProvider } from "../../i18n";
import {
  formatMediaBytes,
  formatMediaProgressLabel,
  formatMediaProgressSummary,
} from "../../lib/mediaDownloadProgress";
import {
  MediaDownloadProgress,
  type MediaDownloadProgressData,
} from "../MediaDownloadProgress";

const MB = 1024 * 1024;

function renderProgress(progress: MediaDownloadProgressData | null) {
  render(
    <I18nProvider>
      <MediaDownloadProgress label="Loading clip.mp4…" progress={progress} />
    </I18nProvider>,
  );
  return screen.getByRole("progressbar", { name: "Loading clip.mp4…" });
}

afterEach(cleanup);

describe("media progress formatting", () => {
  it("scales units and keeps both sides of a transfer in the total's unit", () => {
    expect(formatMediaBytes(512)).toBe("512 B");
    expect(formatMediaBytes(300 * 1024)).toBe("300 KB");
    expect(formatMediaBytes(4.2 * MB)).toBe("4.2 MB");
    expect(
      formatMediaProgressLabel({ loaded: 4.2 * MB, total: 18.6 * MB }),
    ).toBe("4.2 / 18.6 MB (23%)");
    expect(
      formatMediaProgressLabel({ loaded: 100 * 1024, total: 18.6 * MB }),
    ).toBe("0.1 / 18.6 MB (1%)");
    expect(formatMediaProgressLabel({ loaded: 4.2 * MB, total: null })).toBe(
      "4.2 MB",
    );
  });

  it("summarizes only once there is something to report", () => {
    expect(formatMediaProgressSummary(null)).toBeNull();
    expect(formatMediaProgressSummary({ loaded: 0, total: null })).toBeNull();
    expect(
      formatMediaProgressSummary({ loaded: 4.2 * MB, total: 18.6 * MB }),
    ).toBe("4.2 / 18.6 MB · 23%");
  });
});

describe("MediaDownloadProgress", () => {
  it("reports a percentage when the total is known, capped at 100", () => {
    const bar = renderProgress({ loaded: 4.2 * MB, total: 18.6 * MB });
    expect(bar.getAttribute("aria-valuenow")).toBe("23");
    expect(screen.getByText("4.2 / 18.6 MB (23%)")).toBeTruthy();
    cleanup();
    expect(
      renderProgress({ loaded: 3 * MB, total: 2 * MB }).getAttribute(
        "aria-valuenow",
      ),
    ).toBe("100");
  });

  it("is indeterminate without a total or before the first byte", () => {
    const bar = renderProgress({ loaded: 4.2 * MB, total: null });
    expect(bar.hasAttribute("aria-valuenow")).toBe(false);
    expect(screen.getByText("4.2 MB")).toBeTruthy();
    cleanup();
    expect(renderProgress(null).hasAttribute("aria-valuenow")).toBe(false);
  });
});
