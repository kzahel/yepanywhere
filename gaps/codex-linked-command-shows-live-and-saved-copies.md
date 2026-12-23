# A Codex command naming a project file can show twice

The server links project paths in a command by adding `_projectPathLinks` to
the tool input, on both live and saved copies. `getBashFingerprint` in
[codexToolReconciliation.ts](../packages/client/src/lib/codexToolReconciliation.ts)
accepts only a fixed list of input fields, so for a linked command it returns
nothing and the comparison falls back to the exact input. The live copy still
has the provider's shell wrapper (`/bin/zsh -lc '...'`), the saved one does not,
and the call and its result show under both IDs.

Confirmed with complete rows on both sides: `cat x` saved and
`/bin/zsh -lc 'cat x'` live pair without the links and duplicate with them. A
pair made before the links or by an earlier frame is remembered as `liveItemId`,
but replacing the loaded tail drops that, so a later replay duplicates it then.

The cheap fix is to ignore `_projectPathLinks`, which is presentation data, in
the fingerprint. It was left alone because it changes complete sessions, and
trimmed conversation loading, where it was found, must not.

See also [Bash calls that still duplicate](codex-bash-without-turn-cwd-or-with-login-still-duplicates.md).

Found 2026-12-23 while reviewing trimmed conversation loading (plan 199, step 3).
