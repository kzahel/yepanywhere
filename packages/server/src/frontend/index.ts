/**
 * Frontend serving module.
 *
 * This module provides both development and production modes:
 * - Development: Proxy to Vite dev server (with HMR support)
 * - Production: Serve static files from the built client
 */
export {
  createFrontendProxy,
  attachUnifiedUpgradeHandler,
  type FrontendProxy,
} from "./proxy.js";
export { createStaticRoutes } from "./static.js";
