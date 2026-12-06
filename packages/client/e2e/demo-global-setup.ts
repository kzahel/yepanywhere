import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { presentUiCaptures } from "./support/ui-capture.js";

/**
 * Builds the static demo (vite.config.demo.ts) into a private directory, so
 * the spec never depends on, or replaces, a workspace dist-demo. Set
 * YEP_DEMO_DIST to test an existing build instead (for example the one a
 * Pages deployment is about to publish).
 */
export default function demoGlobalSetup(): () => Promise<void> {
  let outDir: string | undefined;
  if (!process.env.YEP_DEMO_DIST) {
    const clientRoot = resolve(import.meta.dirname, "..");
    outDir = mkdtempSync(join(tmpdir(), "ya-demo-dist-"));
    execFileSync(
      process.execPath,
      [
        resolve(clientRoot, "node_modules/vite/bin/vite.js"),
        "build",
        "--config",
        "vite.config.demo.ts",
        "--base",
        "/demo/",
        "--outDir",
        outDir,
        "--emptyOutDir",
        "--logLevel",
        "error",
      ],
      { cwd: clientRoot, stdio: ["ignore", "ignore", "inherit"] },
    );
    process.env.YEP_DEMO_DIST = outDir;
  }
  return async () => {
    try {
      await presentUiCaptures();
    } finally {
      if (outDir) rmSync(outDir, { recursive: true, force: true });
    }
  };
}
