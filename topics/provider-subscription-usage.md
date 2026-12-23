# Provider Subscription Usage

The manual [Agent Auth Router integration](agent-auth-router.md) exposes granted
account quota snapshots under **Settings → Providers** through its private
control socket. These explicit refreshes are separate from direct-login usage
and do not change the existing model-scoped utilization calculation. Routed
session controls read the pinned AAR account through its passive overview;
explicit Refresh targets that account only. They never use native-login quota
observations. Native
Codex `/usage` and `/status` are refused on routed sessions so they cannot report
another account's native-home state.

> Provider subscription usage is YA's normalized, read-only view of provider
> account rate-limit windows, combining provider-wide and model-scoped quotas
> without treating session token accounting as subscription capacity.

Topic: provider-subscription-usage

Related topics: [provider refresh](provider-refresh.md),
[provider abstraction](provider-abstraction.md),
[server capabilities](server-capabilities.md), and
[provider context economics](provider-context-economics.md).

## Observable contract

- A usage read never sends a provider prompt or creates a user conversation.
  Claude uses the Agent SDK's read-only control query, and Codex uses app-server
  `account/rateLimits/read`. Antigravity runs the official CLI's
  `agy usage --json`. Subscription capacity comes from the provider's quota data.
- Usage comes only through facilities the provider ships for its users: an
  SDK method, app-server protocol or CLI command, experimental ones included.
  YA never calls reverse-engineered endpoints or uses the login's tokens
  itself (2026-12-23).
- The server returns `ProviderSubscriptionUsage | null`. Each normalized window
  carries percent used, optional duration/reset time, and either provider-wide
  scope or an explicit set of YA model ids. Provider-specific response fields
  do not cross the server provider boundary.
- A model's compact value is the maximum percent used among every applicable
  provider-wide and model-scoped window. This is the binding quota: highest
  utilization, equivalently the smallest remaining capacity. The detail view
  shows every applicable window.
- Unknown model-specific buckets are omitted rather than applied to every
  model. Accounts or auth modes without subscription quotas, unsupported
  providers, and failed upstream reads return null and add no usage UI.
- Usage is demand-fetched, cached briefly per source and provider on both sides
  of the client/server boundary, and explicitly refreshable from the detail
  view.
- Direct-demand surfaces acquire usage immediately. New Session classifies only
  its first acquisition as supplementary startup work, after earlier route
  tiers such as selected-provider readiness. Explicit Refresh bypasses that
  startup gate, including while the initial acquisition is still waiting; the
  shared cache prevents a later duplicate when Refresh already supplied the
  value.

## Antigravity quota

For the normal direct `agy` login on macOS and Linux, YA runs
`agy usage --json` (`agy` 1.5.22 or later) in an empty temporary directory
with the existing login. The read sends no prompt and leaves the user's CLI
settings untouched. Concurrent reads, including explicit refreshes, share one
running probe. Reads happen when a view that shows limits opens, never per
turn, and at most hourly unless the user refreshes; after a failed read YA
waits 15 minutes (2026-12-23). Once YA has a reading, a view never waits for
the next one: it gets the estimate below while the read runs in the
background. Only the first read and an explicit refresh are waited for.

`agy` can wait 10 seconds on a stalled backend call before printing limits it
already has (1.6.3, 2026-12-23), so YA allows 30 seconds.

### Estimates between readings

For a day after a reading, YA adds the usage it can see in the token counts
`agy` logs for each model step. A window moved this way has `estimated: true`
and shows as `~77%`; `fetchedAt` stays the time of the reading.

- A step costs its uncached input tokens, plus 0.1 per cached input token and
  6 per output token. The rate is the weekly percentage at the reading divided
  by the cost logged since that week began. It needs 2% used and 20 steps. The
  last measured rate carries into a new week.
- The five-hour window uses its own rate once 5% used, otherwise four times the
  weekly rate.
- After a window resets, its estimate restarts from zero without a reset time,
  because only `agy` knows the next one. A window with no measured rate stays
  as read, or is omitted once it has reset.
- The log sweep runs in the background and rereads only appended bytes. A view
  waits at most half a second for it. It covers every direct `agy` session on
  the host; use on other machines appears only at the next reading (2026-12-23).

The weights and the 4:1 ratio were fitted on one account on 2026-12-23, where
the rate for a week of 1,729 steps and for the next ten minutes agreed within
1%. Nearly all steps were Gemini 4 Neon, so models priced differently within
one quota may be misestimated until the next reading.

Gemini, separately metered Gemini models, and the shared Claude and GPT quota
are scoped to their matching catalog models. Known five-hour and weekly
windows carry the provider's absolute reset timestamp when available. Unknown
buckets and the generic default model alias have no quota mapping. An older
CLI, a timeout, and explicitly routed or API-key configurations return no
quota snapshot.

## HTTP API v0

`GET /v0/servers/{serverId}/provider-usage[?provider=<id>]`, or `ya-v0 usage`,
reports the direct logins' limits so a caller can compare providers before
launching. Each provider has a `status`; only `observed` describes capacity.

| Provider | Reading |
| --- | --- |
| Claude, Codex | Read on request, then shared with the UI's 60-second cache |
| Antigravity | Never queried for an API caller (2026-12-23). Reports the last reading the UI made since server start, with its `observedAt` and any estimated windows marked `estimated`, or `not-observed` |
| Others | `unsupported` |

A window's percentages describe the previous window once its `resetsAt` has
passed, which an old Antigravity reading can reach. Limits of AAR accounts are
in [selection](http-api-v0.md#launch-selection-and-effective-configuration--2026-11-12).

## Codex local account commands

Codex `/status` and `/usage` are local account commands, not model prompts.
YA advertises and intercepts them only for active Codex sessions:

- `/status` combines the resolved session model, working directory,
  permission mode, provider thread id, latest cumulative session-token
  snapshot, `account/read`, and `account/rateLimits/read`. A failed account or
  rate-limit probe leaves the local session fields available and marks only
  that section unavailable.
- `/usage [daily|weekly|cumulative]` reads `account/usage/read`. Empty, `day`,
  and `daily` arguments select the daily view; `week` and `weekly` select the
  weekly view. Invalid arguments report the accepted forms. Unlike the Codex
  TUI's interactive no-argument picker, YA's non-interactive `/usage` defaults
  to daily. YA exposes only this read-only branch; it does not consume account
  rate-limit reset credits.
- Account token activity from `/usage` is historical activity, not remaining
  subscription capacity. Rate-limit windows remain the source of subscription
  capacity, while per-session token notifications remain the source of context
  consumption.
- `account/usage/read` requires ChatGPT-backed Codex authentication. API-key,
  signed-out, and Amazon Bedrock accounts receive `Sign in with ChatGPT to use
  /usage.` and do not make the usage request.

Neither command creates a model turn or provider transcript entry. YA emits the
result as a synthetic `local_command` row into the active session's live and
short replay streams; it does not claim provider persistence for that row.

## Client surfaces

The compact binding percentage appears beside model choices in New Session,
Model Settings, live Model Switch, and Handoff Session.

The session header's model dialog includes a **Usage** tab whenever subscription
usage or session context usage is available. The tab lists
every applicable window for the current model first (ordered shortest window to
longest, e.g., five-hour above weekly, with reset times and a manual Refresh
control), shows any other model buckets on the same provider below under a
separate heading, and renders the session's context breakdown and context/token
usage underneath whenever available (including providers that report only
context total and window size without cache or output counts). When the bottom
context indicator's usage popover is opened, it likewise includes the context
total and window alongside any subscription windows or cache/output rows.

The session context indicator has two distinct interactions:

- left click, Enter, or Space opens the usage popover showing any applicable
  subscription windows and reset times alongside the session's context total
  and window (plus cache/output counts when reported);
- right click or touch long-press opens the existing per-model compact-threshold
  editor. The usage detail also links to that editor so it remains keyboard
  accessible.

The context trigger and either dialog are separate interactive surfaces.
Keyboard or pointer activation of Refresh, Edit, or another dialog control
acts on that control without retriggering the context indicator.

The existing context percentage remains context-window consumption, not
subscription usage.

## Operator quota watchdog

`scripts/codex-quota-watchdog.py` is a one-shot Python 3.9+ script for an
operator-owned five-minute schedule. It uses `aar account quotas` to read one
explicitly selected Codex enrollment and checks the local YA instance record
against the configured server ID. It requires all-project operator access to
the ordinary loopback API.

The script acts on a fresh account-wide quota. Explicit permission for
included usage takes precedence over displayed percentages. Without that
permission field, either general Codex window at zero triggers the watchdog.
Failed or missing quota observations leave sessions running. The default
reports what it would do. With `--apply`, the script requests a verified
stop of every active session it sees on that local server, across projects
and providers, and reports the result from each stop receipt. Session history
remains available. A later run can stop sessions started since the last check.

```sh
python3 scripts/codex-quota-watchdog.py \
  --account "$AAR_CODEX_ACCOUNT_ID" --server-id "$YA_SERVER_ID"
```

Use `--aar-state` and `--ya-instance` for nondefault profiles. When using a
packaged AAR runtime or source checkout, pass the command after `--`, for
example `-- node /path/to/agent-auth-router/src/cli.ts`. Add `--apply` to the
scheduled invocation to enable stops. Credits may still be spent between checks
or outside that YA server.

## Compatibility

Routed reads use the existing `agent-auth-router-pools` capability and cache by
source, provider and pinned account. Older routers may omit the additive
`ordinaryUsageAllowed`, `planCapacityUnits` and per-window
`remainingCapacityUnits` fields. Missing capacity metadata is unknown, never a
full USD 200 subscription. The router owns allowance weights; YA does not
derive them from subscription prices. Windows overlap and are not summed.
When Codex explicitly permits usage despite a 100% display reading, the detail
view explains that permission and leaves the remaining amount unknown.

Pre-provider router refusals retain the bounded, sanitized router message in
the session-creation attempt's optional `failureDetail`. Both session detail
and list projections preserve it; a new retry starts without the prior detail.
Older servers simply retain the generic refusal copy.

The current client reads direct subscription usage through
`GET /api/providers/:name/subscription-usage` on the v0.8.0 server baseline.
The server still advertises `provider-subscription-usage` for older clients.

## Provider boundaries

Claude Agent SDK `0.3.220` marks its subscription-usage control method
experimental. `ClaudeProvider` contains that instability: the normalizer
accepts only the fields YA needs and any unavailable or changed response
degrades to null.

Codex CLI `0.147.0` exposes single- and multi-bucket rate-limit snapshots,
account token-activity reads, and account identity reads.
The general `codex` bucket is provider-wide; named buckets are model-scoped
only when their provider label resolves to a current catalog model. Existing
`account/rateLimits/updated` events remain non-terminal telemetry and never
become synthetic turn errors.
