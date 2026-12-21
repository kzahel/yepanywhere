// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import { InlineMediaRef } from "../InlineMediaRef";

afterEach(cleanup);

describe("InlineMediaRef", () => {
  it("keeps preview, open, path copy and context menu as separate actions", () => {
    const onOpen = vi.fn();
    const onToggle = vi.fn();
    const onContextMenu = vi.fn();
    const props = {
      label: "screenshot.png",
      mediaType: "image" as const,
      dimensions: "1000×1300",
      sizeLabel: "15 KB",
      copyPath: "screens/screenshot.png",
      onOpen,
      onToggle,
      onContextMenu,
    };
    const { rerender } = render(
      <I18nProvider>
        <InlineMediaRef {...props} />
      </I18nProvider>,
    );
    const toggle = screen.getByRole("button", { name: "Expand image preview" });
    expect(toggle.textContent).toBe("+");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);
    expect(onToggle).toHaveBeenCalledOnce();
    expect(onOpen).not.toHaveBeenCalled();
    const file = screen.getByRole("button", { name: "screenshot.png" });
    fireEvent.click(file);
    fireEvent.contextMenu(file);
    expect(onOpen).toHaveBeenCalledOnce();
    expect(onContextMenu).toHaveBeenCalledOnce();
    expect(screen.getByText("(image)")).toBeTruthy();
    expect(screen.getByText("1000×1300")).toBeTruthy();
    expect(screen.getByText("15 KB")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy path" })).toBeTruthy();
    rerender(
      <I18nProvider>
        <InlineMediaRef {...props} expanded />
      </I18nProvider>,
    );
    expect(
      screen.getByRole("button", { name: "Collapse image preview" })
        .textContent,
    ).toBe("−");
  });

  it("shows rejected video as unavailable without offering preview or open", () => {
    render(
      <I18nProvider>
        <InlineMediaRef
          label="clip.mp4"
          mediaType="video"
          unavailableReason="Capture rejected"
          onToggle={vi.fn()}
          onOpen={vi.fn()}
        />
      </I18nProvider>,
    );
    expect(screen.getByText("clip.mp4")).toBeTruthy();
    expect(screen.getByText("(video)")).toBeTruthy();
    expect(screen.getByTitle("Capture rejected")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });
});
