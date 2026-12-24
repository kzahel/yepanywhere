# Website copy for pi and CodexOSS must change with the next release

Two published pages describe limits that `main` no longer has:

- `site/src/data/providers.ts` and `site/src/content/docs/providers.md` say
  pi's tools "currently run without a Yep Anywhere approval bridge". Since
  `ccaff87d0`, YA's pi extension holds each tool call for approval
  (`supportsPermissionMode` in `packages/server/src/sdk/providers/pi.ts`).
- `site/src/content/docs/providers.md` says CodexOSS "has no steering or
  permission-mode controls". Since `15198b1b2` it runs through the Codex
  app-server and has both (`packages/server/src/sdk/providers/codex-oss.ts`).

On 2026-12-24 no `v*` release tag contained either commit, so the pages may
still be right for what people can install. When a release carries them, change
the copy, then update the
[website contract](../topics/website-product-communication.md), which links
here.

Found 2026-12-24 while retiring plan 206, in a slice that did not touch `site/`.
