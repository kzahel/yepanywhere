// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerSettings } from "../../../api/client";
import { useSettingsUndoBaseline } from "../SettingsUndoContext";
import { StorageSettings } from "../StorageSettings";

const { state, updateSettings } = vi.hoisted(() => ({
  state: {
    settings: {
      serviceWorkerEnabled: true,
      persistRemoteSessionsToDisk: false,
      projectDirectoryStorage: "app-data",
      toolResultMediaPreservation: "on-demand",
    } as ServerSettings,
  },
  updateSettings: vi.fn(),
}));

vi.mock("../../../hooks/useServerSettings", () => ({
  useServerSettings: () => ({
    settings: state.settings,
    isLoading: false,
    error: null,
    updateSettings,
  }),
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

describe("StorageSettings", () => {
  beforeEach(() => {
    state.settings = {
      serviceWorkerEnabled: true,
      persistRemoteSessionsToDisk: false,
      projectDirectoryStorage: "app-data",
      toolResultMediaPreservation: "on-demand",
    };
    vi.mocked(useSettingsUndoBaseline).mockClear();
    updateSettings.mockReset();
    updateSettings.mockResolvedValue(undefined);
  });

  afterEach(cleanup);

  it("shows the non-project, on-demand defaults and saves explicit opt-ins", () => {
    render(<StorageSettings />);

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

  it("keeps the media gallery off by default and saves the opt-in", () => {
    render(<StorageSettings />);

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
      mediaGallery: { enabled: true, backfill: "off", recentDays: 14 },
    });
  });

  it("offers recent backfill and a validated window only once enabled", () => {
    state.settings = {
      ...state.settings,
      mediaGallery: { enabled: true, backfill: "off", recentDays: 14 },
    };
    const { rerender } = render(<StorageSettings />);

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
      mediaGallery: { enabled: true, backfill: "recent", recentDays: 14 },
    });

    state.settings = {
      ...state.settings,
      mediaGallery: { enabled: true, backfill: "recent", recentDays: 14 },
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

    fireEvent.change(days, { target: { value: "30" } });
    fireEvent.blur(days);
    expect(updateSettings).toHaveBeenCalledWith({
      mediaGallery: { enabled: true, backfill: "recent", recentDays: 30 },
    });
  });

  it("restores the media gallery with the rest of the undo baseline", () => {
    state.settings = {
      ...state.settings,
      mediaGallery: { enabled: true, backfill: "recent", recentDays: 7 },
    };
    render(<StorageSettings />);

    const [snapshot, restore] = vi.mocked(useSettingsUndoBaseline).mock
      .lastCall as unknown as [
      { mediaGallery: unknown },
      (snapshot: unknown) => void,
    ];
    expect(snapshot.mediaGallery).toEqual({
      enabled: true,
      backfill: "recent",
      recentDays: 7,
    });
    restore(snapshot);
    expect(updateSettings).toHaveBeenCalledWith({
      projectDirectoryStorage: "app-data",
      toolResultMediaPreservation: "on-demand",
      mediaGallery: { enabled: true, backfill: "recent", recentDays: 7 },
    });
  });
});
