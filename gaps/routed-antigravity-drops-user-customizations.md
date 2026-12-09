# Routed Antigravity profile drops user-level `~/.gemini` customizations

Routed `agy acp` sessions run with `--gemini-dir <dataDir>/agent-auth-router/antigravity-home`
and `GEMINI_HOME` set to the same directory (`packages/server/src/sdk/providers/antigravity-runtime.ts`,
`buildAntigravityRoutedLaunch`) so AAR's stand-in token and routed conversation
store stay isolated from `~/.gemini`'s direct Google login.

Because `agy` also reads personal global customizations from `<gemini-dir>`—top-level
`AGENTS.md`, `GEMINI.md`, and `skills/`, plus everything under `<gemini-dir>/config/`
(`AGENTS.md`, `GEMINI.md`, `rules/`, `rules.json`, `skills/`, `skills.json`,
`agents/`, `plugins/`, `hooks.json`, `mcp_config.json`, `config.json`)—and
`prepareAntigravityRoutedProfile` in
`packages/server/src/sdk/providers/antigravity-routed-profile.ts` only prepares
`antigravity-cli/`, routed Antigravity sessions silently ignore the user's
`~/.gemini` rules, skills, hooks, plugins, and MCP configuration. Unlike routed
Claude and Codex sessions, which still load `~/.claude/` and `~/.codex/`, users
currently have to manually symlink or copy rules and skill manifests into YA's
internal `<dataDir>/agent-auth-router/antigravity-home/` directory (and tools
such as `twg skills install --agent antigravity` that target `~/.gemini/config/skills/`
have no effect on routed sessions).

Not fixed in place because this was discovered while configuring host-level
rules and `twg` skills rather than during an Antigravity provider change.

Likely fix in `prepareAntigravityRoutedProfile`:

- Keep `<profileDir>` itself and `<profileDir>/antigravity-cli/` as regular
  `0700` directories so auth isolation, native conversation storage,
  `ensurePrivateDirectory`, and `pinAntigravityLaunchToScope`'s non-symlink
  invariants stay untouched.
- Mirror/link the non-credential customization surfaces from `~/.gemini` into
  `<profileDir>` at launch:
  1. Link `<profileDir>/config` to `~/.gemini/config` (symlink on POSIX;
     directory junction on Windows, which does not require Developer Mode). For
     existing routed profiles where `agy` already created a bare `config/`
     directory (`.migrated`, default `config.json`, empty `mcp_config.json`,
     empty `projects/`), either replace it only when it matches unmodified
     defaults or link individual customization entries inside
     `<profileDir>/config/` so user-edited files are never overwritten.
  2. Link top-level `~/.gemini/AGENTS.md`, `~/.gemini/GEMINI.md`, and
     `~/.gemini/skills` into `<profileDir>/` when present (removing stale
     YA-managed links if the source disappears, and falling back appropriately
     on Windows if file symlinks are disallowed).
- Keep the boundary explicit so any future `userInstructions`/boot-profile
  isolation for Antigravity can cleanly opt out of inheriting `~/.gemini`
  customizations when requested.

Found 2026-12-09 while configuring global Antigravity `AGENTS.md` rules and `twg` skills for routed Yep Anywhere sessions.
