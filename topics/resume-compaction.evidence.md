# Resume compaction evidence: Claude Code idle and cold-resume behavior

This file records research on how Claude Code handles a long conversation that
goes idle or is resumed after its prompt cache expired. It supports
[`resume-compaction.md`](resume-compaction.md). It records evidence; it is not
a YA product contract, and nothing here is implemented in YA.

Topic: resume-compaction

Each claim is labelled by its source:

- **Documented**: Anthropic's documentation or changelog. This is
  authoritative for the versions it names.
- **Observed in binary**: read from minified Claude Code code. It holds only
  for the build named, may change without notice, and much of it is turned on
  per account by Anthropic's servers.
- **Not verified**: open; nobody has tested it.

## 2026-12-02: research notes

What prompted it: the maintainer saw Claude Code offer to compact a large
conversation they were resuming and asked whether YA should do the same.

### Idle compaction (documented)

- In an idle conversation of 200K tokens or more, Claude Code compacts before
  the one-hour prompt cache expires. The summary request then reads the history
  from cache. After expiry it would reprocess the whole history uncached; that
  is why the docs say `/compact` costs the most when you resume an old session.
- All of these must hold:
  - the session runs in the interactive terminal, the VS Code chat panel, or
    the Desktop app's Code tab;
  - auto-compaction is on;
  - the conversation uses the one-hour cache lifetime;
  - the context has reached the threshold;
  - about an hour has passed since the last request, with the computer awake.

  The documented session list omits the Agent SDK and `-p` runs.
- Controls:
  - `"idleCompaction": false` turns it off; the key needs v2.1.290 or later.
  - `/config` has an **Idle compaction** row from v2.1.302.
  - `CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS` sets the threshold: default 200000,
    and lower values are raised to 100000.
  - `DISABLE_AUTO_COMPACT=1` or `autoCompactEnabled: false` also turn it off.
- Notices: the terminal shows `Compacted while idle, before the prompt cache
  expired`. VS Code and Desktop show `Compacted using a summary written while
  you were away`.
- Changelog:
  - v2.1.299 added it to the terminal ("left idle for about 54 minutes").
  - v2.1.314 added it to VS Code and Desktop. There, "the summary is used on
    your next message if the prompt cache has expired", so a quick return keeps
    the full history.
  - v2.1.314 also extended it to Bedrock, Vertex, Foundry and gateways on the
    one-hour cache.
  - v2.1.318 and v2.1.332 carry fixes.

### Observed in binary: Claude Code 2.1.332

The build is the one bundled with the Agent SDK 0.3.332 that YA uses:
`@anthropic-ai/claude-agent-sdk-linux-x64/claude`.

**Idle compaction timer.**
- It is set once per finished turn, for the last activity time plus 0.9 of the
  cache lifetime. On the one-hour cache that is 54 minutes.
- When it fires it skips, and does not retry, if any of these is true:
  - a key press or other interaction happened in the last 60 seconds
    (`present`);
  - a turn is running or a dialog is open (`busy`);
  - a request went out after the timer was set (`newer_request`);
  - the timer fired more than 60 seconds late, or the cache is no longer warm
    (`lapsed`);
  - the context is below the threshold (`small`);
  - the account is near its usage limit (`near_limit`);
  - the session is open in another process (`held_elsewhere`).
- In the interactive terminal it compacts in place. In a host without a
  terminal it writes a summary and holds it; that path also needs
  `precomputeCompactionEnabled` and a way to swap the summary in.
- Nothing in this code path asks the user anything.

**"Resume this conversation?" dialog** (cold-cache usage warning).
- Text: "This conversation has been inactive for X and is N tokens long.
  Resuming it will use about P% of your 5-hour usage limit."
- Choices: **Resume** or **Start a new conversation**. The new conversation
  can be told about the old one ("Claude can look this one up if you refer to
  it later").
- It is evaluated at two points:
  - on resume;
  - in an open session (`idle`) once the cache is expected to have expired.
    It waits until 60 seconds after your last interaction, and holds off while
    a turn, dialog, loop wakeup, background agent or usage limit is pending.
    It is shown once per expiry, and typing continues into your draft while it
    is open.
- It needs all of these:
  - the cache has expired, or the model differs from the one that wrote the
    last reply;
  - a subscription plan whose rate tier is known;
  - server config `tengu_amber_tally`, which supplies the plan's 5-hour credit
    budget and each model's credits per million tokens;
  - an estimate of at least `minPercent` of the 5-hour limit (default 5);
  - the account isn't already usage-limited.

**Resume-from-summary dialog.**
- Text: "This session is X old and N tokens. Resuming the full session uses a
  lot of your usage limits. Resuming from a summary uses less."
- Choices: **Resume from summary (instant, recommended)**, which runs
  `/compact`; **Resume full session as-is**; and never ask again.
- It needs all of these:
  - server flag `tengu_gleaming_fair_reuse`, which defaults to off;
  - at least `CLAUDE_CODE_RESUME_THRESHOLD_MINUTES` since the last message
    (default 70);
  - at least `CLAUDE_CODE_RESUME_TOKEN_THRESHOLD` tokens (default 100000);
  - a summary covering the conversation, computed in advance.
- Answering "never" sets `resumeReturnDismissed`, which suppresses both
  dialogs.

**Automatic resume from summary.**
- Server flag: `tengu_eager_brooks`.
- On resume with an expired cache, it switches to the summary without asking:
  "Resuming from a summary to save usage. Press … to keep the full
  conversation."

All three run in the interactive session engine (`_promptStaleResume`,
skipped when the engine is embedded).

To re-check on a newer build, search the binary's strings for
`IDLE_COMPACT_MIN_TOKENS`, `Resume this conversation?`,
`Resume from summary`, `tengu_gleaming_fair_reuse` and `tengu_eager_brooks`.

### Not verified

- Whether idle compaction or these dialogs ever run in YA's Agent SDK
  sessions. The docs omit the SDK, and the dialogs sit in interactive-only
  code, but no YA session has been tested. YA's Claude sessions do qualify for
  the one-hour cache: `ENABLE_PROMPT_CACHING_1H` defaults to `1` in
  `packages/server/src/sdk/providers/env-filter.ts`.
- Which of the dialogs the maintainer saw, and which server flags are on for
  which accounts.

### Bearing on resume-compaction

- **Open question: does the Claude TUI have its own resume-from-summary
  option?** Yes, but it is undocumented and gated by server flags. YA still
  should not depend on it.
- **Open question: which signals should trigger the prompt?** Claude Code
  uses:
  - time since the last message plus the token count (70 minutes and 100K);
  - cache expiry plus an estimated share of the 5-hour usage limit;
  - presence: nothing fires within 60 seconds of user input.
- Compacting after the cache has expired still pays for one full reprocess.
  The savings documented by Anthropic come from compacting while the cache is
  warm, which is what the 54-minute timer does.

## Sources

- Settings reference, `idleCompaction`:
  <https://code.claude.com/docs/en/settings-reference#idlecompaction>
- Prompt caching, the compaction and resuming sections:
  <https://code.claude.com/docs/en/prompt-caching>
- Environment variables:
  <https://code.claude.com/docs/en/env-vars>
- Context window:
  <https://code.claude.com/docs/en/context-window>
- Changelog, v2.1.299, v2.1.302, v2.1.314, v2.1.318 and v2.1.332:
  <https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md>
- Secondary write-up, not authoritative:
  <https://www.dsebastien.net/2026-10-16-claude-code-idle-compaction-cheaper-to-resume-but-from-a-summary/>
