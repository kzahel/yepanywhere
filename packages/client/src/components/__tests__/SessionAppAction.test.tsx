import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import { SessionAppAction } from "../SessionRightPane";

afterEach(() => {
  cleanup();
});

function makePane(
  apps: Array<{
    announcementId: string;
    label: string;
    url: string;
    sourceUrl: string;
    artifactToken?: string;
  }>,
  overrides: Record<string, unknown> = {},
) {
  return {
    apps,
    enabled: true,
    expanded: false,
    selected: undefined,
    select: vi.fn(() => true),
    close: vi.fn(),
    dismiss: vi.fn(),
    dismissAll: vi.fn(),
    ...overrides,
  } as unknown as Parameters<typeof SessionAppAction>[0]["pane"];
}

describe("SessionAppAction", () => {
  it("opens a right-click menu to dismiss the current artifact or all apps", () => {
    const pane = makePane([
      {
        announcementId: "m1:http://artifacts.localhost:3400/a/t1/old.html",
        label: "old.html",
        url: "http://artifacts.localhost:3400/a/t1/old.html",
        sourceUrl: "http://artifacts.localhost:3400/a/t1/old.html",
        artifactToken: "t1",
      },
      {
        announcementId: "m2:http://artifacts.localhost:3400/a/t2/talk.html",
        label: "talk.html",
        url: "http://artifacts.localhost:3400/a/t2/talk.html",
        sourceUrl: "http://artifacts.localhost:3400/a/t2/talk.html",
        artifactToken: "t2",
      },
    ]);

    render(
      <I18nProvider>
        <SessionAppAction pane={pane} />
      </I18nProvider>,
    );

    const button = screen.getByRole("button", { name: "App" });
    fireEvent.contextMenu(button);

    fireEvent.click(
      screen.getByRole("menuitem", { name: "Dismiss talk.html" }),
    );
    expect(pane.dismiss).toHaveBeenCalledWith(
      "m2:http://artifacts.localhost:3400/a/t2/talk.html",
    );

    fireEvent.contextMenu(button);
    fireEvent.click(screen.getByRole("menuitem", { name: "Dismiss all apps" }));
    expect(pane.dismissAll).toHaveBeenCalledTimes(1);
  });
});
