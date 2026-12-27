# Bun's directory watch misses replaced files and files in new directories

Under Bun 1.3.14, a recursive `fs.watch` reports appends, new files in known
directories and deletions, but not two other changes another process makes:

- **A replaced file.** Writing `session.jsonl.tmp` and renaming it over
  `session.jsonl` reports only the temporary name, on macOS 26.6 and on Linux.
- **The first file in a new directory, on macOS.** Usually only the directory
  is reported: 5 of 6 runs missed the file, and none of 6 did under Node.

Node 25.8.2 on macOS and 22.23.4 on Linux report both. `FileWatcher` publishes
nothing for the missed file until something else touches it, unless the
provider has a periodic rescan, which only Codex does by default. The second
case is how the first session of a new Claude project appears, so a macOS
server under Bun, as in the desktop app, may list one started outside YA late.
That has not been reproduced end to end. Windows is not affected: both checks
passed there under Bun 1.3.14 in
[run 52008652775](https://github.com/kzahel/yepanywhere/actions/runs/52008652775).

A likely fix is to rescan a directory when it is created or when a rename in
it names a file that is gone.
`scripts/perf-suite/runtime-windows-watch-locking.mjs` skips both checks under
Bun outside Windows and says so; remove the skip with the fix.

Found 2026-12-26 while adding the nightly runtime checks.
