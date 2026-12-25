import * as fs from "node:fs";
import { RESPONSE_ALREADY_SENT } from "@hono/node-server/utils/response";
import type { AppResult } from "./app-result.js";
import type { Config } from "./config.js";
import { type FrontendProxy, createStaticRoutes } from "./frontend/index.js";

/**
 * Serve stable (emergency) UI from /_stable/ path if available.
 * This bypasses HMR and serves pre-built assets directly.
 */
export function mountStableFrontend(
  app: AppResult["app"],
  config: Config,
): void {
  if (config.serveFrontend && fs.existsSync(config.stableDistPath)) {
    const stableRoutes = createStaticRoutes({
      distPath: config.stableDistPath,
      basePath: "/_stable",
    });
    app.route("/_stable", stableRoutes);
    console.log(
      `[Frontend] Stable UI available at /_stable/ from ${config.stableDistPath}`,
    );
  }
}

/** Mount the catch-all frontend. Call after every API route is mounted. */
export function mountFrontend(
  app: AppResult["app"],
  config: Config,
  frontendProxy: FrontendProxy | undefined,
  isProduction: boolean,
): void {
  // Add frontend proxy as the final catch-all (AFTER all API routes including uploads)
  if (frontendProxy) {
    const proxy = frontendProxy;
    app.all("*", (c) => {
      const { incoming, outgoing } = c.env;
      if (!incoming || !outgoing) {
        return c.text("Not found", 404);
      }
      proxy.web(incoming, outgoing);
      return RESPONSE_ALREADY_SENT;
    });
  }

  // Production: serve static files (must be added after API routes)
  if (config.serveFrontend && isProduction) {
    const distExists = fs.existsSync(config.clientDistPath);
    if (distExists) {
      const staticRoutes = createStaticRoutes({
        distPath: config.clientDistPath,
      });
      app.route("/", staticRoutes);
      console.log(
        `[Frontend] Serving static files from ${config.clientDistPath}`,
      );
    } else {
      console.warn(
        `[Frontend] Warning: dist not found at ${config.clientDistPath}. Run 'pnpm build' first.`,
      );
    }
  }
}
