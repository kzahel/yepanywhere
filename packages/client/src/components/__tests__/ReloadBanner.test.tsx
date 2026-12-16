// @vitest-environment jsdom

import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import { ReloadBanner, ReloadBannerStack } from "../ReloadBanner";
import styles from "../ReloadBanner.module.css";
import bannerStyles from "../ui/Banner.module.css";

function rect(
  left: number,
  top: number,
  width: number,
  height: number,
): DOMRect {
  return {
    bottom: top + height,
    height,
    left,
    right: left + width,
    top,
    width,
    x: left,
    y: top,
    toJSON: () => ({}),
  };
}

function renderBanner(props: Partial<Parameters<typeof ReloadBanner>[0]> = {}) {
  return render(
    <I18nProvider>
      <ReloadBanner
        target="backend"
        onReload={vi.fn()}
        onDismiss={vi.fn()}
        {...props}
      />
    </I18nProvider>,
  );
}

describe("ReloadBanner", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reloads and consumes the notice in one action", async () => {
    const onReload = vi.fn(async () => true);
    const onDismiss = vi.fn();
    renderBanner({
      unsafeToRestart: true,
      interruptibleSessionCount: 1,
      manualRestartNotice: { components: ["wrapper"], ownership: "wrapper" },
      onReload,
      onDismiss,
    });

    expect(screen.getByRole("status").textContent).toContain(
      "Dev wrapper changed. Restart manually.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Reload Now" }));

    expect(onReload).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(onDismiss).toHaveBeenCalledTimes(1));
  });

  it("disables the reload button until the backend acknowledges or rejects it", async () => {
    let resolveReload!: (accepted: boolean) => void;
    const reply = new Promise<boolean>((resolve) => {
      resolveReload = resolve;
    });
    const onReload = vi.fn(() => reply);
    const onDismiss = vi.fn();
    renderBanner({ onReload, onDismiss });
    const button = screen.getByRole<HTMLButtonElement>("button", {
      name: "Reload Server",
    });
    fireEvent.click(button);
    expect(button.disabled).toBe(true);
    expect(button.getAttribute("aria-busy")).toBe("true");
    fireEvent.click(button);
    expect(onReload).toHaveBeenCalledTimes(1);

    await act(async () => resolveReload(false));
    expect(button.disabled).toBe(false);
    expect(onDismiss).not.toHaveBeenCalled();
  });

  it("displays install instructions and disables backend reload during drift", () => {
    const onReload = vi.fn();
    renderBanner({ onReload, reloadBlocked: true });

    const button = screen.getByRole<HTMLButtonElement>("button", {
      name: "Reload Server",
    });
    expect(button.disabled).toBe(true);
    expect(screen.getByText(/Run pnpm install.*pnpm setup:core/)).toBeTruthy();
    fireEvent.click(button);
    expect(onReload).not.toHaveBeenCalled();
  });

  it("keeps the notice on rejection and displays the wrapper's error and hint", async () => {
    const onDismiss = vi.fn();
    const onReload = vi.fn(async () => false);
    const view = renderBanner({ onDismiss, onReload });
    fireEvent.click(screen.getByRole("button", { name: "Reload Server" }));
    await waitFor(() => expect(onReload).toHaveBeenCalledTimes(1));
    view.rerender(
      <I18nProvider>
        <ReloadBanner
          target="backend"
          onDismiss={onDismiss}
          onReload={onReload}
          reloadFailure={{
            ok: false,
            code: "backend-preflight-failed",
            error: "Cannot resolve SDK export.",
            hint: "Fix the backend source, then reload.",
          }}
        />
      </I18nProvider>,
    );
    expect(screen.getByRole("status").textContent).toContain(
      "Cannot resolve SDK export. Fix the backend source, then reload.",
    );
    expect(onDismiss).not.toHaveBeenCalled();
  });

  it("schedules a safe reload and consumes the notice", () => {
    const onRestartWhenSafe = vi.fn();
    const onDismiss = vi.fn();
    renderBanner({
      manualRestartNotice: {
        components: ["provider-host"],
        ownership: "external",
      },
      unsafeToRestart: true,
      interruptibleSessionCount: 1,
      onRestartWhenSafe,
      onDismiss,
    });

    fireEvent.click(screen.getByRole("button", { name: "Reload When Safe" }));

    expect(onRestartWhenSafe).toHaveBeenCalledTimes(1);
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("offers reload when safe for backend reloads", () => {
    const onRestartWhenSafe = vi.fn();
    const onDismiss = vi.fn();
    renderBanner({
      unsafeToRestart: true,
      interruptibleSessionCount: 2,
      onRestartWhenSafe,
      onDismiss,
    });

    fireEvent.click(screen.getByRole("button", { name: "Reload When Safe" }));

    expect(onRestartWhenSafe).toHaveBeenCalledTimes(1);
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(screen.getByTitle(/2 active sessions/).textContent).toContain(
      "2 active",
    );
  });

  it("reloads immediately for safe backend reloads", async () => {
    const onReload = vi.fn(async () => true);
    const onDismiss = vi.fn();
    renderBanner({
      onRestartWhenSafe: vi.fn(),
      onReload,
      onDismiss,
    });

    fireEvent.click(screen.getByRole("button", { name: "Reload Server" }));

    expect(onReload).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(onDismiss).toHaveBeenCalledTimes(1));
    expect(
      screen.queryByRole("button", { name: "Reload When Safe" }),
    ).toBeNull();
  });

  it("shows scheduled drain status and cancel action", () => {
    const onCancelSafeRestart = vi.fn();
    const onDismiss = vi.fn();
    renderBanner({
      onRestartWhenSafe: vi.fn(),
      onCancelSafeRestart,
      onDismiss,
      safeRestartState: {
        status: "scheduled",
        blockers: [
          { type: "active-sessions", count: 1 },
          { type: "session-queue", count: 2 },
        ],
        canRestartNow: false,
        scheduledAt: "2026-06-30T00:00:00.000Z",
        updatedAt: "2026-06-30T00:00:00.000Z",
      },
    });

    const status = screen.getByTitle(
      "Restart scheduled - waiting for 1 active session and 2 queued messages",
    );
    expect(status.textContent).toContain("1 active, 2 queued");
    expect(
      screen.getByText(
        "Restart scheduled - waiting for 1 active session and 2 queued messages",
      ),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Cancel Restart" }));

    expect(onCancelSafeRestart).toHaveBeenCalledTimes(1);
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("shows preserved recovered queue status for scheduled restart", () => {
    renderBanner({
      onRestartWhenSafe: vi.fn(),
      safeRestartState: {
        status: "scheduled",
        blockers: [{ type: "active-sessions", count: 1 }],
        preserved: [{ type: "recovered-session-queue", count: 2 }],
        canRestartNow: false,
        scheduledAt: "2026-06-30T00:00:00.000Z",
        updatedAt: "2026-06-30T00:00:00.000Z",
      },
    });

    expect(
      screen.getByText(/2 recovered patient queued messages preserved/),
    ).toBeTruthy();
  });

  it("omits backend guidance and safe reload on a frontend banner", () => {
    renderBanner({
      target: "frontend",
      manualRestartNotice: { components: ["wrapper"], ownership: "wrapper" },
      onRestartWhenSafe: vi.fn(),
    });

    expect(
      screen.queryByRole("button", { name: "Reload When Safe" }),
    ).toBeNull();
    expect(screen.queryByText(/Restart manually/)).toBeNull();
  });

  it("uses a compact message and a clear dismiss control", () => {
    const onDismiss = vi.fn();
    renderBanner({ onDismiss });

    expect(screen.getByText("Server changed")).toBeTruthy();
    expect(screen.queryByText(/Restart manually/)).toBeNull();
    // A safe reload is the plain warning.
    expect(
      screen.getByRole("status").className.includes(bannerStyles.warning!),
    ).toBe(true);
    const dismiss = screen.getByRole("button", { name: "Dismiss" });
    expect(dismiss.textContent).toBe("×");

    fireEvent.click(dismiss);

    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("keeps the global selection and geometry hooks beside module classes", () => {
    render(
      <I18nProvider>
        <ReloadBannerStack>
          <ReloadBanner
            target="backend"
            onReload={vi.fn()}
            onDismiss={vi.fn()}
            onRestartWhenSafe={vi.fn()}
            unsafeToRestart
            interruptibleSessionCount={1}
          />
        </ReloadBannerStack>
      </I18nProvider>,
    );

    // `reload-banner` is named by the global transcript-selection rule and
    // the transcript artifact smoke script; `reload-banner-stack` is the
    // geometry hook the placement effect measures.
    const banner = screen.getByRole("status");
    expect(banner.hasAttribute("data-reload-banner")).toBe(true);
    expect(banner.className).toContain(styles.banner);
    // An unsafe backend restart reads as an error, not the plain warning.
    expect(banner.className.includes(bannerStyles.error!)).toBe(true);
    expect(banner.className.includes(bannerStyles.warning!)).toBe(false);

    const stack = document.querySelector("[data-reload-banner-stack]");
    expect(stack?.className).toContain(styles.stack);

    // The rest of the vocabulary now lives only in the module.
    for (const retired of [
      "reload-banner-warning",
      "reload-banner-content",
      "reload-banner-button",
    ]) {
      expect(document.getElementsByClassName(retired)).toHaveLength(0);
    }
  });

  it("skips empty-stack geometry and positions a later notice", async () => {
    vi.spyOn(window, "innerWidth", "get").mockReturnValue(1280);
    vi.spyOn(window, "innerHeight", "get").mockReturnValue(1080);
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      callback(0);
      return 1;
    });
    const geometry = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        if (this.hasAttribute("data-reload-banner-stack"))
          return rect(814, 1014, 454, 54);
        if (this.hasAttribute("data-session-input"))
          return rect(278, 918, 1002, 162);
        if (this.tagName === "BUTTON") return rect(1080, 1032, 100, 36);
        return rect(0, 0, 0, 0);
      });
    const view = (notice: boolean) => (
      <>
        <footer data-session-input>
          <button type="button">Composer action</button>
        </footer>
        <ReloadBannerStack avoidSessionComposer>
          {notice && <div>Reload notice</div>}
        </ReloadBannerStack>
      </>
    );
    const { rerender, unmount } = render(view(false));
    document.querySelector<HTMLElement>("[data-session-input]")!.style.height =
      "162px";
    await Promise.resolve();
    fireEvent(window, new Event("resize"));
    expect(geometry).not.toHaveBeenCalled();

    rerender(view(true));
    fireEvent(window, new Event("resize"));
    expect(
      document
        .querySelector<HTMLElement>("[data-reload-banner-stack]")
        ?.style.getPropertyValue("--reload-banner-stack-lift"),
    ).toBe("158px");
    unmount();
  });

  it("reserves space on mobile only while the expanded notice is showing", () => {
    vi.spyOn(window, "innerWidth", "get").mockReturnValue(375);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
      rect(8, 8, 359, 82),
    );
    const viewportStyle = document.documentElement.style;
    const view = (expanded: boolean) => (
      <ReloadBannerStack reserveMobileSpace={expanded}>
        <div>Reload notice</div>
      </ReloadBannerStack>
    );
    const { rerender } = render(view(true));
    expect(viewportStyle.getPropertyValue("--reload-banner-mobile-inset")).toBe(
      "98px",
    );
    rerender(view(false));
    expect(viewportStyle.getPropertyValue("--reload-banner-mobile-inset")).toBe(
      "",
    );
  });

  it("lifts above a session composer when the corner would cover a control", () => {
    vi.spyOn(window, "innerWidth", "get").mockReturnValue(1280);
    vi.spyOn(window, "innerHeight", "get").mockReturnValue(1080);
    const geometry = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        if (this.hasAttribute("data-reload-banner-stack")) {
          return rect(814, 1014, 454, 54);
        }
        if (this.hasAttribute("data-session-input")) {
          return rect(278, 918, 1002, 162);
        }
        if (this.tagName === "BUTTON") {
          return rect(1080, 1032, 100, 36);
        }
        return rect(0, 0, 0, 0);
      });

    const { unmount } = render(
      <>
        <footer data-session-input>
          <button type="button">Composer action</button>
        </footer>
        <ReloadBannerStack avoidSessionComposer>
          <div>Reload notice</div>
        </ReloadBannerStack>
      </>,
    );

    const stack = document.querySelector<HTMLElement>(
      "[data-reload-banner-stack]",
    );
    expect(stack?.style.getPropertyValue("--reload-banner-stack-lift")).toBe(
      "158px",
    );

    unmount();
    geometry.mockRestore();
  });
});
