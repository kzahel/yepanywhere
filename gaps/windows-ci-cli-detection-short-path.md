# Windows CI fails in `cli-detection.test.ts` on 8.3 short temp paths

The first `persistence-native (windows-latest)` GitHub Actions run on `main`
(run `51627185714`, 2026-12-24) passed 13 of 14 platform-sensitive test files
(including `processTree.test.ts`), but failed two tests in
`packages/server/test/sdk/cli-detection.test.ts:222,245`:

- `Expected: "C:\Users\RUNNER~1\AppData\Local\Temp\yep-anywhere-test-...\codex.cmd"`
- `Received: "C:\Users\runneradmin\AppData\Local\Temp\yep-anywhere-test-...\codex.cmd"`

`makeTempDir()` creates directories under `os.tmpdir()`, which returns the
Windows 8.3 short path (`RUNNER~1`), whereas `where.exe` / lookup returns the
expanded long path (`runneradmin`).

## Cheap fix

Canonicalize `makeTempDir()` in `packages/server/test/sdk/cli-detection.test.ts`
with `realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))` so expected
paths match the canonical filesystem path returned by Windows command lookup.

Found 2026-12-24 while checking the first `persistence-native (windows-latest)`
CI run after Plan 210 Slice 8B.
