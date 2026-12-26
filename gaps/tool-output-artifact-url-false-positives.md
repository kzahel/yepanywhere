# False-positive artifact auto-presentation from tool stdout + malformed `):` URLs

- **Date:** 2026-12-26
- **Contributing-model:** 4-neon
- **Status:** Open (root-caused; ready to assign)

## Symptoms

1. In a boss session (`RESEARCH BOSS`), reading another session's conversation
   file via `tail` caused YA to associate and auto-present a broken artifact
   labeled `talk.html):` (with trailing `):` included in the link and header
   tooltip).
2. Immediately afterward, running `rg` over `~/ya/packages/` caused YA to scrape
   a unit-test fixture URL (`.../a/tok/index.html` in `safe-markdown.test.ts`)
   and auto-present a non-existent `index.html` artifact in the header/right
   pane.
3. There is no right-click action on the header artifact/app icon to dismiss an
   unwanted artifact association directly.

## Root causes

1. **Missing `:` in trailing-punctuation strip (`packages/shared/src/transcript/localAppUrls.ts:16`):**
   ```ts
   while ("),.;".includes(match[0].charAt(end - 1))) end -= 1;
   ```
   Because `:` is omitted, Markdown links followed by a colon such as
   `[Talk](http://artifacts.localhost:3400/a/<tok>/talk.html):` stop stripping
   at `:`, leaving both `)` and `:` on the extracted URL (`talk.html):`).
   (Also consider balanced-paren stripping and rejecting/trimming `]`, `:`.)

2. **Blind scraping & auto-presentation of arbitrary `tool_result` text
   (`packages/client/src/lib/sessionVhostApps.ts:30-42`,
   `packages/client/src/hooks/useSessionRightPane.ts:144-235`):**
   - `sessionToolUrls()` extracts any `http(s)://.../a/...` URL from **every**
     `tool_result` block—including `Read`, `Grep`/`rg`, `tail`, and `cat`
     outputs reading test files or other sessions' logs—and `useSessionRightPane`
     treats any newly seen URL as a fresh announcement and auto-calls
     `presentSessionViewer(...)`.
   - It does not distinguish a real grant minted/announced by this session (e.g.
     via `ya-artifact grant` / server-recorded grant metadata) from incidental
     text read from disk, nor does it check that the grant token actually exists
     before auto-opening/associating it.

## Requested fix & safeguard

1. **Root-cause fix:**
   - Fix `localAppUrls()` trailing-punctuation stripping (include `:` and
     unbalanced closing `)` / `]`).
   - Stop auto-presenting (and ideally stop associating) incidental artifact URLs
     from read/search tools or non-existent grants: only auto-present/associate
     `/a/<token>/...` URLs whose grant token is valid on the artifact server
     (and/or minted by this session or explicitly emitted by `ya-artifact grant`
     rather than read from test fixtures or another session's transcript).
     Keep plain loopback dev-server discovery working for real server launches.
2. **UI safeguard:**
   - Add right-click context menu (with "Dismiss artifact association" /
     dismiss current or all) on the session header's recent-artifact/app icon,
     wired to `useSessionApps(key).dismiss(...)`, so stray associations can be
     cleared directly without opening the pane.
