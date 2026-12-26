import {
  normalizeTexForKatex,
  paperKatexMacros,
  resolveLinkedReference,
} from "@yep-anywhere/shared";
import katex from "katex";

const SCRIPTLESS_PREVIEW_CSP = [
  "default-src 'none'",
  "script-src 'none'",
  "connect-src 'none'",
  "object-src 'none'",
  "frame-src 'none'",
  "worker-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  "img-src data: blob:",
  "media-src data: blob:",
  "font-src data: blob:",
  "style-src 'unsafe-inline'",
].join("; ");

/**
 * The scriptless preview is same-origin so the trusted viewer can search it,
 * and never also `allow-scripts`: the pair would hand the previewed HTML YA's
 * origin. SCRIPTLESS_PREVIEW_CSP denies scripts as well.
 */
export const SCRIPTLESS_PREVIEW_SANDBOX = "allow-same-origin";

/**
 * Put a client-owned CSP ahead of untrusted HTML so iframe srcdoc previews
 * cannot inherit network or application authority from the trusted YA
 * document. The iframe's sandbox must still withhold scripts; it grants only
 * `allow-same-origin`, so the viewer can search the preview
 * (SCRIPTLESS_PREVIEW_SANDBOX).
 *
 * The policy goes first in the file's own head, so the file keeps its
 * `<html>`/`<body>` attributes and head order. DOMParser builds an inert
 * document: nothing runs or loads while the wrapper rewrites it.
 */
export function createScriptlessHtmlPreviewDocument(
  html: string,
  documentPath?: string | null,
): string {
  return prepareScriptlessHtmlPreview(html, documentPath).srcDoc;
}

export function prepareScriptlessHtmlPreview(
  html: string,
  /** The previewed file's absolute path; its relative links resolve here. */
  documentPath?: string | null,
) {
  const parsed = new DOMParser().parseFromString(html, "text/html");
  // Embedded JSON and templates do not run.
  const hasScripts = Array.from(parsed.scripts).some((script) => {
    const type = script.type.trim().toLowerCase();
    return (
      !type ||
      type === "module" ||
      /^(?:application|text)\/(?:x-)?(?:java|ecma)script$/.test(type)
    );
  });
  inlineDataStylesheets(parsed);
  typesetPandocMath(parsed);
  resolveLinksForSrcdoc(parsed, documentPath ?? null);
  const policy = parsed.createElement("meta");
  policy.setAttribute("http-equiv", "Content-Security-Policy");
  policy.setAttribute("content", SCRIPTLESS_PREVIEW_CSP);
  const referrer = parsed.createElement("meta");
  referrer.setAttribute("name", "referrer");
  referrer.setAttribute("content", "no-referrer");
  const charset = parsed.createElement("meta");
  charset.setAttribute("charset", "utf-8");
  parsed.head.prepend(charset, policy, referrer);
  return {
    srcDoc: `<!doctype html>${parsed.documentElement.outerHTML}`,
    hasScripts,
  };
}

/**
 * Self-contained exports (Quarto/Pandoc `embed-resources`) carry their
 * stylesheets as `<link rel="stylesheet" href="data:text/css,...">`. A srcdoc
 * frame inherits the YA app's `style-src 'self' 'unsafe-inline'`, which
 * refuses data: stylesheets, so the page rendered unstyled. The same CSS as an
 * inline `<style>` is admitted by both policies and grants nothing an inline
 * style in the file could not already do. A link that is not a decodable
 * data: CSS URL is left as written, for the policy to refuse.
 */
function inlineDataStylesheets(parsed: Document): void {
  for (const link of parsed.querySelectorAll("link[rel][href]")) {
    const rel = link.getAttribute("rel")!.toLowerCase().split(/\s+/);
    if (!rel.includes("stylesheet") || rel.includes("alternate")) continue;
    const css = decodeCssDataUrl(link.getAttribute("href")!.trim());
    if (css === null) continue;
    const style = parsed.createElement("style");
    const media = link.getAttribute("media");
    if (media) style.setAttribute("media", media);
    // Serialization writes style text raw; keep it from closing the element.
    style.textContent = css.replace(/<\/(style)/gi, "<\\/$1");
    link.replaceWith(style);
  }
}

function decodeCssDataUrl(href: string): string | null {
  const match = /^data:([^,]*),(.*)$/is.exec(href);
  if (!match) return null;
  const params = match[1]!.split(";").map((part) => part.trim().toLowerCase());
  const mimeType = params[0] ?? "";
  if (mimeType !== "" && mimeType !== "text/css") return null;
  const payload = match[2]!;
  try {
    const bytes = params.includes("base64")
      ? Uint8Array.from(atob(payload), (character) => character.charCodeAt(0))
      : new TextEncoder().encode(decodeURIComponent(payload));
    return new TextDecoder().decode(bytes);
  } catch {
    // Malformed percent or base64 encoding: leave the link for CSP to refuse.
    return null;
  }
}

/**
 * Pandoc-family exports (Quarto included) leave TeX in
 * `<span class="math inline|display">` for a page script (MathJax, KaTeX) to
 * typeset, so the scriptless frame showed raw `\(…\)` source. YA's own KaTeX
 * typesets it here instead, as MathML: the browser draws that natively, while
 * KaTeX's HTML output would need its stylesheet and webfonts, which the
 * preview CSP refuses from YA's origin. `trust: false` keeps TeX commands from
 * emitting links or images. One macro table per document, as for Markdown,
 * so a `\gdef` persists across the document's formulas only.
 */
function typesetPandocMath(parsed: Document): void {
  const macros = paperKatexMacros();
  for (const span of parsed.querySelectorAll(
    "span.math.inline, span.math.display",
  )) {
    const displayMode = span.classList.contains("display");
    const tex = stripPandocMathDelimiters(span.textContent ?? "", displayMode);
    try {
      span.innerHTML = katex.renderToString(normalizeTexForKatex(tex), {
        displayMode,
        macros,
        output: "mathml",
        strict: "ignore",
        throwOnError: true,
        trust: false,
      });
    } catch {
      // Unrenderable TeX (often an author macro): keep the authored source.
    }
  }
}

/** Pandoc's MathJax/KaTeX writers wrap the TeX; its plain writer does not. */
function stripPandocMathDelimiters(text: string, displayMode: boolean): string {
  const trimmed = text.trim();
  const [open, close] = displayMode ? ["\\[", "\\]"] : ["\\(", "\\)"];
  return trimmed.startsWith(open) && trimmed.endsWith(close)
    ? trimmed.slice(open.length, -close.length)
    : trimmed;
}

/**
 * A srcdoc document resolves URLs against the embedding YA page, so a
 * `#section` link would navigate the frame to the YA route instead of
 * scrolling, and `notes.pdf` would load `/…/sessions/notes.pdf`, a YA route
 * the scriptless frame shows blank. A `<base>` cannot fix either: the frame
 * inherits the app's `base-uri` policy, which refuses `about:srcdoc` and any
 * file location. Addressing the fragment on `about:srcdoc` itself keeps it a
 * same-document scroll. A relative link names a file beside the previewed
 * one, resolved as a linked-site walk resolves it; it becomes a local-file
 * resource link, which the owning viewer opens (ArtifactPreview's
 * `onLocalResourceLink`). Root-relative links name no file for a lone
 * document and are left alone.
 */
function resolveLinksForSrcdoc(
  parsed: Document,
  documentPath: string | null,
): void {
  for (const anchor of parsed.querySelectorAll("a[href], area[href]")) {
    const href = anchor.getAttribute("href")!.trim();
    if (href.startsWith("#")) {
      anchor.setAttribute("href", `about:srcdoc${href}`);
      continue;
    }
    if (!documentPath || href.startsWith("/")) continue;
    const target = resolveLinkedReference(documentPath, documentPath, href);
    if (!target) continue;
    anchor.setAttribute(
      "href",
      `/api/local-file?${new URLSearchParams({ path: target })}`,
    );
    anchor.setAttribute("data-ya-resource", "local-file");
    anchor.setAttribute("data-ya-path", target);
  }
}
