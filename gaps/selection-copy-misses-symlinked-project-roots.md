# Copying a selection with public links misses symlinked project roots

`preparePublicMarkdownCopy` (`packages/client/src/lib/publicMarkdownCopy.ts`)
finds a path's project with `owningProject`, which compares spellings. A path
written as `/home/u/draft/x.md` or `~/draft/x.md`, where `~/draft` links to
the registered folder, therefore stays a local path in the copied text instead
of becoming the project's app link.

The file menu and Share dialog now ask the server
(`useProjectFileLink` through `GET /projects/:id/file-owner`). Selection copy
was left alone because copying must not wait for a request and one selection
can hold many paths. Likely fix: resolve the selection's unowned absolute
paths where `usePublicMarkdownCopy` already preloads app metadata, bounded
like that preload, and pass the answers into the prepare step.

Found 2026-12-24 while fixing the app link for a session moved to a project
whose old links used a symlinked path.
