# Code quality and formatting

[Contributor guide](../../DEVELOPMENT.md) · [Development docs](README.md)

Commands and code paths below are relative to the repository root unless stated
otherwise.

See [code comments](../../topics/comments.md) for comment quality and the
open cleanup/enforcement direction.

## Zero-Warning Commits

Before committing, the checks you run must be warning-free, not merely
passing: `pnpm lint` reports zero warnings, and test runs covering the
touched areas emit no runtime warnings (React "cannot update while
rendering", "not wrapped in act(...)", and similar). Fix the cause rather
than suppressing the report; a warning that must stand needs an inline
justification.

The client unit suite enforces this for anything React itself sends to
`console.error` or `console.warn`, and for jsdom `Not implemented:` errors:
`packages/client/vitest.setup.ts` fails the emitting test by name, including
for its cleanups and under `it.concurrent`. A diagnostic no running test owns,
such as one from a timer that outlived its test, fails the file and names its
origin. A test that produces one on purpose spies on the console method with
`vi.spyOn` and asserts the spy afterwards; a spy that only silences it still
fails. There is no list of exempt files.

“Pre-existing” is provenance, not an exemption. When a task's checks expose
warnings or source-format debt that can be safely isolated, clear them in a
separate cleanup commit instead of carrying them forward or folding them into
the behavior change. Use the owning formatter for source rewrites (Biome in
the current TypeScript/JavaScript tree; Ruff wherever a Python surface adopts
it). If the cleanup cannot be isolated safely, record the exact warning or
format check and the reason it remains in `gaps/`.

## Biome Import/Export Ordering

Do not apply Biome's organize-imports/exports assist as a routine cleanup.
Keep import/export edits scoped to the symbols needed by the change. Whole-file
ordering churn, especially in barrel files, obscures review and carries no YA
runtime-safety benefit. Run the project lint wrapper for diagnostics, but do not
turn a one-line import or export addition into a broad reorder solely to satisfy
organize-imports advice.

## Name Re-Exports Explicitly

`export * from` and `export * as` are banned by Biome's
`performance/noReExportAll` rule, which `pnpm lint` runs as an error. Re-export
each name: `export { a, b } from "./x.js"` and
`export type { T } from "./x.js"`. A star re-export:

- hides a module's public surface from its entry file, so additions to it
  (including helpers exported only for a sibling or a test) go unreviewed;
- turns "where does this name come from" into a search across every starred
  module;
- makes bundlers and the Vite dev server resolve every starred module to find
  one name.

An explicit barrel is longer. When that pushes a barrel over its
source-file size limit, the explicit names are a legitimate exception; see the
[growth guard](../../topics/typescript-module-boundary-refactor.md#growth-guard).

Files that predate the rule are exempted in the first `overrides` entry of
`biome.json`. That list only shrinks: convert a file's star exports to
explicit names, with its consumers' surface unchanged, and delete it from the
list in the same commit. Never add a file to it. A barrel with only a few
in-package consumers is better removed by pointing those imports at the
owning modules.

## No Unused Exports

`pnpm lint` runs `pnpm dead-code:check`, which fails on exports and exported
types that no other file imports, duplicate exports and unlisted dependencies.
A test import counts as a use. Delete the symbol if nothing uses it, or drop
`export` if only its own file does. Knip cannot see some real uses: a computed
or served-page import, `importActual`, or a type that declaration emit must
name. Tag those `/** @public <who uses it> */`; do not add an ignore glob.

## No Import Cycles

Biome's `suspicious/noImportCycles` is an error with no exempt files. In a
cycle, which module is initialized first depends on which one a page or test
happens to load, so a working import can become a read of an uninitialized
binding. `import type` does not count. To break one:

- move the shared constant, type or pure function to a module that imports
  neither side, such as `components/ui/popoverPosition.ts`;
- pass the dependency in when two sides really do use each other. `FileViewer`
  takes the modal that opens linked files as a prop, and
  `lib/sessionDraftPresence.ts` takes the storage it writes to;
- register from the side that already imports both, as
  `renderers/tools/index.tsx` does for tool-call blocks.

Do not hide a cycle behind a dynamic `import()` or a suppression comment.

Cycles that need `import type` are allowed, but large ones make a package hard
to understand in parts. The [import cycle report](../../topics/import-cycle-report.md)
measures them on every push without blocking it.

## No Floating Promises

Biome's `nursery/noFloatingPromises` is an error with no exempt files. A
promise nobody holds hides its failure and lets the code after it run too
early. Choose in this order:

- `await` it when later code depends on it. Teardown nearly always does: a
  `close()` that returns before its handles are released leaves a race for the
  next reader or a temporary directory's removal.
- Attach a rejection handler when it may fail and nothing else reports that.
  The handler should leave the caller in a known state, as the upload socket
  does by closing when its validation throws.
- Write `void` only when the callee settles its own failures or nothing
  follows from them, as with router navigation. `void` silences the rule; it
  handles nothing.

A `.then(schedule)` that starts another timer needs its own stop check, since
cleanup cannot clear a timer that does not exist yet.

## No Misused Promises

Biome's `nursery/noMisusedPromises` is an error with no exempt files. It
rejects a promise where the code around it cannot wait:

- As a condition. A promise is always truthy, so a missing `await` reads as
  success. Where the question is whether a shared request exists, compare it
  with the empty value its type declares: `if (this.inFlight !== null)` or
  `if (pending !== undefined)`. Use `instanceof Promise` for a callback typed
  `void | Promise<void>`, whose caller may return anything.
- As a callback whose result is ignored, such as an event listener, a timer or
  `forEach`. Name the async function, settle its failures inside it, and pass
  `() => void handle()`.

Biome infers types itself and sometimes reports a value that is not a promise.
An explicit comparison clears that too. Do not suppress either promise rule.

## Explicit Returns

`noImplicitReturns` is on in `tsconfig.base.json`: once one path returns a
value, every path must return explicitly. End with `return undefined;` where
"nothing" is an answer, or `return;` in middleware and effects. Where a `switch`
should cover a whole union, do not add a trailing return. Narrow the union so
the compiler reports the next unhandled member, as `CoreApi.dispatch` does.

## Explicit Sort Order

Biome's `suspicious/useArraySortCompare` rejects `.sort()` without a comparator,
which sorts numbers as text. It only reports arrays whose type Biome can infer,
so pass one even where lint is silent. For strings, keep the default UTF-16 code-unit
order with `(a, b) => (a < b ? -1 : a > b ? 1 : 0)`. Keys, hashes, signatures and
file lists depend on that order being the same on every host. Use
`localeCompare` only for order a person reads.

## Biome Formatting Is A Repository Invariant

`pnpm lint` remains a lint-only diagnostic command. `pnpm format:check` is the
separate non-writing formatter check, and CI requires both to pass. `pnpm
format` is the intentional repository-wide writer: the wrapper expands `.` to
the current tracked files and runs `biome format --write` over them.

During feature work in a shared or dirty worktree, format only the exact files
you edited:

```bash
node scripts/biome.cjs format --write path/to/file.ts path/to/other.tsx
```

Do not pass a directory or `.` for routine feature work, and do not use
`biome check --write` as a substitute: `check` combines additional concerns
that are intentionally separate here. A clean whole-repository `pnpm format`
is appropriate only for deliberately establishing a baseline or applying a
formatter-version migration.

Keep a broad mechanical rewrite in its own commit, time it against open PRs and
known in-progress work, and add its full hash to `.git-blame-ignore-revs` in a
follow-up commit. Never add a mixed behavior-and-format commit to that file.
The revision list is committed; GitHub honors it automatically, but local
Git does not enable it automatically.
Opt this checkout in with `git config --local blame.ignoreRevsFile
.git-blame-ignore-revs`, or pass `--ignore-revs-file .git-blame-ignore-revs`
to an individual `git blame` invocation.
