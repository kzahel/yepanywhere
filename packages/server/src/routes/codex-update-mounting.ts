import type { HttpBindings } from "@hono/node-server";
import type { Hono } from "hono";
import { CodexUpdateChecker } from "../services/CodexUpdateChecker.js";
import type { ServerSettingsService } from "../services/ServerSettingsService.js";
import { createCodexUpdateRoutes } from "./codex-updates.js";

/** The AppOptions values Codex updates read. */
interface CodexUpdateMountOptions {
  codexCliPath?: string;
  serverSettingsService?: ServerSettingsService;
}

/**
 * Mounts the Codex CLI update routes and, when the operator chose automatic
 * updates, starts one in the background.
 */
export function mountCodexUpdateRoutes(
  app: Hono<{ Bindings: HttpBindings }>,
  options: CodexUpdateMountOptions,
): void {
  // Codex CLI update checker
  const codexUpdateChecker = new CodexUpdateChecker({
    codexCliPath: options.codexCliPath,
  });
  app.route(
    "/api/codex/updates",
    createCodexUpdateRoutes({ codexUpdateChecker }),
  );
  if (
    options.serverSettingsService?.getSetting("codexUpdatePolicy") === "auto"
  ) {
    void (async () => {
      try {
        const status = await codexUpdateChecker.getStatus();
        if (status.updateAvailable && status.updateMethod !== "manual") {
          const result = await codexUpdateChecker.install();
          if (result.success) {
            console.log(
              `[codex-update] Auto-updated to ${result.status.installed ?? "?"}`,
            );
          } else if (result.retryable) {
            console.info(
              `[codex-update] Auto-update deferred: ${result.error ?? "provider active"}`,
            );
          } else {
            console.warn(
              `[codex-update] Auto-update failed: ${result.error ?? "unknown"}`,
            );
          }
        }
      } catch (err) {
        console.warn("[codex-update] Auto-update threw:", err);
      }
    })();
  }
}
