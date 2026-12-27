# Import Cycle Report

> Every push prints how many files in each package depend on each other in a
> circle, counting type-only imports. It is advisory: it recommends a look or
> a gap past set thresholds and never blocks.

Topic: import-cycle-report

Related topics:
[module boundary refactor](typescript-module-boundary-refactor.md) and
[code quality](../docs/development/code-quality.md#no-import-cycles).

## What It Measures

A *cycle group* is a set of files that each reach every other by following
imports. None can be understood, moved or tested apart from the rest, so a
large group makes later work in it slower. No review of a single file shows
one forming.

Lint already rejects cycles among runtime imports, so the groups here exist
only through `import type`, which TypeScript erases. Those are harmless when
the program runs, and a small group between closely related files is fine. The
report watches size and growth, and sets no target for the number of layers.

Files are grouped by workspace package (`server`, `client`, `shared`). Only
relative specifiers count: `import` and `export … from` statements, and inline
`import("…")` types, which tie files together just as `import type` does. Dynamic
imports, which load a module at run time, do not count.

## Thresholds

`LEVELS` in `scripts/report-import-cycles.mjs` holds the numbers. *Growth* is
the change in a package's largest group since the base: what the remote branch
held before the push, or where the branch left `origin/main`.

| Level | Largest group | Or growth | What to do |
|---|---|---|---|
| (one line) | under 50 files | under 5 files | Nothing. |
| `INVESTIGATE` | 50 or more | 5 or more | Read the new imports it names. Move the shared type if that is cheap; otherwise mention the growth in the commit or record a gap. |
| `OPEN A GAP` | 100 or more | 20 or more | Break the cycle now, or record it in `gaps/import-cycle-<package>.md`. |

A package whose gap file exists always gets one line: its count, the change,
and the gap's path. The gap means someone has already decided when to act, so
the warning stops. Delete the file when the group is no longer worth tracking,
and the thresholds apply again.

## Breaking A Group

Plan for a large drop, not one that just clears a threshold
([improving a score](typescript-module-boundary-refactor.md#improving-a-score)).

`pnpm cycles:report --moves 5` lists the files whose types, declared
elsewhere, would shrink the largest group most. It is a search result. It does
not know whether a move makes sense, and it ignores what the moved types import.

- A plain interface or type alias moves to a module named for it that imports
  neither side. `supervisor/model-settings.ts` is an example: moving that one
  interface out of the coordinator cut the server's largest group from 115
  files to 43.
- For a class, its users can depend on an interface holding the few members
  they call. Do this where it names a real role, not only to improve the count.

## Where It Runs

`.husky/pre-push` prints it after the other checks, for the revision being
pushed. `pnpm install` turns the hooks on
([local development](../docs/development/local-development.md)).
`pnpm cycles:report` reports on the working tree at any time.
