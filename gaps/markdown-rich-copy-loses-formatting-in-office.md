# Markdown viewer and session rich-text copy drops bold, bullets, and headings when pasted into Microsoft Office

Contributing-model: 4-neon-high

## What is wrong

Copying rendered Markdown from the built-in `.md` viewer or from inline session turns (including multi-turn selections) and pasting into Microsoft Office products (Word, Outlook, Teams) loses basic Markdown formatting—bold, bullet lists, and heading sizes/hierarchy.

Four concrete causes in `packages/client/src/`:

1. **Session `Ctrl/Cmd+C` discards `text/html` completely (`packages/client/src/hooks/useSelectionActionCapture.ts:350-363`):** `document.addEventListener("copy", handleCopy)` intercepts `copy`, calls `event.preventDefault()`, and writes only `text/plain` via `event.clipboardData.setData("text/plain", getSelectionPlainText(snippets))`. Only the separate "Copy selection as rich text" action (`packages/client/src/hooks/useSelectionActionPresentation.tsx:280-286`) writes `text/html`.
2. **`.md` preview has no semantic `onCopy` interceptor (`packages/client/src/components/MarkdownPreview.tsx:187-207`):** `copySemanticHtmlSelectionToClipboard` is never wired onto `[data-markdown-rendered]` (it is wired only in `FixedFontMathToggle.tsx:1308` and tested in `markdownPreviewCopy.test.ts`), so `Ctrl/Cmd+C` either dumps browser-computed dark-theme CSS and `.markdown-preview-span` wrappers that Office rejects/strips, or falls into `useSelectionActionCapture` as plain text.
3. **CSS-styled fixed-font Markdown is flattened by `removePresentation()` (`packages/client/src/components/ui/FixedFontMathToggle.tsx:860-891` + `packages/client/src/lib/semanticHtmlClipboard.ts:123-135`):** fixed-font rendered Markdown uses `<div class="fixed-font-markdown-heading fixed-font-markdown-heading-N">` for headings and `<div class="fixed-font-markdown-list-line"><span class="fixed-font-markdown-list-marker">…</span><span class="fixed-font-markdown-list-body">…</span></div>` for lists. `removePresentation()` unwraps all `<div>` elements and strips all `class`/`style` attributes, turning headings and bullets into flat unstyled text. (`SEMANTIC_ATTRIBUTES` at `semanticHtmlClipboard.ts:82-89` also omits `A -> href`, stripping link URLs.)
4. **Partial selections drop enclosing semantic ancestors (`packages/client/src/lib/semanticHtmlClipboard.ts:138-166`):** `cloneWithTableContext()` restores enclosing `TABLE`/`TBODY`/`TR` wrappers, but never restores enclosing `H1`–`H6`, `UL`/`OL`+`LI`, `STRONG`/`B`, `EM`/`I`, `CODE`/`PRE`, `BLOCKQUOTE`, or `A` when `range.cloneContents()` starts/ends inside them.

## Why not fixed in place

Found during an active `~/draft` research session (`research/model-composition` hackathon); capturing cleanly for a dedicated `~/ya` session rather than editing a second repository inline.

## Proposed fix

1. **Upgrade `packages/client/src/lib/semanticHtmlClipboard.ts`:**
   - Before stripping classes/unwrapping `<div>`s, lift fixed-font CSS Markdown nodes into standard semantic HTML: `.fixed-font-markdown-heading-N` -> `<hN>`, consecutive `.fixed-font-markdown-list-line` runs -> `<ul><li>` / `<ol><li>` (dropping `.fixed-font-markdown-list-marker` glyph spans so Office creates native bullets), `.fixed-font-markdown-blockquote` -> `<blockquote>`, `.fixed-font-markdown-rule` -> `<hr>`.
   - Generalize `cloneWithTableContext()` to preserve enclosing semantic block and inline ancestors (`H1`–`H6`, `UL`/`OL`+`LI`, `BLOCKQUOTE`, `PRE`, `CODE`, `STRONG`/`B`, `EM`/`I`, `A`) up to `root`.
   - Allow safe `href` (`http:`, `https:`, `mailto:`) in `SEMANTIC_ATTRIBUTES` for `A`.
   - Emit plain, Office-safe HTML (wrapped in `<!--StartFragment-->...<!--EndFragment-->`, with minimal explicit `font-weight:700` on `<strong>`/`<b>` and standard heading `font-size`s, and zero dark-theme `color`/`background` CSS so Office adopts the target document's theme).
2. **Wire the manual `copy` interceptor on both surfaces:**
   - Attach `onCopy` calling `copySemanticHtmlSelectionToClipboard` on `[data-markdown-rendered]` in `packages/client/src/components/MarkdownPreview.tsx:187-207`.
   - Update `handleCopy` in `packages/client/src/hooks/useSelectionActionCapture.ts:350-363` so `Ctrl/Cmd+C` inside a session (including selections spanning multiple turns) writes **both** `text/html` (semantic HTML across selected ranges) and `text/plain` (`getSelectionPlainText(snippets)`).
3. **Tests:** extend `packages/client/src/lib/__tests__/semanticHtmlClipboard.test.ts` and `packages/client/src/styles/__tests__/markdownPreviewCopy.test.ts` for partial heading/list/bold selections, fixed-font CSS lifting, `<a>` `href` retention, and multi-turn session `Ctrl/Cmd+C` payloads.

Found 2026-12-09 while diagnosing Office paste regressions from `.md` viewer and session turns.
