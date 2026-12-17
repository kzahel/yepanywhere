# Audit and normalize shell `toolUseResult` streams for Gemini, OpenCode, and Pi error results

## Defect

Under [`topics/provider-output-contract.md`](../topics/provider-output-contract.md)
(§ Command execution metadata and clean output streams), command-like tools
supply unwrapped `stdout` (and `stderr` when separated) plus `exitCode` in
`toolUseResult`. Downstream `BashRenderer` metadata and
[ACLI tool commentary](../topics/acli-commentary.md)
(`packages/client/src/lib/toolCommentarySource.ts`) read those fields so
providers have zero commentary-specific obligations.

Auditing current providers on 2026-12-17:

- **Compliant (live + persisted):** Claude, Codex / Codex-OSS, Grok
  (`packages/server/src/sdk/providers/grok-tool-normalization.ts:590`), and
  Antigravity (`antigravity-log-projection.ts` + `antigravity-transcript.ts`,
  fixed alongside this gap).
- **Not yet verified / missing structured `toolUseResult`:**
  - **Gemini** (`packages/server/src/sdk/providers/gemini-tools.ts:31`):
    maps `run_shell_command` → `Bash` on `tool_use`, but has no shell
    `toolUseResult` normalizer. Any provider header (e.g., `Command: ...` /
    `Exit Code: ...` / `Output: ...` metadata lines from Gemini CLI) stays
    in `tool_result.content` and prevents line-1 ACLI banner detection and
    exit-code badges.
  - **OpenCode** (`packages/server/src/sdk/providers/opencode-tools.ts:113`):
    maps `bash` → `Bash` on `tool_use`, but `normalizeOpenCodeToolResult`
    only handles `read` image attachments and returns `undefined` for `bash`.
  - **Pi** (`packages/server/src/sdk/providers/pi-tools.ts:282-292`):
    normalizes `Bash` to `{ stdout, stderr, ... }` on success, but early-returns
    raw `text` when `isError === true`, dropping structured `stdout`/`stderr`
    on nonzero exits (e.g. a tool emitting commentary before exiting nonzero).

## Cheap fix

For each of Gemini, OpenCode, and Pi (error branch), inspect real captured
command-tool results (success + nonzero exit), unwrap any provider envelope
into `{ stdout, stderr, exitCode?, interrupted, isImage: false }` on
`toolUseResult`, and verify `toolDeclaresCommentary()` returns `true` for a
command emitting `# acli: 1 +commentary` without adding any commentary code
to the provider.

Found 2026-12-17 while tracing why Antigravity `run_command` output failed to
reach YA's ACLI tool commentary renderer (graehl; Contributing-model: 4-neon-high).
