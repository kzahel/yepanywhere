// @vitest-environment node

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { transformBuiltEntryHtml } from "../../vite-plugin-boot-recovery";
import { cspPlugin } from "../../vite-plugin-csp";

describe("vite-plugin-boot-recovery", () => {
  const sampleHtml = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <style>html { background: #2f2f2f; }</style>
    <script>document.documentElement.setAttribute('data-theme', 'dark');</script>
    <script type="module" crossorigin src="/assets/main-Abc123.js"></script>
    <link rel="modulepreload" crossorigin href="/assets/react-runtime-Def456.js">
    <link rel="stylesheet" crossorigin href="/assets/main-Ghi789.css">
  </head>
  <body>
    <div id="root"></div>
    <script>window.__preboot=1;</script>
  </body>
</html>`;

  it("injects app-shell meta, head-first watchdog, non-blocking CSS, boot shell, and CSP hashes", () => {
    const watchdog = "window.__yaBoot={};";
    const transformed = transformBuiltEntryHtml(sampleHtml, watchdog);

    expect(transformed).toMatch(
      /<meta name="ya-app-shell" content="[0-9a-f]{16}" \/>/,
    );
    expect(transformed).toContain(
      '<meta name="ya-app-css-count" content="1" />',
    );
    expect(transformed).toContain(
      "<noscript><style>#yep-boot-shell{display:none!important}</style>",
    );
    expect(transformed).toContain(
      '<script data-ya-entry type="module" crossorigin src="/assets/main-Abc123.js">',
    );
    expect(transformed).toContain(
      '<link rel="preload" as="style" crossorigin href="/assets/main-Ghi789.css" />',
    );
    expect(transformed).toContain(
      '<link rel="stylesheet" media="print" data-ya-app-css crossorigin href="/assets/main-Ghi789.css" />',
    );
    expect(transformed).toContain(
      '<noscript><link rel="stylesheet" crossorigin href="/assets/main-Ghi789.css" /></noscript>',
    );
    expect(transformed).toContain('<div id="yep-boot-shell"');
    // Watchdog script must appear BEFORE the entry module and stylesheets.
    const watchdogIdx = transformed.indexOf(watchdog);
    const cssIdx = transformed.indexOf("data-ya-app-css");
    const entryIdx = transformed.indexOf("data-ya-entry");
    expect(watchdogIdx).toBeGreaterThan(-1);
    expect(watchdogIdx).toBeLessThan(cssIdx);
    expect(watchdogIdx).toBeLessThan(entryIdx);

    // CSP plugin in production mode hashes all three inline scripts (theme, watchdog, preboot).
    const plugin = cspPlugin({ isRemote: true });
    const hook = plugin.transformIndexHtml;
    const handler =
      typeof hook === "function"
        ? hook
        : hook && "handler" in hook
          ? hook.handler
          : hook!.transform;
    const withCsp = handler.call({} as never, transformed, {
      filename: "remote.html",
      path: "/remote.html",
    } as never) as string;
    const cspMatch = withCsp.match(/script-src ([^;"]+)/);
    expect(cspMatch?.[1]).toBeTruthy();
    const hashes = cspMatch![1]!.match(/'sha256-[^']+'/g) ?? [];
    expect(hashes).toHaveLength(3);
  });

  it("contains no inline event handler attributes in preboot/boot-recovery.js", () => {
    const source = readFileSync(
      resolve(__dirname, "../../preboot/boot-recovery.js"),
      "utf8",
    );
    expect(source).not.toMatch(/\bonclick\s*=/i);
    expect(source).not.toMatch(/\bonload\s*=/i);
    expect(source).not.toMatch(/\bonerror\s*=/i);
  });
});
