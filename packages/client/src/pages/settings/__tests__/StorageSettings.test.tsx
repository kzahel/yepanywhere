// @vitest-environment jsdom

import { SERVER_CAPABILITIES } from "@yep-anywhere/shared";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerSettings } from "../../../api/serverSettingsClient";
import { useSettingsUndoBaseline } from "../SettingsUndoContext";
import { StorageSettings } from "../StorageSettings";

const {
  state,
  updateSettings,
  fetchMediaGalleryStatus,
  clearMediaGalleryCache,
  clearBrowserThumbCache,
  runtime,
} = vi.hoisted(() => ({
  state: {
    capabilities: [] as string[],
    settings: {
      serviceWorkerEnabled: true,
      persistRemoteSessionsToDisk: false,
      projectDirectoryStorage: "app-data",
      toolResultMediaPreservation: "on-demand",
    } as ServerSettings,
  },
  updateSettings: vi.fn(),
  fetchMediaGalleryStatus: vi.fn(),
  clearMediaGalleryCache: vi.fn(),
  clearBrowserThumbCache: vi.fn(),
  runtime: { sourceKey: "local", transport: {} },
}));

vi.mock("../../../api/mediaGalleryClient", () => ({
  fetchMediaGalleryStatus,
  clearMediaGalleryCache,
}));

vi.mock("../../../lib/mediaThumbCache", () => ({
  mediaThumbCache: { clear: clearBrowserThumbCache },
}));

vi.mock("../../../contexts/SourceRuntimeContext", () => ({
  useCurrentSourceRuntime: () => runtime,
}));

vi.mock("../../../hooks/useServerSettings", () => ({
  useServerSettings: () => ({
    settings: state.settings,
    isLoading: false,
    error: null,
    updateSettings,
  }),
}));

vi.mock("../../../hooks/useVersion", () => ({
  useVersion: () => ({ version: { capabilities: state.capabilities } }),
}));

vi.mock("../../../i18n", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

vi.mock("../SettingsPaneTitleContext", () => ({
  useSettingsPaneTitle: vi.fn(),
}));

vi.mock("../SettingsUndoContext", () => ({
  useSettingsUndoBaseline: vi.fn(),
}));

async function renderStorage() {
  const result = render(<StorageSettings />);
  await act(async () => {
    await Promise.resolve();
  });
  return result;
}

describe("StorageSettings", () => {
  beforeEach(() => {
    state.capabilities = [SERVER_CAPABILITIES.mediaGallery.name];
    state.settings = {
      serviceWorkerEnabled: true,
      persistRemoteSessionsToDisk: false,
      projectDirectoryStorage: "app-data",
      toolResultMediaPreservation: "on-demand",
    };
    vi.mocked(useSettingsUndoBaseline).mockClear();
    updateSettings.mockReset();
    updateSettings.mockResolvedValue(undefined);
    fetchMediaGalleryStatus.mockReset();
    fetchMediaGalleryStatus.mockResolvedValue({
      ffmpegAvailable: true,
      cache: {
        indexedItems: 12,
        thumbnailCount: 4,
        thumbnailBytes: 2048,
      },
    });
    clearMediaGalleryCache.mockReset();
    clearMediaGalleryCache.mockResolvedValue({
      clearedItems: 12,
      clearedThumbnails: 4,
      freedBytes: 2048,
    });
    clearBrowserThumbCache.mockReset();
    clearBrowserThumbCache.mockResolvedValue(undefined);
  });

  afterEach(cleanup);

  it("shows the non-project, on-demand defaults and saves explicit opt-ins", async () => {
    await renderStorage();

    const appDataChoice = screen.getByRole("radio", {
      name: "projectDataLocationAppData",
    });
    const onDemandChoice = screen.getByRole("radio", {
      name: "toolResultImagesOnDemand",
    });
    expect(appDataChoice.getAttribute("aria-checked")).toBe("true");
    expect(onDemandChoice.getAttribute("aria-checked")).toBe("true");
    expect(appDataChoice.textContent).toContain(
      "projectDataLocationAppDataDescription",
    );
    expect(onDemandChoice.textContent).toContain(
      "toolResultImagesOnDemandDescription",
    );

    fireEvent.click(
      screen.getByRole("radio", { name: "projectDataLocationProject" }),
    );
    fireEvent.click(
      screen.getByRole("radio", { name: "toolResultImagesPreserve" }),
    );

    expect(updateSettings).toHaveBeenNthCalledWith(1, {
      projectDirectoryStorage: "project",
    });
    expect(updateSettings).toHaveBeenNthCalledWith(2, {
      toolResultMediaPreservation: "preserve",
    });
  });

  it("keeps the media gallery off by default and saves the opt-in", async () => {
    await renderStorage();

    const toggle = screen.getByRole("switch", {
      name: "mediaGallerySettingTitle",
    }) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    expect(
      screen.queryByRole("radio", { name: "mediaGalleryBackfillOff" }),
    ).toBeNull();
    expect(
      screen.queryByRole("spinbutton", { name: "mediaGalleryRecentDaysTitle" }),
    ).toBeNull();

    fireEvent.click(toggle);
    expect(updateSettings).toHaveBeenCalledWith({
      mediaGallery: { enabled: true },
    });
  });

  it("omits the media gallery on a server without it, including from undo", () => {
    state.capabilities = [];
    render(<StorageSettings />);

    expect(
      screen.queryByRole("switch", { name: "mediaGallerySettingTitle" }),
    ).toBeNull();
    const [snapshot, restore] = vi.mocked(useSettingsUndoBaseline).mock
      .lastCall as unknown as [object, (snapshot: unknown) => void];
    expect(snapshot).not.toHaveProperty("mediaGallery");
    restore(snapshot);
    expect(updateSettings).toHaveBeenCalledWith({
      projectDirectoryStorage: "app-data",
      toolResultMediaPreservation: "on-demand",
    });
  });

  it("sends only the edited field and validates the recent window", async () => {
    state.settings = {
      ...state.settings,
      mediaGallery: {
        enabled: true,
        backfill: "off",
        recentDays: 14,
        videoThumbnails: false,
      },
    };
    const { rerender } = await renderStorage();

    const off = screen.getByRole("radio", { name: "mediaGalleryBackfillOff" });
    expect(off.getAttribute("aria-checked")).toBe("true");
    expect(off.textContent).toContain("storageChoiceDefault");
    expect(
      screen.queryByRole("spinbutton", { name: "mediaGalleryRecentDaysTitle" }),
    ).toBeNull();
    fireEvent.click(
      screen.getByRole("radio", { name: "mediaGalleryBackfillRecent" }),
    );
    expect(updateSettings).toHaveBeenLastCalledWith({
      mediaGallery: { backfill: "recent" },
    });

    state.settings = {
      ...state.settings,
      mediaGallery: {
        enabled: true,
        backfill: "recent",
        recentDays: 14,
        videoThumbnails: false,
      },
    };
    rerender(<StorageSettings />);
    const days = screen.getByRole("spinbutton", {
      name: "mediaGalleryRecentDaysTitle",
    }) as HTMLInputElement;
    expect(days.value).toBe("14");
    updateSettings.mockClear();

    for (const invalid of ["0", "91", "2.5", ""]) {
      fireEvent.change(days, { target: { value: invalid } });
      fireEvent.blur(days);
      expect(days.value).toBe("14");
    }
    expect(updateSettings).not.toHaveBeenCalled();

    // Enter commits once; the blur that follows sends nothing more.
    fireEvent.change(days, { target: { value: "30" } });
    fireEvent.keyDown(days, { key: "Enter" });
    fireEvent.blur(days);
    expect(updateSettings).toHaveBeenCalledTimes(1);
    expect(updateSettings).toHaveBeenCalledWith({
      mediaGallery: { recentDays: 30 },
    });
  });

  it("keeps the recent-window draft and its input through a settings refresh", async () => {
    state.settings = {
      ...state.settings,
      mediaGallery: {
        enabled: true,
        backfill: "recent",
        recentDays: 14,
        videoThumbnails: false,
      },
    };
    const { rerender } = await renderStorage();
    const days = screen.getByRole("spinbutton", {
      name: "mediaGalleryRecentDaysTitle",
    }) as HTMLInputElement;
    days.focus();
    fireEvent.change(days, { target: { value: "2" } });

    state.settings = {
      ...state.settings,
      toolResultMediaPreservation: "preserve",
      mediaGallery: {
        enabled: true,
        backfill: "recent",
        recentDays: 21,
        videoThumbnails: false,
      },
    };
    rerender(<StorageSettings />);
    const refreshed = screen.getByRole("spinbutton", {
      name: "mediaGalleryRecentDaysTitle",
    }) as HTMLInputElement;
    expect(refreshed).toBe(days);
    expect(document.activeElement).toBe(days);
    expect(days.value).toBe("2");

    fireEvent.change(days, { target: { value: "25" } });
    fireEvent.blur(days);
    expect(updateSettings).toHaveBeenCalledWith({
      mediaGallery: { recentDays: 25 },
    });

    // With no edit pending, a later refresh replaces the draft.
    state.settings = {
      ...state.settings,
      mediaGallery: {
        enabled: true,
        backfill: "recent",
        recentDays: 40,
        videoThumbnails: false,
      },
    };
    rerender(<StorageSettings />);
    expect(days.value).toBe("40");
  });

  it("restores the media gallery with the rest of the undo baseline", async () => {
    state.settings = {
      ...state.settings,
      mediaGallery: {
        enabled: true,
        backfill: "recent",
        recentDays: 7,
        videoThumbnails: true,
      },
    };
    await renderStorage();

    const [snapshot, restore] = vi.mocked(useSettingsUndoBaseline).mock
      .lastCall as unknown as [
      { mediaGallery: unknown },
      (snapshot: unknown) => void,
    ];
    expect(snapshot.mediaGallery).toEqual({
      enabled: true,
      backfill: "recent",
      recentDays: 7,
      videoThumbnails: true,
    });
    restore(snapshot);
    expect(updateSettings).toHaveBeenCalledWith({
      projectDirectoryStorage: "app-data",
      toolResultMediaPreservation: "on-demand",
      mediaGallery: {
        enabled: true,
        backfill: "recent",
        recentDays: 7,
        videoThumbnails: true,
      },
    });
  });

  it("gates video preview thumbnails on detected ffmpeg and clears server and browser caches", async () => {
    state.settings = {
      ...state.settings,
      mediaGallery: {
        enabled: true,
        backfill: "off",
        recentDays: 14,
        videoThumbnails: false,
      },
    };
    render(<StorageSettings />);

    const videoToggle = (await screen.findByRole("switch", {
      name: "mediaGalleryVideoThumbnailsTitle",
    })) as HTMLInputElement;
    expect(videoToggle.checked).toBe(false);
    expect(videoToggle.disabled).toBe(false);
    fireEvent.click(videoToggle);
    expect(updateSettings).toHaveBeenCalledWith({
      mediaGallery: { videoThumbnails: true },
    });

    const clearButton = screen.getByRole("button", {
      name: "mediaGalleryCacheClear",
    });
    fireEvent.click(clearButton);
    await waitFor(() =>
      expect(clearMediaGalleryCache).toHaveBeenCalledTimes(1),
    );
    expect(clearBrowserThumbCache).toHaveBeenCalledWith("local");
    expect(
      await screen.findByText("mediaGalleryCacheClearedSummary"),
    ).toBeTruthy();
  });

  it("disables enabling video previews when ffmpeg is missing and allows clearing cache while gallery is off", async () => {
    fetchMediaGalleryStatus.mockResolvedValue({
      ffmpegAvailable: false,
      cache: {
        indexedItems: 3,
        thumbnailCount: 1,
        thumbnailBytes: 512,
      },
    });
    state.settings = {
      ...state.settings,
      mediaGallery: {
        enabled: true,
        backfill: "off",
        recentDays: 14,
        videoThumbnails: false,
      },
    };
    const { rerender } = await renderStorage();
    const videoToggle = (await screen.findByRole("switch", {
      name: "mediaGalleryVideoThumbnailsTitle",
    })) as HTMLInputElement;
    expect(videoToggle.disabled).toBe(true);

    // Turning the gallery off hides video previews, but Clear media cache remains available.
    state.settings = {
      ...state.settings,
      mediaGallery: {
        enabled: false,
        backfill: "off",
        recentDays: 14,
        videoThumbnails: false,
      },
    };
    rerender(<StorageSettings />);
    expect(
      screen.queryByRole("switch", {
        name: "mediaGalleryVideoThumbnailsTitle",
      }),
    ).toBeNull();
    expect(
      screen.getByRole("button", { name: "mediaGalleryCacheClear" }),
    ).toBeTruthy();
  });
});
