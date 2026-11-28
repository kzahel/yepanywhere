/**
 * Production HTML boot shell, non-render-blocking entry CSS, and inline
 * single-shot stale-entrypoint recovery.
 *
 * Runs only during `vite build` (never in `vite dev`, keeping HMR untouched)
 * and only on `index.html` and `remote.html` (never `design.html` or
 * `play.html`). Must be registered before `cspPlugin()` so the production CSP
 * SHA-256 hashes the inlined recovery script automatically.
 */

import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { buildSync } from "esbuild";
import type { Plugin } from "vite";

const SOURCE = resolve(__dirname, "preboot/boot-recovery.js");
const ENTRY_DOCUMENT = /(?:^|\/)(?:index|remote)\.html$/;
const ROOT_ELEMENT = '<div id="root"></div>';

const BOOT_STYLE =
  "@keyframes ya-boot-fade{to{opacity:1}}" +
  "@keyframes ya-boot-spin{to{transform:rotate(360deg)}}" +
  "#yep-boot-shell{display:flex;flex-direction:column;align-items:center;" +
  "justify-content:center;gap:12px;min-height:100dvh;padding:24px;" +
  "box-sizing:border-box;color:#d4d4d8;font:14px/1.4 system-ui,-apple-system,sans-serif;" +
  "opacity:0;animation:ya-boot-fade .2s ease .3s forwards}" +
  "html[data-theme=light] #yep-boot-shell{color:#3f3f46}" +
  "@media (prefers-color-scheme:light){html[data-theme=auto] #yep-boot-shell{color:#3f3f46}}" +
  "#yep-boot-shell [data-ya-boot-spinner]{width:22px;height:22px;border-radius:50%;" +
  "border:2px solid currentColor;border-top-color:transparent;opacity:.65;" +
  "animation:ya-boot-spin .85s linear infinite}" +
  "@media (prefers-reduced-motion:reduce){#yep-boot-shell{animation:none;opacity:1}" +
  "#yep-boot-shell [data-ya-boot-spinner]{animation:none;opacity:.45}}" +
  "#yep-boot-recovery{display:flex;align-items:center;justify-content:center;" +
  "min-height:100dvh;padding:20px;box-sizing:border-box;" +
  "font:15px/1.5 system-ui,-apple-system,sans-serif;color:#e4e4e7}" +
  "html[data-theme=light] #yep-boot-recovery{color:#18181b}" +
  "@media (prefers-color-scheme:light){html[data-theme=auto] #yep-boot-recovery{color:#18181b}}" +
  "#yep-boot-recovery [data-ya-boot-card]{max-width:420px;width:100%;padding:24px;" +
  "border-radius:12px;background:rgba(127,127,127,.12);" +
  "border:1px solid rgba(127,127,127,.28);box-sizing:border-box}" +
  "#yep-boot-recovery h1{margin:0 0 10px;font-size:19px;font-weight:600}" +
  "#yep-boot-recovery p{margin:0 0 18px;font-size:14px;opacity:.85}" +
  "#yep-boot-recovery button[data-ya-boot-reload]{padding:10px 18px;border:none;" +
  "border-radius:8px;background:#d97757;color:#fff;font:500 14px/1 system-ui,-apple-system,sans-serif;" +
  "cursor:pointer}" +
  "#yep-preboot-composer button[data-ya-boot-reload]{margin-left:6px;padding:3px 10px;" +
  "border:1px solid currentColor;border-radius:6px;background:transparent;color:inherit;" +
  "font:inherit;cursor:pointer;opacity:1}" +
  "[data-ya-boot-noscript]{display:flex;align-items:center;justify-content:center;" +
  "min-height:100dvh;padding:24px;box-sizing:border-box;text-align:center;" +
  "font:15px/1.5 system-ui,-apple-system,sans-serif;color:#e4e4e7}" +
  "html[data-theme=light] [data-ya-boot-noscript]{color:#18181b}" +
  "@media (prefers-color-scheme:light){html[data-theme=auto] [data-ya-boot-noscript]{color:#18181b}}";

const BOOT_SHELL_MARKUP =
  '<div id="root"><div id="yep-boot-shell" role="status" aria-live="polite">' +
  '<div data-ya-boot-spinner aria-hidden="true"></div>' +
  "<span data-ya-boot-label>Loading…</span>" +
  "</div>" +
  "<noscript><style>#yep-boot-shell{display:none!important}</style>" +
  "<div data-ya-boot-noscript>JavaScript is required to run Yep Anywhere.</div>" +
  "</noscript></div>";

function buildBootRecoveryScript(): string {
  return buildSync({
    entryPoints: [SOURCE],
    bundle: true,
    write: false,
    format: "iife",
    minify: true,
  }).outputFiles[0]!.text.trim();
}

export function transformBuiltEntryHtml(
  html: string,
  inlineScript: string,
): string {
  // Tag generated entry module scripts so capture-phase error handling only
  // treats the entry module (and its static graph) as a fatal boot error.
  let transformed = html.replace(
    /<script\b([^>]*\btype\s*=\s*["']module["'][^>]*\bsrc\s*=\s*["'][^"']+["'][^>]*)>/gi,
    (match, attrs: string) =>
      /\bdata-ya-entry\b/i.test(attrs)
        ? match
        : `<script data-ya-entry${attrs}>`,
  );

  // Convert Vite's emitted entry stylesheets to non-render-blocking preload +
  // media="print" links promoted to media="all" by boot-recovery.js on load,
  // preserving <noscript> fallback and preventing CSS stalls from hiding
  // #yep-boot-shell or #yep-preboot-composer.
  const styleRefs: string[] = [];
  transformed = transformed.replace(
    /<link\b([^>]*\brel\s*=\s*["']stylesheet["'][^>]*)\/?>/gi,
    (match, attrs: string) => {
      if (/\bdata-ya-app-css\b/i.test(attrs)) return match;
      const hrefMatch = attrs.match(/\bhref\s*=\s*["']([^"']+)["']/i);
      if (!hrefMatch?.[1]) return match;
      const href = hrefMatch[1];
      styleRefs.push(href);
      const crossorigin = /\bcrossorigin\b/i.test(attrs) ? " crossorigin" : "";
      return (
        `<link rel="preload" as="style"${crossorigin} href="${href}" />` +
        `<link rel="stylesheet" media="print" data-ya-app-css${crossorigin} href="${href}" />` +
        `<noscript><link rel="stylesheet"${crossorigin} href="${href}" /></noscript>`
      );
    },
  );

  // Derive a deterministic shell build identity from entry asset references so
  // sw.js can verify recovery-capable app shells and reject non-app pages.
  const entryRefs = [
    ...styleRefs,
    ...Array.from(
      transformed.matchAll(
        /<script\b[^>]*\bdata-ya-entry\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi,
      ),
      (m) => m[1] ?? "",
    ),
  ];
  const shellBuildId = createHash("sha256")
    .update(entryRefs.join("|") || "ya-shell")
    .digest("hex")
    .slice(0, 16);

  const headInjection =
    `    <meta name="ya-app-shell" content="${shellBuildId}" />\n` +
    `    <meta name="ya-app-css-count" content="${styleRefs.length}" />\n` +
    `    <style>${BOOT_STYLE}</style>\n` +
    `    <script>\n${inlineScript}\n    </script>\n`;

  // Inject before the first Vite asset tag (module script, preload, or
  // stylesheet) so the watchdog starts before any external asset can block.
  const firstAssetTag = transformed.match(
    /\n?[ \t]*<(?:script\b[^>]*\bdata-ya-entry\b|link\b[^>]*\brel\s*=\s*["'](?:preload|modulepreload|stylesheet)["'])/i,
  );
  if (firstAssetTag?.index !== undefined) {
    transformed =
      transformed.slice(0, firstAssetTag.index) +
      `\n${headInjection}` +
      transformed.slice(firstAssetTag.index);
  } else if (transformed.includes("</head>")) {
    transformed = transformed.replace("</head>", `${headInjection}  </head>`);
  }

  if (transformed.includes(ROOT_ELEMENT)) {
    transformed = transformed.replace(ROOT_ELEMENT, BOOT_SHELL_MARKUP);
  }

  return transformed;
}

export function bootRecoveryPlugin(): Plugin {
  let isBuild = false;
  let cachedScript: string | null = null;

  return {
    name: "vite-plugin-boot-recovery",

    configResolved(config) {
      isBuild = config.command === "build";
    },

    transformIndexHtml: {
      order: "post",
      handler(html, context) {
        if (!isBuild) return html;
        if (!ENTRY_DOCUMENT.test(context.filename ?? context.path ?? "")) {
          return html;
        }
        cachedScript ??= buildBootRecoveryScript();
        return transformBuiltEntryHtml(html, cachedScript);
      },
    },
  };
}
