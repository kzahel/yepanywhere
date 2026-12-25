import { useCallback } from "react";
import type { ToolbarBrowserDebugControl } from "../components/ComposerToolbarBrowserDebug";
import type { useOptionalToastContext } from "../contexts/ToastContext";
import type { useI18n } from "../i18n";
import { BROWSER_DEBUG_LEASE_TTL_MS } from "../lib/browserDebugLease";
import { writeClipboardTextLater } from "../lib/clipboard";
import type { useBrowserDebugLease } from "./useBrowserDebugLease";

type ToolbarTranslate = ReturnType<typeof useI18n>["t"];
type BrowserDebugLease = ReturnType<typeof useBrowserDebugLease>;
type ShowToast = NonNullable<
  ReturnType<typeof useOptionalToastContext>
>["showToast"];

function describeBrowserDebugLease(
  t: ToolbarTranslate,
  browserDebugLease: BrowserDebugLease,
  browserDebugActive: boolean,
) {
  const browserDebugRemainingFraction = browserDebugLease.expiresAtMs
    ? Math.max(
        0,
        Math.min(
          1,
          (browserDebugLease.expiresAtMs - Date.now()) /
            BROWSER_DEBUG_LEASE_TTL_MS,
        ),
      )
    : 0;
  const browserDebugPerformanceLabel =
    browserDebugActive && browserDebugLease.performanceSummary
      ? t("toolbarBrowserDebugPerformanceCompact", {
          delay: Math.round(
            browserDebugLease.performanceSummary.recentMaxDelayMs,
          ),
          tasks: browserDebugLease.performanceSummary.recentLongTaskCount,
        })
      : null;
  const browserDebugTitle = browserDebugActive
    ? [
        t("toolbarBrowserDebugDisable", {
          expiry: new Date(
            browserDebugLease.expiresAtMs ?? Date.now(),
          ).toLocaleTimeString(),
        }),
        browserDebugLease.performanceSummary
          ? t("toolbarBrowserDebugPerformanceTitle", {
              seconds: Math.max(
                1,
                Math.round(
                  browserDebugLease.performanceSummary.recentWindowMs / 1_000,
                ),
              ),
              delay: Math.round(
                browserDebugLease.performanceSummary.recentMaxDelayMs,
              ),
              tasks: browserDebugLease.performanceSummary.recentLongTaskCount,
              frameGaps:
                browserDebugLease.performanceSummary.recentFrameGapCount,
              keystrokes:
                browserDebugLease.performanceSummary
                  .recentDelayedKeystrokeCount,
            })
          : null,
      ]
        .filter(Boolean)
        .join("\n")
    : t("toolbarBrowserDebugEnable");
  return {
    browserDebugRemainingFraction,
    browserDebugPerformanceLabel,
    browserDebugTitle,
  };
}

export function useToolbarBrowserDebugControl({
  t,
  browserDebugLease,
  sessionId,
  showToast,
}: {
  t: ToolbarTranslate;
  browserDebugLease: BrowserDebugLease;
  sessionId: string | undefined;
  showToast: ShowToast | undefined;
}): ToolbarBrowserDebugControl | null {
  const browserDebugActive = browserDebugLease.phase === "active";
  const {
    browserDebugRemainingFraction,
    browserDebugPerformanceLabel,
    browserDebugTitle,
  } = describeBrowserDebugLease(t, browserDebugLease, browserDebugActive);
  const toggleBrowserDebug = useCallback(() => {
    if (browserDebugActive) {
      void browserDebugLease.disable();
      return;
    }
    if (!sessionId) return;
    const prompt = browserDebugLease.enable(sessionId);
    const copy = writeClipboardTextLater(prompt);
    void Promise.all([prompt, copy])
      .then(([, copied]) => {
        showToast?.(
          copied
            ? t("browserDebugCopiedBanner")
            : t("browserDebugClipboardFailed"),
          "error",
        );
      })
      .catch((error) => {
        showToast?.(
          t("browserDebugEnableFailed", {
            error: error instanceof Error ? error.message : String(error),
          }),
          "error",
        );
      });
  }, [browserDebugActive, browserDebugLease, sessionId, showToast, t]);
  const reactivateBrowserDebug = useCallback(() => {
    void browserDebugLease.reactivate().catch((error) => {
      showToast?.(
        t("browserDebugReactivateFailed", {
          error: error instanceof Error ? error.message : String(error),
        }),
        "error",
      );
    });
  }, [browserDebugLease, showToast, t]);
  const reloadWithBrowserDebug = useCallback(() => {
    if (!browserDebugActive) return;
    try {
      const reloadUrl = browserDebugLease.prepareFrontendReload(
        window.location.href,
        String(Date.now()),
      );
      window.location.replace(reloadUrl);
    } catch (error) {
      showToast?.(
        t("browserDebugReloadFailed", {
          error: error instanceof Error ? error.message : String(error),
        }),
        "error",
      );
    }
  }, [browserDebugActive, browserDebugLease, showToast, t]);

  return sessionId
    ? {
        active: browserDebugActive,
        connected: browserDebugLease.connected,
        enabling: browserDebugLease.phase === "enabling",
        remainingFraction: browserDebugRemainingFraction,
        performanceLabel: browserDebugPerformanceLabel,
        title: browserDebugTitle,
        onToggle: toggleBrowserDebug,
        onReactivate: reactivateBrowserDebug,
        onReload: reloadWithBrowserDebug,
      }
    : null;
}
