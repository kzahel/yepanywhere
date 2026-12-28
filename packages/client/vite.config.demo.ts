/**
 * Vite config for the static interactive demo (yepanywhere.com/demo/).
 *
 * A separate bundle from the hosted /remote/ client: demo.html mounts the
 * real client routes over the in-browser demo transport and its fixture.
 * Build with `--base /demo/`; nothing here is shared with dist-remote or the
 * Astro site's output.
 */

import { execSync } from "node:child_process";
import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { warningFreeBuildLogger } from "./vite-build-policy";
import { cspPlugin, shouldInlineClientAsset } from "./vite-plugin-csp";

function getGitVersion(): string {
  try {
    return execSync(
      "git describe --tags --always --match 'v[0-9]*.[0-9]*.[0-9]*'",
      { encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] },
    )
      .trim()
      .replace(/^v(?=\d)/, "");
  } catch {
    return "dev";
  }
}

const demoDevPort = process.env.DEMO_PORT
  ? Number.parseInt(process.env.DEMO_PORT, 10)
  : 3404;

export default defineConfig(({ command }) => ({
  cacheDir: `node_modules/.vite-demo-${demoDevPort}`,
  clearScreen: false,
  customLogger:
    command === "build" ? warningFreeBuildLogger("Demo client") : undefined,
  // The demo reads no build-time shell variables.
  envPrefix: ["VITE_DEMO_"],
  // Assets are imported explicitly; the hosted client's public files (service
  // worker, manifest) do not belong to the demo.
  publicDir: false,
  plugins: [react(), cspPlugin({ isDemo: true })],
  resolve: {
    alias: {
      crypto: resolve(__dirname, "src/lib/connection/browserCrypto.ts"),
    },
    conditions: ["source"],
  },
  define: {
    // Hosted-client paths: requests go through the source transport and no
    // service worker registers. DemoApp mounts neither the first-run wizard
    // nor the CLI update prompt, so neither needs a switch here.
    "import.meta.env.VITE_IS_REMOTE_CLIENT": JSON.stringify(true),
    // demo-main.tsx uses HashRouter; raw hrefs must keep the route after #/.
    "import.meta.env.VITE_HASH_ROUTING": JSON.stringify(true),
    __APP_VERSION__: JSON.stringify(getGitVersion()),
    __EXTENSION_DEV_BUILD_ID__: JSON.stringify(""),
    __EXTENSION_DEV_WORKER_HASH__: JSON.stringify(""),
  },
  build: {
    assetsInlineLimit: shouldInlineClientAsset,
    outDir: "dist-demo",
    emptyOutDir: true,
    sourcemap: true,
    // Mermaid's lazily imported chunks sit just under 700 kB, as in the other
    // client builds; none is part of the initial load.
    chunkSizeWarningLimit: 750,
    rollupOptions: {
      input: { demo: resolve(__dirname, "demo.html") },
      output: {
        manualChunks(id) {
          if (
            /[\\/]node_modules[\\/](?:react|react-dom|scheduler)[\\/]/.test(id)
          )
            return "react-runtime";
          if (/[\\/]node_modules[\\/]react-router(?:-dom)?[\\/]/.test(id))
            return "react-router";
          if (/[\\/]node_modules[\\/]katex[\\/]/.test(id)) return "katex";
          if (/[\\/]node_modules[\\/]zod[\\/]/.test(id)) return "zod";
          if (id.endsWith("/src/i18n/en.json")) return "i18n-en";
          // Queries import the summary store lazily; it needs its own chunk for
          // that import to stay lazy, as the hosted entry's graph gives it.
          if (id.endsWith("/src/lib/clientSummaryStore.ts"))
            return "client-summary";
          return undefined;
        },
      },
    },
  },
  server: {
    port: demoDevPort,
    strictPort: true,
    host: "127.0.0.1",
  },
}));
