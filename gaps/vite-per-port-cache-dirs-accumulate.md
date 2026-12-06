# Per-port Vite cache directories accumulate without bound

`packages/client/vite.config.ts` sets
`cacheDir: node_modules/.vite-local-${vitePort}` so concurrent dev servers do
not replace each other's optimized React graph. Nothing ever removes these
directories. Each one holds about 27 MB of optimized dependencies.

Fixed ports (the 3402 default, or a developer's chosen `VITE_PORT`) are
bounded. The leak comes from ephemeral ports:
`packages/server/test/native-provider/app-fixture.ts` assigns
`env.VITE_PORT = String(await freePort())` for every app-fixture run. Each
run then leaves a new `.vite-local-<port>` directory in the checkout's
`packages/client/node_modules`. The fixture's cleanup removes its temporary
root, but this cache lives in the checkout, not in that root.

On 2026-12-06 one macOS checkout held 1,547 such directories (41 GB, ports
mostly 49xxx–65xxx, dated 2026-09-30 through 2026-12-05). A sibling worktree
held 39 more. Deleting them was safe; Vite re-optimizes on next start.

Possible fixes, cheapest first:

- Have the app fixture pass a cache directory inside its temporary root
  (e.g. a `VITE_CACHE_DIR` override honored by `vite.config.ts`), so the
  existing root cleanup deletes it.
- Keep per-port isolation only for explicitly configured ports and share one
  directory per test fixture otherwise.
- Prune `.vite-local-*` directories that are not held by a live server at
  dev-server startup.

Preserve the isolation property from 62c2878ee ("Make development reload
recover the frontend safely"): one running dev server must not replace
another's optimized graph.

Found 2026-12-06 while reclaiming disk space on the macbook.
