# Gateway Services

[Agent Auth Router](agent-auth-router.md) is a separate opt-in route for native
Claude/Codex subscription accounts. It has its own private control connection,
account catalog and per-session token; it does not reuse a dummy gateway token
or turn the account into a generic model service.

> A gateway service is one configured model-serving endpoint: an OpenAI- or
> Anthropic-compatible HTTP server, optionally one YA may start and stop, with
> stated context and output sizes and its own harness narrowings. Claude Gateway
> and CodexOSS both launch against these entries.

Topic: gateway-services

Related topics: [claude](claude.md), [provider-abstraction](provider-abstraction.md),
[server-capabilities](server-capabilities.md), [ya-env-vars](ya-env-vars.md),
[backward-compat](backward-compat.md).

See also: [Codex OSS](../docs/codex-oss.md) for the Codex CLI side of local
model serving.

## Client baseline

Since the 2026-10-29 retirement, Gateway configuration, autostart and agent/plan
controls use their v0.8.0 baseline contracts without per-setting version checks.
Provider detection and configured values still govern actual execution. The
older single-Gateway editor continues to serve v0.8 hosts without Gateway
services; its start command is always editable. The separate services
capability, persisted-setting migration and old-client server mirrors remain.
The client waits for settings and version metadata before choosing the legacy
editor, so late metadata cannot replace an editor while input is underway.

## Contract

### Configuration

- `settings.gatewayServices` is a list of entries; `settings.defaultGatewayServiceId`
  names the one Claude Gateway treats as default. An entry states an `id`
  (lowercase slug, stable, referenced by qualified model ids), a `url`, and
  optionally a `label`, a compact `shortName` for showing where a model runs, an
  `apiKey`, a `serviceCommand`, `autoStop` with `autoStopAfterSeconds`, `contextWindowTokens`
  and `maxOutputTokens`, `supportsVision` for Pi, `maxModels`,
  `effortLevels` with `defaultEffortLevel`,
  `disableAgent` / `disablePlanMode` overrides, `codexEnabled`, and
  `codexWireApi`.
- `codexWireApi` defaults to `responses`. Current Codex refuses to load a
  provider that says `chat` ("`wire_api = \"chat\"` is no longer supported",
  codex-cli 0.154.0); the value stays selectable only for an older CLI, and an
  explicit choice is passed through rather than silently upgraded.
- The list and the older single-gateway settings (`claudeGatewayUrl`,
  `claudeGatewayStartCommand`) are two views of one configuration. The default
  entry mirrors those keys in both directions, so an older client that knows
  only those keys keeps editing the gateway actually in use. An installation that has never seen the list gets its configured gateway
  migrated into a `default` entry. The older keys describe an endpoint and how
  to start it and nothing else, so every remaining field of that entry takes
  the same default a list entry gets for stating none — auto-stop off, at the
  standard idle delay, with Codex opt-in off.
- A legacy value overrides the entry it mirrors only when the update writes
  that legacy key: clearing `claudeGatewayUrl` from an older client removes that
  one entry rather than resurrecting it. Any other difference is a mirror the
  list has moved on from, so choosing another default leaves its URL, command
  and key alone. On load, a stored legacy value that differs was written by a
  server too old to know the list and is adopted; an absent one clears nothing.
- A malformed list is rejected whole rather than partially applied, so a user
  never silently loses a service they believe is configured.
- A `serviceCommand` is accepted only for a loopback URL. A non-loopback entry
  is an endpoint YA merely talks to: never started, stopped, or signalled.
- The editor has no Save button. A typed field writes the whole list when it
  loses focus and a checkbox, radio, select, reorder, or remove writes it
  as it is operated, which is the convention everywhere else in settings. A
  Save at the foot of a list of endpoints is scrolled out of sight exactly when
  there is enough configured for it to matter.
- An added entry is the exception: it starts with no endpoint and stays out of
  every save until its endpoint field loses focus holding a usable HTTP(S) URL;
  a partly typed address does not count. It is enabled for both providers, so
  saving it at once would reload the providers and send catalog and effort
  probes, and with the export on write terminal files, for an address nobody
  chose. Until then it can be edited, including its
  checkboxes, or removed without anything being written, but not made the
  default. When admitted it takes an id derived from its endpoint unless it
  was already named.
- Saving never costs a keystroke. Saves do not overlap: a write requested while
  one is out waits for it, then sends the list as it stands by then. When a
  save's answer arrives, an entry changed since that save was sent keeps what
  was typed, and only entries untouched since then take the saved copy, which
  may differ where the server normalized a value.
- A list changed elsewhere merges with what is unsaved here. Entries added,
  removed or moved elsewhere are added, removed or moved here, and a default
  chosen elsewhere is taken. What was changed here stays: an edited entry keeps
  its edits, even if it was removed elsewhere, and an entry moved, added or
  removed here, or a default chosen here, stands.
- An entry stays the same entry while its id is retyped, even when the id
  passes through another entry's. The field keeps focus and **More settings**
  stays open, and the default entry remains the default under its new id. An
  effort answer goes to the entry that was asked, though it has since been
  renamed or moved, and is discarded if that entry was removed or given another
  endpoint or API key. An entry renamed by another client is recognized by its
  unchanged URL, unless several entries share that URL.

### API keys

- An entry's `apiKey` is sent to that endpoint as `Authorization: Bearer`, on
  catalog reads, effort probes, token counts and every launch. It is trimmed,
  holds at most 512 printable ASCII characters, and is omitted when blank; any
  other value rejects the save without repeating the key.
- Without a key, requests that need some credential carry the literal `dummy`,
  which a local server that checks nothing ignores. CodexOSS then sends no
  credential.
- Whether a service has a key is decided by its configuration, not by the text
  sent: a key that happens to read `dummy` is protected like any other.
- A key never appears in a process's arguments or in YA's log. Codex receives
  it in `CODEX_GATEWAY_API_KEY`, named by a `model_providers.<key>.env_key`
  override. Claude Code receives its transport settings over stdin rather than
  in `--settings`, which needs Claude Code 2.1.327 or newer; an older one
  refuses to start instead of exposing the key. Services without a key keep the
  previous launch, so an older Claude Code still runs them. The provider and the
  commands its agent runs can read the key from their environment.
- Codex takes no overrides for its built-in Ollama and LM Studio providers. A
  thread created with one cannot resume on a service that has a key, and YA
  refuses before launching it.
- An endpoint can repeat the key in an error. YA replaces it with `[REDACTED]`
  in Codex's stderr, refused requests and turn errors before logging them or
  showing them in the session, and withholds it from Claude Code's diagnostics.
  Model output is not altered. Codex saves the endpoint's response as it came in
  its own session file, so YA also replaces every currently configured key and
  any `Bearer` token when it reads a turn's error or abort reason back; the file
  itself still holds it.
- The key belongs to the address it was entered for. When an entry's URL
  changes to another address, the editor withholds the key from saves and effort
  detection while the URL is being typed and removes it when the field is left;
  another spelling of the same address keeps it, as does a key typed after the
  change. An older client that changes `claudeGatewayUrl` moves the default
  entry to another server, so that edit drops the key.
- The key field shows exactly what is typed. Surrounding spaces are removed when
  it is left or saved.
- `GET /api/settings` returns keys to the superuser, whose editor shows them in
  a password field under **More settings**. Limited users receive no part of the
  services list. The field appears only when the server advertises
  `gateway-service-api-key`: servers before 0.15.2 store the services list but
  drop it.

### Lifecycle

- Loopback classification is the boundary for every lifecycle action: exact
  `localhost` / `localhost.`, IPv4 `127.0.0.0/8`, or IPv6 `::1`. A name that
  merely resolves to loopback does not qualify.
- A bounded TCP probe decides whether a service is running. Any listener
  suppresses launching the command, even when the catalog read then fails.
- A command written as `<script> start` declares itself a service script: the
  trailing verb is stripped and `start`, `status`, and `stop` are used
  throughout. Otherwise YA asks the command what it is — `<command> status`
  exiting cleanly means verbs; a status invocation that keeps running means the
  command is the server itself, which YA then owns as a foreground child and
  terminates with the processes it started (its process group on POSIX, a
  forced process-tree stop on Windows); an ambiguous answer tries the start verb once
  and then the bare command.
- Stopping asks the command, then re-probes the port after a delay and signals
  the listener only if it is still there. A service that defers shutdown until
  its own last client goes idle is not cut short, and a command with no `stop`
  verb still ends up stopped. Signalling uses the shared port-listener control:
  a unique, same-user listener that is never YA or one of its ancestors.
- `autoStop` schedules that stop request once no live session uses the service,
  after the entry's idle delay; any later use cancels it. Use counts live
  processes from Claude Gateway and CodexOSS. A launch-bound session counts
  against its recorded service even when a second endpoint advertises the same
  model and the catalog qualifies both IDs. A worker reattach keeps the same
  service binding. For older processes without a binding, usage follows the
  current route for the launch model. An unresolved Claude Gateway process
  counts toward the default service. An unresolved CodexOSS process can be
  using its local provider and contributes no gateway usage.
- Each service owns its own launcher: reconfiguring or removing one never
  disturbs another's process, and a removed entry's child and pending stop
  check are torn down with it.
- A server restart hands over *every* service child YA owns, not one of them:
  each is retained by the wrapper or the provider runtime host before its
  launcher gives up ownership, so no service is stopped merely because another
  service was handed over first. A child whose handoff fails stays owned and is
  stopped with the server, which is also what keeps the failure visible.

### Catalogs and model identity

- Each service's own `/v1/models` is authoritative for that service. Claude
  Gateway returns the union across enabled services and never merges Claude's
  built-in aliases or borrows another service's rows.
- The union follows the configured order of the entries, and so does the model
  picker; both providers order it the same way for the same services. That
  order is the user's to set by moving entries in the services editor. The
  default entry is not hoisted: a read's authority to start a service is
  decided by comparing its id against the default, and the reads run
  concurrently, so position never affected anything but the picker.
- A model id stays exactly as its service advertises it while only one service
  offers it. When two do, both gain a `<serviceId>::<model>` prefix; `/` is
  unusable as a separator because a vLLM server with no `--served-model-name`
  advertises a Hugging Face repo id that already contains one. A launch always
  reaches the owning service under the plain name that service knows. For
  Claude Gateway that covers both the endpoint and the model Claude Code
  names in each request (`--model`, `setModel`, helpers, keepalive): only YA
  records, routes and displays the qualified id.
- A bare id two Claude Gateway services both advertise names no route, so
  launching it is refused before any effect, with a message listing the
  qualified ids to choose from. It is never sent to the default service. A new
  launch is checked against a fresh catalog read. A cold Claude Gateway resume
  uses a known route and checks already-listening services when the model is
  unknown. Cold resume can still use the default service when the catalog is
  unavailable. Over v0 an ambiguous selection gives a `failed` receipt with code
  `startup-unavailable`. A retained worker reattaches using its existing binding.
- The server resolves the Claude Gateway service and upstream model before
  starting the session. The worker uses that route for the endpoint, launch
  settings, and model name even if its catalog differs. Switching to a model
  on the launch-bound service applies live, even if a catalog refresh has
  qualified the original model ID. Switching services restarts the session.
- A **Same as main** side-session recap uses the session's YA model selection
  and launch-bound endpoint for Claude Gateway and Codex OSS. This preserves a
  bare selection after a catalog collision, and keeps a built-in local
  Codex OSS session local after services are added. For a default Codex OSS
  selection, the recap uses the model resolved by the main session. A
  **Cheapest** Codex OSS recap, including a fallback from a forked recap,
  selects a model within the main session's endpoint.
- A Codex OSS app-server is bound to one endpoint for all turns until the
  session restarts. With enabled services, a bare model must resolve to a
  service for a new session. When services share a model name, select the
  qualified id. See [Codex OSS launch](#codexoss).
- A catalog read may start only the default service. A non-default service that
  is not already listening contributes nothing until one of its models is
  selected, and that selection is what authorizes its start.
- A service that could not be read — a timeout or an error status — keeps its
  last good catalog and routes, for CodexOSS as for Claude Gateway; only a
  successful read publishes a change.
- `maxModels` truncates one service's contribution in catalog order, defaulting
  to 100.

### Disk history and cloning

- Stored YA provider identity takes precedence over transcript inference. For
  unbound Claude transcripts, a model without a `claude-` prefix is inferred as
  Claude Gateway when Gateway is configured and Ollama has no explicit URL.
  With an explicit Ollama URL or no Gateway service, the legacy Ollama
  inference applies.
- The legacy project session clone route accepts Claude Gateway and Claude
  Ollama transcripts. A Gateway clone uses the new session ID in its copied
  Claude transcript, preserves message IDs, and carries the source launch model
  for cold resume. Pi copies use the native Pi fork path.

### Declared sizes and backend identity

- Configuration is authoritative for context and output size. An advertised
  value is used only where configuration states none: a copilot-style
  `capabilities.limits` first, then vLLM's top-level `max_model_len`, which is a
  whole window rather than a prompt-only ceiling. A declared output size
  reserves room inside the declared context window for the compaction window.
- Backend identity is observed from the response, never configured: copilot-api
  through its explicit `X-Copilot-API` header, vLLM through `owned_by` on its
  model rows. Model names, ports, vendors, advertised windows, and generic
  endpoint compatibility never imply either: `max_model_len` sizes a model,
  and any server free to advertise it is free to be something other than vLLM. A launch publishes `AGENT_LAUNCH_BACKEND`, and copilot-api
  additionally keeps its legacy `YEP_COPILOT_API=1` marker for out-of-repo
  readers.

### Thinking effort

- An OpenAI-compatible catalog row normally states nothing about reasoning — a
  vLLM row carries an id, an owner and a window — so a model that accepts effort
  is indistinguishable from one that does not. Levels come from the entry's
  `effortLevels` first, then from a row's
  `capabilities.supports.reasoning_effort`, then from the model families YA
  knows, then from what the endpoint answered when asked. A model no source
  describes offers no effort control at all rather than a guessed one.
- One resolution serves both transports. Claude Gateway and CodexOSS reach the
  same endpoint over different wires; a model offering effort through one offers
  it through the other, so both read the same four sources. Only what each wire
  can *say* differs, which is the "none" distinction below. CodexOSS therefore
  advertises the thinking control at the provider level and lets each model
  decide: a model no source describes states `supportsAdaptiveThinking: false`
  and shows none, which is what every Ollama-listed model states.
- A launch cannot re-derive the per-model and per-endpoint sources, which exist
  only in a catalog response. CodexOSS keeps each service-qualified model's
  resolved effort from its last catalog read and places the selected level
  against that, falling back to configuration and the built-in families.

### Asking an endpoint what it accepts

- `settings.gatewayServiceEffortDetection` is a default-on setting: YA sends one
  chat request naming an unrecognized effort, and request validation rejects it
  with the accepted vocabulary spelled out. Observed against vLLM 0.11 serving
  DeepSeek-V4-Flash: `Input should be 'none', 'minimal', 'low', 'medium',
  'high', 'xhigh' or 'max'`. Validation runs before scheduling, so this stage
  costs no inference and no accelerator time.
- The answer describes the *endpoint's request schema*, not the model behind it:
  a vLLM server hosting a model that ignores the field still answers with the
  full vocabulary. That is why a probe answer ranks last, and why the entry's
  own `effortLevels` — which win over everything — remain the correction for an
  endpoint that overclaims.
- Request validation and the chat template are two gatekeepers, and only the
  second describes the model. A second probe stage therefore asks with the
  highest level the schema listed and reads the template's rejection, which
  names both the set the model distinguishes and the level it applies by
  default. Observed against vLLM 0.29 serving Qwen3.8-Flash-Next, whose schema
  accepts all seven literals: `Unexpected reasoning effort high. Supported types
  are xhigh (default), medium, and low.` Without it the picker offered `high`
  and `max`, and choosing either failed the user's turn.
- A template answer replaces the schema answer entirely rather than intersecting
  with it, `none` included: a level the template does not list only buys a turn
  that fails. A template that *accepts* the highest schema level is not
  narrowing from the top, so the schema answer stands — at the cost of one
  prefill and one token, which is the second stage's whole price and the one
  case where asking is not free. A template stage that fails, most likely by
  outlasting its deadline behind real work after accepting, also leaves the
  schema answer standing.
- The template is a property of each model, not of the endpoint: one server can
  front several models with different templates. The schema stage is asked once
  per endpoint; the template stage is asked of each listed model whose levels
  the answer would supply — one that no configuration, catalog row, or known
  family describes — a few at a time, and each such model gets its own answer.
  Any other listed model gets the schema answer, which can still say whether
  thinking can be turned off.
- An entry stating its own `effortLevels` is never asked: configuration wins for
  every model of that service, so no answer could change the outcome.
- Answers are shared between the two providers. Schema answers are cached per
  endpoint URL and API key, 30 minutes for an answer and one minute for a silence, since the
  usual silence is an endpoint that is not up yet. Template answers are cached
  per endpoint URL, API key and model for 30 minutes whatever they said, so a failed or
  accepting template is not asked, and paid for, again on the next catalog
  read. A reconfigured services list drops the cache, because the same address
  may now front a different server.
- The setting governs every process that reads a catalog, not only the server's
  own reads. A hosted session runs in a provider worker with its own module
  state, so the launch snapshot carries the setting and the worker applies it
  before configuring services; a worker that did not would ask the endpoint
  while the user had switched asking off.
- A 2xx to the probe means the endpoint validates nothing and has therefore said
  nothing; it is not read as accepting every level.
- `POST /api/settings/gateway-services/effort` asks one endpoint on demand,
  about the first model its catalog lists, and reports that model's id. It
  bypasses both the cache and the setting, and its URL must be loopback or
  already configured: unlike catalog discovery it sends a chat request, so it
  stays pointed at endpoints the server already talks to. The requested URL is
  normalized the way a stored service URL is before that comparison, so the
  configured endpoint is recognized however the address was typed — a trailing
  slash or an explicitly spelled default port names the same service. No effort
  probe follows a redirect, which would lead past that check; a redirecting
  endpoint counts as one that did not answer. It asks
  with the `apiKey` the request states, such as one not saved yet, and otherwise
  with the key configured for that address. The answer is written
  into the draft entry's level checkboxes for review rather than applied
  invisibly, along with the default level when the template named one.
- The editor presents an entry's two states as a choice between asking the
  endpoint and stating the levels, because that is what they are: an entry
  holding no list defers, and one holding a list decides. Nothing new is
  stored for it. Choosing to state the levels asks the endpoint first and ticks
  the answer, falling back to every level YA names, so the list is never left
  empty — an empty list would mean the opposite of the chosen mode. Choosing to
  ask turns the detection setting on, since leaving it off would make the
  choice mean "use the built-in families only".
- `defaultEffortLevel` states what the endpoint applies to a request naming no
  effort. It is meaningful only alongside `effortLevels` and must be one of
  them; a list stating nothing is no list at all, which restores the advertised
  or built-in levels.
- A selected level is sent, and only a selected level: a turn that states no
  effort leaves the endpoint's own default in place. A level the model does not
  list snaps down to the nearest listed one, never up, so a session carrying an
  effort from another model cannot buy more thinking than was asked for.
- What each transport can say differs. Claude Gateway carries effort as the
  Anthropic `output_config.effort`, whose values are the named levels alone:
  there is no "none", so thinking cannot be turned off over that transport even
  for a model that accepts it. CodexOSS passes Codex's
  `model_reasoning_effort`, which becomes the Responses API `reasoning.effort`
  and does carry "none", so thinking-off is expressible there.
- DeepSeek V4 is the family YA ships knowing. Its chat encoder collapses seven
  request values onto four behaviors — `none` off, `minimal`/`low`/`medium` low,
  `high`/`xhigh` high, `max` max — and thinks at high when a request states
  nothing. Only the levels reaching a distinct behavior are offered (low, high,
  max), so no two menu entries do the same thing.

### Counting tokens

- `POST /api/settings/gateway-services/count-tokens` counts a prompt or a
  conversation with the serving endpoint's own tokenizer. It is superuser-only
  and takes `model` with either `messages` and an optional `system`, or a raw
  `prompt`. `serviceId` names the service; without it the model id must resolve
  to one, qualified or from the last catalog read. It accepts no address, so it
  reaches only configured services.
- Messages go to Anthropic's `/v1/messages/count_tokens` first and then to
  vLLM's `/tokenize`, where `system` becomes the first message. A raw prompt
  goes only to `/tokenize`, because the Anthropic route counts a whole request.
- An answer is `counted: true` with `inputTokens`, the `source` route, and
  `maxModelLen` when `/tokenize` answered. An endpoint that cannot be reached or
  serves neither route gives `counted: false`, never an estimate.
- A route an endpoint does not serve is left alone for 30 minutes, or until the
  services list changes. That is remembered per model, since vLLM also answers
  404 for a model it does not have, and per API key, so one entry's answer does
  not stand for another at the same address. A refusal or an outage is not
  remembered.
- A redirect is refused rather than followed, so a prompt reaches only the
  configured address.
- Turns never count tokens. The context display uses the usage each provider
  reports, which is already exact for a finished turn, so a count before each
  turn would add a request and its latency without improving it. No client
  control uses the route yet; one that does needs its own capability.

### Harness narrowings

- `disableAgent` and `disablePlanMode` are per-entry overrides that inherit the
  server-wide settings when unset. They exist because a gateway-served model is
  often weaker at delegation and plan-mode protocol, which is a fact about one
  model server rather than about every gateway at once.

### CodexOSS

Codex OSS starts `codex app-server --listen stdio://` with the provider pinned
at launch. A scoped continuation validates the original native rollout before
resolving the route or acquiring the installation lease.
See [Codex session ownership](codex-sessions.md#scoped-codex-oss-continuation).

- Codex OSS lists `/v1/models` for services with `codexEnabled`. A gateway launch
  sets TOML-quoted `model_providers.<key>.name`, `base_url`, `wire_api` and
  `model_provider` overrides. The provider key matches the terminal export
  (`ya_<service id>`, with hyphens replaced by underscores). YA passes model ids
  as JSON-RPC strings after removing any service qualification. For a new
  thread, `model_provider` matches the selected service's exported key.
- The native thread and its turns use that endpoint until explicitly restarted.
  A same-service model change can apply live. A cross-service change resumes
  the thread in a new app-server. Codex requires the saved provider key on
  resume, so YA configures that key with the newly selected endpoint for this
  process. The rollout's key remains intact. Hosted replacements require a
  verified scoped continuation source before YA stops the owner. Auto-stop
  counts the actual launch service regardless of the native key or subsequent
  catalog changes.
- A gateway resume checks the live catalogs for the requested model or the
  last model recorded in the rollout. A unique catalog match wins. The saved
  provider key can break a tie or recover the last model's route when that
  service's catalog is unreachable. Qualify the model to select a service
  explicitly.
- Native forks work for gateway and built-in local threads, including at a
  completed turn boundary. A fork keeps the rollout's saved provider key and
  binds that key to the selected endpoint for the operation. A thread saved
  under built-in Ollama or LM Studio cannot fork onto a service requiring a
  key. Start a new session on that service to use its credentials.
- A side-session recap can select a qualified gateway model or use the first
  available model when the selection is unset or no cheap model is found.
  A fork-backed recap, retitle, or handoff summary uses the archived
  generator's native history and stays on the endpoint selected for the
  fork. If a built-in local fork's saved model cannot be recovered, an
  unqualified helper model stays on the built-in endpoint. A qualified model
  for an unavailable service fails before starting a helper. Fork-backed
  helpers can be cancelled and have a bounded turn timeout.
- Both helper modes request low effort, or the nearest supported level, only
  when the selected model offers effort. Where the model offers no effort,
  the helper suppresses Codex's bundled model default and uses the gateway's
  declared or reported context window when available. Clearing inherited
  effort, including effort from `config.toml`, requires Codex's experimental
  app-server API. The service key
  travels via `CODEX_GATEWAY_API_KEY` and is redacted from YA's app-server
  diagnostics and errors.
- Selected effort snaps to the model's advertised or configured levels.
  Disabling thinking sends `none` where supported and the minimum level
  otherwise. Auto and a switch to a model without effort levels clear the
  prior effort on the next turn when app-server negotiates experimental API
  support. The endpoint determines how to apply the request.
- A new services-editor entry enables Codex OSS by default when saved with an
  endpoint. Existing saved choices and legacy single-gateway defaults still
  apply.
- With no service enabled for Codex OSS, new threads select the built-in
  Ollama or LM Studio provider through `-c model_provider=…`. A local thread
  can resume its saved model after services are added. A service-qualified
  selection switches it to that gateway.
  Built-in local threads consume no gateway usage lease. An OpenAI login is
  optional for both gateway and built-in launches.

## Compatibility

The `claude-gateway-services` capability gates the client's services editor.
Without it, the client asks for a server update and makes no gateway endpoint
write. The single URL and start-command form was removed on 2026-12-22 at its
90-day sunset. The server keeps the older `claudeGateway*` settings mirrored to
the default entry for clients that still write them.

## Launches never edit the user's provider config

A launch writes nothing. (The opt-in terminal export is a separate act, and its
pi half is the one place YA does merge into a CLI's own file — see above.)
Claude Gateway supplies its transport through the Claude SDK's per-launch
flag-settings layer and the child environment; CodexOSS
passes `-c model_providers.<key>.…` overrides on the command line. A YA session
therefore cannot disturb a concurrently running TUI.

## Terminal export

`settings.gatewayServiceExportEnabled` is an opt-in, default-off setting that
publishes the configured services for the provider CLIs, so the same models are
selectable from a plain terminal session.

- pi is the one exception to the rule below, because pi gives no way to keep
  it. `ModelConfig.load()` reads exactly one registry, `<agent dir>/models.json`,
  and `PI_CODING_AGENT_DIR` relocates the whole agent directory — auth,
  sessions and settings with it — rather than the registry alone (verified
  against installed Pi 0.85.1). The export therefore merges into the user's own
  file: every provider named `ya-<service id>` belongs to YA and is rewritten or
  removed with the services list, and every other key is preserved. What the user
  wrote is copied once to `models.json.ya-backup` before YA rewrites it. That
  copy never includes a `ya-` provider, which could hold a key long after its
  service gave it up, and a registry holding nothing else is not copied. Exports
  run one at a time, and a catalog refresh uses the settings current when it
  writes, so it cannot restore a withdrawn key. pi accepts
  comments and trailing commas in that file; a registry YA cannot read, or
  cannot parse as plain JSON, is left alone rather than rewritten from a guess,
  with a logged warning when YA had providers to write or withdraw. That never
  fails startup, a settings save, or a catalog read. With the export off, a
  registry that names no `ya-` provider is not parsed at all, and no registry
  is created where pi has none. The command is `pi --provider ya-<id>`.
- pi's registry states each model outright, so it can only name what an
  endpoint has advertised: it is refreshed from each catalog read, and a
  service whose catalog has not been read yet keeps the models pi was last
  told rather than being emptied.
- Pi receives `input: ["text", "image"]` for models whose row advertises image
  input in `modalities.input`, `input_modalities`, or
  `capabilities.supports.vision`. Otherwise it receives `input: ["text"]`.
  A service's `supportsVision` overrides this for every model it serves. The
  editor's **Supports vision** choice beside the output limit sets it: "As the
  endpoint advertises" leaves it unset, while "Yes" and "No" store `true` and
  `false`. Stock vLLM `/v1/models` omits image support, so a service dedicated
  to a vision model such as Qwen needs "Yes". The choice appears only when the
  server advertises `gateway-service-supports-vision`: servers before 0.15.2
  store the services list but drop this field. Until the version is known, or
  when support is absent, the editor hides the choice and never sets the field.
- A model with known effort levels is exported with `reasoning: true` and a
  `thinkingLevelMap` naming every Pi level: an accepted level maps to itself and
  any other, including Pi's `minimal`, to `null`. Pi therefore offers `xhigh` and
  `max` only where the endpoint accepts them, and moves a request for a withheld
  level to one it accepts instead of sending it. The levels are the ones
  [thinking effort](#thinking-effort) resolves for the model. `off` maps to
  `"none"` for a model family known to accept that. For any other model it is
  left unmapped: Pi still offers `off` but sends no effort, so the endpoint's own
  default applies and the model may still think. A model with no known levels
  gets `reasoning: false` and no map.
- Pi's `maxTokens` uses the service's `maxOutputTokens` when configured,
  otherwise the model's `capabilities.limits.max_output_tokens` or
  `max_output_tokens`. Without any of these values a reasoning model gets
  32,768, or half its context window when that is smaller, because thinking
  counts against the limit and Pi's own default (16,384 for a custom chat model)
  can end a turn mid-thought. A model with no known effort levels keeps Pi's
  default. vLLM's `max_model_len` describes the total context. Set
  `maxOutputTokens` explicitly when the endpoint allows a larger completion and
  omits the output limit from the catalog.
- Per enabled service, YA writes `$CLAUDE_CONFIG_DIR/ya-<id>.settings.json`
  carrying the transport environment, and — for a service CodexOSS may use —
  `$CODEX_HOME/ya-<id>.config.toml` carrying a `model_providers` entry. The
  commands are `claude --settings <that file>` and `codex -p ya-<id>`, and the
  settings UI states them verbatim per service.
- The Claude file also carries the window, because a terminal session gets no
  other statement of it: Claude assumes 200K for a model its catalog does not
  know, which would silently truncate a 252K local model. A declared context
  size becomes `CLAUDE_CODE_MAX_CONTEXT_TOKENS` plus the derived compaction
  window; with nothing declared, the file turns the assumption off rather than
  inventing a number.
- Both are YA-owned files distinct from the ones the user edits. `settings.json`
  and `config.toml` are never read, modified, or merged: Claude loads the extra
  file through `--settings`, and Codex layers the profile through `-p`.
- A service's API key is written into each export: `ANTHROPIC_AUTH_TOKEN` for
  Claude, `experimental_bearer_token` for Codex, `apiKey` for pi. Every file is
  readable by its owner alone. pi treats `$NAME` as a variable and a leading `!`
  as a shell command, so YA writes those characters escaped. A changed or
  cleared key reaches pi's registry at once, without waiting for a catalog read.
- The export re-syncs whenever the services list is known or changes, not only
  when the setting is toggled. Each file is written to a temporary path and
  renamed, since the directory is shared with a tool the user runs.
- Files for services that disappear are removed, and turning the setting off
  removes everything the export wrote. Only files carrying YA's managed marker
  are ever deleted, so a hand-written file that happens to match the naming is
  left alone.
- `GET /api/settings` reports the resolved `gatewayServiceExportPaths` so the
  client can state exact commands; it is server-derived and never accepted from
  a client.
