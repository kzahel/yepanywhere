# Codex Session Index Memory Spikes

Status: Implementation chunk 4 landed 2026-06-30 and was measured against a
real cold YA index over the local provider histories. Codex summary reads now
stream JSONL instead of materializing full transcript entries, and summary-index
cache misses now pass through a global parse queue with warmup progress/status.
Claude summary reads now stream into compact DAG nodes instead of retaining full
raw message arrays. The remaining measured peak is mainly from very large
individual JSONL lines, Codex summary streams in the same cold run, and V8 heap
retention after cold fills.

Progress:

- [x] Reconstructed the reload/OOM window from server logs.
- [x] Verified that Codex project/session metadata scanning is first-line and
  discovery-index-backed in the observed window.
- [x] Verified that whole-file JSONL `readFile -> trim -> split` belongs to the
  Codex session reader, not the metadata scanner.
- [x] Measured current `~/.codex/sessions` size distribution against the local
  history that triggered the issue.
- [x] Ran a standalone memory probe against the active rollout and one large
  mclone rollout.
- [x] Ran a low-risk warm `/api/inbox` concurrency probe against the current
  server.
- [x] Add production-quality instrumentation around summary-index cache misses,
  reader parse phases, and entry-cache retention.
- [x] Stop summary-only Codex reads from populating the full transcript
  `entryCache`.
- [x] Keep intentional session detail loads cache-backed by building the detail
  response summary from the same cached entry read.
- [x] Add a focused regression test for summary-read non-retention.
- [x] Validate with server build and focused reader/index tests.
- [x] Decide and land the first implementation chunk.
- [x] Checked whether Claude and other provider readers have the same
  summary-index cold-fill shape.
- [x] Replace summary reads with a streaming Codex summary parser.
- [x] Run a post-chunk-2 cold-index harness against a temporary
  `YEP_DATA_DIR` and the real local provider histories.
- [x] Replace Claude summary reads with a compact DAG summary parser.
- [ ] Bound `CodexSessionReader.entryCache` by byte budget and session count.
- [x] Decide whether a parse queue is still needed after the streaming-summary
  cold-index harness.
- [x] Add a summary parse queue/semaphore with cold-index progress/status.
- [x] Expose cold summary-index progress through structured logs and a status
  endpoint.
- [ ] Add optional/default non-blocking startup warmup, if the route-triggered
  queue still leaves first-use UX too opaque.
- [ ] Isolate summary parsing from the app-server heap for pathological
  single-line JSONL files.

## Incident

Clicking the dev reload banner's `Reload Server` button around
2026-06-30 11:43:24 CEST restarted the server. The new server process then
hit a V8 heap OOM near 4 GB roughly 20-25 seconds later.

Observed log sequence:

- 2026-06-30 11:43:24.864 CEST: old process pid `37659` logged
  `[ServerAdmin] Restart requested via API`.
- 2026-06-30 11:43:27.739 CEST: new process pid `16671` served session detail
  for mclone session `019f17c7-cf36-7c83-8033-2a41b2b95a5d`.
- 2026-06-30 11:43:27-11:43:49 CEST: pid `16671` logged repeated
  `CODEX_SCANNER` slow scans, all with `discoveryIndexHits: 1145` and
  `firstLineReadsPlain: 0`.
- 2026-06-30 11:43:48.665 CEST: session detail for the same mclone session had
  `projectMs: 2029.5`, `readMs: 75.2`, and `totalMs: 2384.1`.
- The crashing stack included `StringPrototypeTrim`, matching the whole-file
  JSONL reader path.

The reload button itself is not heavy: the client posts to `/server/restart`,
and the server marks reload requested and exits after a short delay. The risky
work is what reconnecting clients ask the new process to do immediately after
restart.

## Confirmed Code Paths

Metadata discovery:

- `CodexSessionScanner.scanAllSessions()` enumerates rollout files and calls
  `readSessionMeta()` in batches of 50.
- `readCodexRolloutMetadata()` first checks `SessionDiscoveryIndex`.
- On cache miss, plain JSONL metadata uses `readFirstLine()`, a bounded partial
  read.

Whole-file transcript parsing:

- `CodexSessionReader.getSessionSummary()` calls `readEntries()`.
- `CodexSessionReader.getSession()` calls `getSessionSummary()` and then
  `readEntries()` again, usually hitting the same reader's entry cache.
- `readEntries()` cold path calls `readJsonlLines()`.
- `readJsonlLines()` does:

```ts
const raw = await readUtf8File(filePath);
return stripBom(raw).trim().split("\n");
```

Summary-index fan-out:

- `/api/inbox` fetches sessions from all projects in parallel.
- `listSessionsForSource()` uses `SessionIndexService.getSessionsWithCache()`
  when available.
- `SessionIndexService.runFullValidation()` enumerates files, stats them, and
  calls `reader.getSessionSummary()` for every summary cache miss.
- Codex summary indexes are scoped by `codex::<sessionsDir>::<projectPath>`.
  Different project paths therefore have separate summary indexes and separate
  reader instances.
- `app.ts` globally caches up to 500 reader instances. `CodexSessionReader`
  has an unbounded `entryCache` per instance.

This means a cold or stale Codex summary index can parse and retain many full
rollouts during a session-list request, even when the visible page is only one
session.

## Current Local History

Measured on 2026-06-30:

- `~/.codex/sessions`: 1146 rollout files, about 4.46 GB total.
- Top project buckets by total rollout bytes:

| cwd | files | total MB | >20 MB | >50 MB | largest MB | rough 3.1x retained heap |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `/Users/kgraehl/code/webvam` | 159 | 1282.0 | 15 | 6 | 173.3 | 3974.2 MB |
| `/Users/kgraehl/code/mclone` | 140 | 1092.9 | 17 | 3 | 74.2 | 3388.0 MB |
| `/Users/kgraehl/code/playbox` | 194 | 794.0 | 12 | 1 | 86.8 | 2461.3 MB |
| `/Users/kgraehl/code/yepanywhere` | 351 | 529.1 | 1 | 0 | 34.0 | 1640.4 MB |

The active session from the incident was not large enough by itself to explain
a 4 GB heap:

- path:
  `~/.codex/sessions/2026/06/30/rollout-2026-06-30T11-06-38-019f17c7-cf36-7c83-8033-2a41b2b95a5d.jsonl`
- size: 7.3 MB
- lines: 661
- max line: 1.6 MB
- first `session_meta` line: 21,971 bytes

## Memory Probe

A standalone Node `--expose-gc` probe reproduced the cold reader shape:

1. `fs.readFileSync(file, "utf8")`
2. `trim().split("\n")`
3. `JSON.parse()` every line into entries
4. run a local equivalent of Codex entry dedupe keys
5. retain parsed entries as the reader cache would

Results:

| file | size | RSS peak | heap after parse | heap after GC retaining entries |
| --- | ---: | ---: | ---: | ---: |
| active incident session | 7.3 MB | 83.2 MB | 25.5 MB | 25.3 MB |
| large mclone rollout | 74.2 MB | 508.9 MB | 231.1 MB | 231.1 MB |

The large rollout retained about 3.1x its file size as parsed heap, before
counting reader-instance overhead, concurrent requests, normalized session
objects, response construction, or V8 fragmentation.

The dedupe key path is also a potential transient amplifier because it builds
Set keys from full message text for selected `response_item` and `event_msg`
entries.

## Provider Parity Check

Checked on 2026-06-30 before implementation chunk 2.

Claude:

- `ClaudeSessionReader.getSessionSummaryFromDir()` reads the whole JSONL file,
  trims and splits it, parses every line into `ClaudeSessionEntry[]`, builds a
  DAG with `buildDag(messages)`, then derives active-branch title, message
  count, model, context usage, and recent-agent text.
- `ClaudeSessionReader` does not have a full-transcript `entryCache` equivalent.
  Its parsed messages are local to the summary/detail call and should be
  collectible after the request.
- The risk is therefore transient cold-fill memory and CPU, not indefinite
  retention from an unbounded reader cache.
- Exact Claude summaries are harder to make purely rolling than Codex summaries
  because active-branch selection depends on `uuid`/`parentUuid`, branch tips,
  timestamps, progress-message exclusions, compaction boundaries, and active
  branch context usage. A compact DAG parser can still retain much less than the
  full raw transcript by storing only per-node summary fields needed for branch
  selection and summary derivation.

Local Claude history snapshot:

- `~/.claude/projects`: 3277 JSONL files, about 2.7 GB total.
- Largest project bucket:
  `/Users/kgraehl/.claude/projects/-Users-kgraehl-code-jstorrent`, 1164 files,
  about 1079.8 MB total, largest file about 61.6 MB.
- Other large buckets include webvam at about 444.3 MB and yepanywhere at about
  357.8 MB.

Gemini:

- `GeminiSessionReader.getSessionSummary()` reads and parses the whole Gemini
  session JSON file for summary fields.
- This has the same cold-fill class, although the storage format is not JSONL
  and local sizing was not the incident driver.

OpenCode/Grok/Pi:

- OpenCode's SQLite reader is more selective for summaries. The legacy
  file-backed OpenCode path reads per-session and per-message JSON files, but it
  is not the same single huge JSONL transcript path.
- Grok summaries use a small native `summary.json`; full `updates.jsonl` parsing
  is for detail.
- Pi parses JSONL and keeps a parsed-session cache keyed by file/mtime; that is
  a separate provider-specific retention concern, but not the Codex
  `entryCache` issue.

Conclusion:

- The summary cold-fill fix should become a provider-reader hardening theme.
- Start with Codex because it caused the observed incident, its summaries are
  linear, and it still has the largest local rollout bucket.
- Follow with a Claude compact-DAG summary parser because local Claude history
  is also multi-GB and the shared session index calls every provider's
  `getSessionSummary()` on cache misses.
- Keep the `entryCache` byte/session cap Codex-specific unless another provider
  shows equivalent long-lived parsed-transcript retention.

## Inbox Probe

Current on-disk indexes are warm, so live `/api/inbox` no longer reproduces the
cold failure.

Measured against the running local server on 2026-06-30:

- before probe: pid `19778` RSS about 3515 MB.
- six concurrent `GET /api/inbox` calls: all 200, about 96-128 ms, 2238 bytes.
- after probe: RSS about 3526 MB.

Interpretation:

- Warm inbox is fast and does not show an obvious incremental spike.
- The current process is already retaining several GB, which is consistent
  with retained reader/session state rather than a purely transient scanner
  spike.
- A faithful cold reproduction needs a temp data directory or forced summary
  index misses, not the current warmed live process.

## Hypotheses

### Scanner Reads Whole Files

Status: unlikely for the observed scanner logs.

The scanner logs during the crash window show 1145 discovery-index hits and no
first-line reads. Source inspection confirms scanner metadata discovery is
first-line-only on misses. Scanner duration can still be noisy because many
stats and project enumerations happen under reconnect load, but it is not the
path matching `StringPrototypeTrim`.

### Visible Session Detail Alone OOMed

Status: unlikely.

The visible incident session is 7.3 MB and retained about 25 MB in the probe.
It can contribute to post-restart pressure, but it is not a standalone 4 GB
explanation.

### Reconnect/Inbox Triggered Broad Codex Enumeration

Status: supported.

Logs around the restart show `CODEX_READER` scans for roughly 20 project paths.
The shared metadata scan coalesces well, but each project path has its own
summary index and reader cache. `/api/inbox` explicitly fans out over projects
in parallel.

### Cold/Stale Summary Index Parsed Many Large Rollouts

Status: plausible and high-risk.

`SessionIndexService.runFullValidation()` calls `reader.getSessionSummary()` for
every summary cache miss. For Codex, `getSessionSummary()` currently parses the
whole rollout through `readEntries()`, and `readEntries()` caches parsed entries.
On this local history, a full cold summary pass for mclone alone can plausibly
retain multiple GB.

The missing evidence is per-request summary-index cache-miss bytes and per-file
parse memory. Current logs only expose scanner metrics by default; session-index
perf logging is env-gated and does not include byte totals.

### Unbounded Entry Cache Retained the Spike

Status: strongly supported.

`CodexSessionReader.entryCache` is an unbounded `Map`, and `app.ts` keeps reader
instances in a global reader cache. The live process remained around 3.5 GB RSS
after the crash/restart sequence and after warm inbox requests.

## First Changes To Consider

### 1. Add Targeted Instrumentation

This is the safest first chunk.

Add structured metrics for:

- `SessionIndexService` full validation:
  - scope key, provider/source, project id;
  - mode: fast, incremental, full;
  - file count, cache-hit count, cache-miss count;
  - cache-miss total bytes and top N largest misses;
  - parse calls, parse duration, save duration;
  - `process.memoryUsage()` at start/end and optionally around high-byte parses.
- `CodexSessionReader.readEntries()` cold path:
  - session id, file size, line count, max line length;
  - read, split, parse, dedupe, cache-store durations;
  - heap/RSS deltas;
  - whether the read is for summary or detail.
- `CodexSessionReader.entryCache`:
  - entry count, cached session count, approximate cached bytes;
  - evictions once bounded caching exists.

Acceptance:

- One restart/reconnect run can answer whether OOM was caused by scanner
  metadata, summary-index cache misses, detail reads, or retained entry cache.
- The existing `SESSION_INDEX_LOG_PERF=true` path reports byte totals, not just
  `parseCalls`.

### 2. Stop Summary Reads From Retaining Full Entry Arrays

This is the clearest behavioral fix.

`getSessionSummary()` needs summary fields, not a reusable full transcript
cache. Before implementation chunk 1 it paid the full parse cost and stored
parsed entries in `entryCache`. It now skips cache writes for summary reads, but
it still goes through `readJsonlLines()` and materializes a full
`CodexSessionEntry[]` before deriving the summary. Add a summary-only path that
either:

- parses entries without storing them in `entryCache`; or
- streams JSONL records and computes summary state incrementally.

Streaming is more realistic for summaries than for full detail normalization and
is now the preferred next step. Title, full title, message count, model,
provider, launch turn context, context usage, and parent metadata can be tracked
while walking the file. Full detail loading may still need more
ordering/deduplication context and can remain a separate problem.

Acceptance:

- A cold summary-index validation can parse large rollouts without retaining
  parsed transcript arrays after each summary is cached.
- Session detail still benefits from entry caching where it is intentionally
  loading a transcript.

### 3. Bound `CodexSessionReader.entryCache`

Unbounded per-reader transcript caching is unsafe with multi-GB histories.

Add an LRU or byte-budgeted cache, preferably shared in policy across provider
readers:

- cap by approximate retained bytes and session count;
- treat active/owned visible sessions as more cache-worthy than old summaries;
- expose cache stats in logs or a debug endpoint;
- clear or shrink caches under memory pressure if Node reports high heap usage.

Acceptance:

- Loading several historical large sessions cannot permanently pin several GB
  in one server process.
- Cache behavior is visible enough to debug future regressions.

### 4. Add a Memory-Aware Parse Queue

This addresses concurrent spikes.

The existing coalescing dedupes identical loads, but inbox and global session
routes can trigger different project scopes at the same time. Add a shared
queue/semaphore for expensive whole-file JSONL parses:

- global or per-provider-root concurrency limit, initially 1;
- optional byte-aware scheduling so huge files do not run together;
- request coalescing by file identity for identical parse work;
- ability to prioritize visible session detail over background summary fill.

Acceptance:

- A restart/reconnect burst cannot launch many large JSONL parses at once.
- Visible session detail is not starved behind low-priority inbox backfill.

### 5. Make Cold Summary Index Fill Incremental

This is larger because it changes list freshness behavior.

For an empty or obviously cold summary index over a huge provider tree, avoid
parsing every miss synchronously in `/api/inbox`:

- return known summaries immediately when available;
- parse recent or small files first;
- schedule older/larger misses in a background fill queue;
- mark the response/index as partial in internal diagnostics;
- keep default user-visible completeness for normal warmed operation.

This should be designed carefully because YA's default lists should remain
complete. Hidden recency filtering is not an acceptable silent default. An
explicit `SESSION_AUTO_ARCHIVE_DAYS`-style option can help some users, but it
does not replace safe default behavior.

### 6. Consider an Isolated Summary Parser Worker

This is a later hardening step.

A worker thread or child process can parse huge rollouts and return only summary
objects. A child process gives the strongest isolation because its heap can be
released when it exits and an OOM is less likely to take down the app server.

Trade-off:

- More robust against pathological files and V8 fragmentation.
- More moving parts, serialization overhead, and cancellation complexity.

## Stress Plan

Use three levels, in order:

1. Standalone parser harness:
   - parse selected real local rollout files;
   - record phase timings and memory;
   - cap file sets at first, then scale to top-N project buckets.
2. App-level cold-index harness:
   - run YA against a temporary data directory with empty indexes;
   - enable session-index and reader parse instrumentation;
   - request `/api/inbox` and `/api/sessions`;
   - compare peak RSS and response behavior before/after fixes.
3. Live warm-path regression:
   - repeat small concurrent `/api/inbox` probes on the normal dev server;
   - verify warmed requests stay fast and do not grow retained RSS over time.

Do not use the current warmed live process as the primary cold reproducer. It is
already high-RSS and its current indexes are hot.

## Suggested First Chunk

Start with instrumentation plus summary-read non-retention.

Reasoning:

- Instrumentation removes the remaining uncertainty around exact cache-miss
  bytes and per-file parse memory.
- Summary-read non-retention is directly connected to the measured 3.1x heap
  amplification and does not require changing user-visible list semantics.
- A parse queue is valuable, but it is easier to tune once the logs show how
  much parsing occurs and which routes initiate it.

Initial acceptance target:

- With empty temporary summary indexes over the current local Codex history,
  `/api/inbox` should not retain parsed entries for summary-only cache fills.
- Peak memory during cold fill should be bounded by the largest active parse
  plus normal app overhead, not by the sum of all historical rollouts parsed so
  far.
- Warm `/api/inbox` behavior should remain at roughly current speed.

## Implementation Chunk 1

Implemented 2026-06-30:

- `CodexSessionReader.getSessionSummary()` now reads entries with
  `cache: false`, so summary/list/index paths no longer populate
  `entryCache`.
- `CodexSessionReader.getSession()` now reads detail entries once with
  `cache: true` and builds the response summary from those same entries,
  avoiding a summary read followed by a detail reread.
- `CodexSessionReader.getAgentMappings()` now uses non-retaining entry reads
  because it scans historical sessions for metadata rather than intentionally
  loading transcripts for display.
- `CodexSessionReader.getEntryCacheStats()` exposes entry-cache session count,
  source bytes, and entry count for tests and diagnostics.
- `CODEX_READER_LOG_PARSE=true` logs `codex_entry_read` metrics with purpose,
  cache mode/status, file size, phase timings, memory deltas, and entry-cache
  stats. Slow entry reads also log without the env gate.
- `SESSION_INDEX_LOG_PERF=true` session-index logs now include structured
  `session_index_perf` fields for total files, cache hits/misses, miss bytes,
  and the largest cache misses.

Validation:

```bash
pnpm --filter @yep-anywhere/server build
pnpm --filter @yep-anywhere/server test -- \
  test/sessions/codex-reader.test.ts \
  test/indexes/SessionIndexService.test.ts
```

Result:

- Server build passed.
- Focused reader/index tests passed: 41 passed, 1 skipped.

Next recommended chunk:

- Completed by implementation chunk 2. The next recommended code chunk is the
  Claude compact-DAG summary parser; run the Codex cold-index harness when
  measuring before/after memory behavior or before tuning cache limits.

## Concrete Implementation Steps

### Chunk 2: Streaming Codex Summary Parser

Priority: highest.

Goal:

- Make `CodexSessionReader.getSessionSummary()` avoid whole-file
  `readFile -> trim -> split`, full `CodexSessionEntry[]` allocation, and
  transcript dedupe work.
- Keep `getSession()` on the existing full-entry path because visible detail
  loading still needs normalized transcript data and append caching.

Implementation shape:

- Add a Codex JSONL streaming/line-iteration helper for plain rollout files.
  Either extend it to compressed rollouts immediately, or explicitly fall back
  to the current non-caching path for compressed files until zstd streaming is
  implemented.
- Parse one line at a time with `parseCodexSessionEntry()` and update rolling
  summary state instead of pushing entries into an array.
- Track the first `session_meta` entry for id, created time, source,
  originator, CLI version, parent/fork id, and model-provider fallback.
- Track user-turn provenance with a one-entry lookbehind:
  - remember a user-role `response_item` until the next parsed entry;
  - an immediately following `event_msg.user_message` witnesses one real user
    turn and supplies the title text, while the response remains the rich
    transcript payload;
  - exclude marked provider-context responses from the legacy fallback;
  - if the rollout has no user-message events, preserve unrecognized user-role
    responses as legacy turns.
- Count each witnessed or legacy-fallback user turn once, plus assistant-role
  response messages. Do not count both sides of a response/event pair or any
  hidden provider-context response.
- Track last `turn_context.payload.model` for the model, first `turn_context`
  for launch approval/sandbox policy, and latest usable `token_count` for
  context usage. Compute provider and context-window fallback after the scan so
  they use final model/provider state.
- Add a `codex_summary_stream` metric, or equivalent `codex_entry_read`
  replacement, with file size, line count, max line length, parse duration, and
  memory deltas.

Acceptance:

- Summary path does not call `readJsonlLines()` for plain rollout files.
- Summary path never writes to or grows `entryCache`.
- Tests compare streaming summaries against the existing entry-array summary
  behavior for title, message count, model, context usage, provider, parent id,
  approval policy, and sandbox policy.
- Tests cover mixed `event_msg.user_message` and `response_item` user messages
  so the duplicate-count/title rules stay stable.
- Empty temporary summary indexes over large local Codex history no longer show
  `codex_entry_read` events with `purpose: "summary"` for plain files.

Validation:

```bash
pnpm --filter @yep-anywhere/server test -- \
  test/sessions/codex-reader.test.ts \
  test/indexes/SessionIndexService.test.ts
pnpm --filter @yep-anywhere/server build
```

Then run a cold-index harness with a temporary data directory:

```bash
SESSION_INDEX_LOG_PERF=true \
CODEX_READER_LOG_PARSE=true \
YEP_DATA_DIR=/tmp/ya-cold-index-streaming \
pnpm --filter @yep-anywhere/server dev
```

Request `/api/inbox` and at least one project session-list route after startup.
Record peak RSS, summary-index miss bytes, summary parse durations, and whether
any summary path still uses `readJsonlLines()`.

## Implementation Chunk 2

Implemented 2026-06-30:

- Added `iterateJsonlLines()` in the JSONL utility layer so callers can stream
  plain and zstd JSONL lines without materializing the full file string or a
  full line array.
- `CodexSessionReader.getSessionSummary()` now builds summaries from streaming
  state instead of calling `readEntries()` / `readJsonlLines()`.
- The streaming summary state tracks only session metadata, first launch
  context, title candidates, message counters, latest model, and latest usable
  token-count context candidate.
- Summary duplicate suppression is preserved for exact duplicate user/assistant
  message records, but uses fixed-size hashes instead of storing full message
  text as Set keys.
- Detail, subagent, and agent-mapping reads still use the existing full-entry
  path; visible session detail still benefits from append caching.
- Added `codex_summary_stream` metrics with file size, line count, parsed and
  deduped entry counts, duplicate skips, max line length, memory deltas, and
  current entry-cache stats.
- Added a regression test that compares streaming summary output against the
  full detail-summary path for title selection, duplicate handling, message
  count, provider/model, parent/source metadata, approval/sandbox policy, and
  context usage.

Validation:

```bash
pnpm --filter @yep-anywhere/server test -- \
  test/sessions/codex-reader.test.ts
pnpm --filter @yep-anywhere/server test -- \
  test/indexes/SessionIndexService.test.ts
pnpm --filter @yep-anywhere/server build
pnpm lint
pnpm --filter @yep-anywhere/server test
```

Result:

- Focused Codex reader tests passed: 19 passed, 1 skipped.
- Focused session-index tests passed: 23 passed.
- Server build passed.
- `pnpm lint` exited 0; it still reports the existing unrelated advisory items
  in `packages/server/src/routes/sessions.ts` and
  `packages/server/test/augments/task-list-augments.test.ts`.
- Full server test suite passed: 154 files, 2356 passed, 6 skipped.

## Cold-Index Harness After Chunk 2

Ran on 2026-06-30 with a temporary YA data directory and the real local
provider histories:

```bash
PORT=4500 \
MAINTENANCE_PORT=0 \
YEP_DATA_DIR=/tmp/ya-cold-index-cCXtKp \
LOG_TO_FILE=true \
LOG_LEVEL=info \
SESSION_INDEX_LOG_PERF=true \
CODEX_READER_LOG_PARSE=true \
pnpm --dir packages/server run dev
```

The temporary data dir forced cold YA summary indexes while preserving the real
provider stores:

- `/Users/kgraehl/.codex/sessions`
- `/Users/kgraehl/.claude/projects`
- `/Users/kgraehl/.gemini/tmp`

Cold `/api/inbox` result:

- HTTP 200 in 32.8 seconds, 8507 bytes.
- Response tiers: 0 needs-attention, 0 active, 6 recent-activity, 13 unread-8h,
  8 unread-24h.
- Server RSS sampled from about 378 MB before the request to a 1.50 GB peak.
- RSS immediately after the request was about 683 MB.
- The run wrote 56 summary index files containing 4421 cached sessions:
  3271 Claude, 6 Claude-Ollama, and 1144 Codex.

Warm `/api/inbox` against the same temp data dir:

- HTTP 200 in 0.75 seconds, 8507 bytes.
- Same response-tier counts as the cold request.
- RSS samples stayed around 440 MB during the warm request.

Codex reader metrics from `codex_summary_stream`:

- 1147 streamed summary reads.
- About 4.50 GB of rollout bytes streamed.
- About 1.52 million JSONL lines parsed.
- Aggregate Codex summary parse duration was about 124 seconds while the cold
  request completed in 32.8 seconds, proving multiple project-scope summary
  streams were running concurrently.
- Largest rollout streamed: 173.3 MB.
- Largest single JSONL line: 32.2 MB.
- Slowest single summary stream: 5.4 seconds.
- Highest recorded RSS after a Codex stream: 1.55 GB.
- Highest recorded heap after a Codex stream: 1.23 GB.
- `entryCache.sessions` stayed at 0 for every Codex summary stream.
- The run produced 0 `codex_entry_read` events, so plain Codex summary-index
  cold fill did not call the full-entry reader.

Largest Codex project buckets during the cold run:

| project | sessions | streamed MB | aggregate parse ms | largest file MB | largest line MB |
| --- | ---: | ---: | ---: | ---: | ---: |
| `/Users/kgraehl/code/webvam` | 159 | 1282.0 | 21723 | 173.3 | 32.2 |
| `/Users/kgraehl/code/mclone` | 141 | 1118.0 | 26854 | 74.2 | 9.8 |
| `/Users/kgraehl/code/playbox` | 194 | 794.0 | 24175 | 86.8 | 15.7 |
| `/Users/kgraehl/code/yepanywhere` | 351 | 541.6 | 16692 | 34.0 | 24.8 |

Interpretation:

- Implementation chunk 2 fixed the unbounded summary-retention mechanism for
  Codex. The cold run streamed multi-GB history with no summary-path
  `entryCache` growth and no full-entry summary reads.
- The remaining cold peak is still high enough to justify a concurrency cap.
  Streaming limits retained memory, but it does not prevent several project
  scopes from parsing huge files or huge individual lines at the same time.
- A parse queue is no longer conditional. It is the next direct mitigation for
  restart/reconnect bursts and cold `/api/inbox` fan-out.
- Startup should not block on cache warmth by default. First-run histories can
  take tens of seconds or minutes, and a startup blocker would leave the UI,
  restart/admin paths, and progress surfaces unavailable while the server looks
  dead. Prefer fast startup plus background warmup, with progress surfaced when
  a user-visible request is waiting on that work.
- `SessionIndexService` perf records were visible in the dev terminal during
  the run, but did not persist into `logs/server.log`. The service currently
  captures a module-scope logger, so if the module is imported before startup
  logger initialization, perf records can use the early console-only logger.
  Fix this before relying on file-log-only harness aggregation for
  `session_index_perf`.

### Chunk 3: Summary Parse Queue And Warmup Status

Priority: highest after the cold-index harness.

Goal:

- Prevent restart/reconnect bursts and cold `/api/inbox` fan-out from running
  many expensive provider summary parses at the same time.
- Keep warmed index reads fast and keep visible session detail higher priority
  than background summary fill.
- Make first-run and post-restart cold indexing observable in CLI/server logs,
  and optionally in the UI when a user-visible list is actually waiting.
- Keep default startup non-blocking; treat "server is listening" separately
  from "all summary indexes are warm".

Implementation shape:

- Add a small provider-summary parse scheduler/semaphore used by
  `SessionIndexService` around cache-miss `reader.getSessionSummary()` calls.
- Start with a conservative global or provider-root concurrency of 1 for
  summary-index cold fills, with an env override for measurement.
- Coalesce identical file/session summary parses when the same miss is requested
  concurrently.
- Keep the queue scoped to summary/index work first; do not route ordinary
  warmed cache reads through it.
- Represent cold summary-index work as progress-bearing jobs with stable scope
  keys, provider/source, project id, total files, completed files, cache hits,
  cache misses, bytes queued or parsed, active file count, elapsed time, and
  coarse ETA when enough samples exist.
- Start low-priority background warmup after startup for the same scopes normal
  inbox/session-list routes would request. Do not make this a startup blocker
  by default.
- When `/api/inbox` or session-list routes need a cold scope, attach them to
  the existing warmup job rather than launching duplicate parse work.
- Log periodic structured progress while a cold warmup job is active so
  `pnpm dev`, `pnpm start`, and packaged production runs show forward progress
  before the UI is usable.
- Add a lightweight status surface, either a dedicated
  `/api/session-index/status` endpoint or a route-attached status payload, so
  the client can show progress only when a list request is delayed or warmup has
  crossed a short threshold.
- Prioritize visible detail reads and explicit project/session views over
  background inbox backfill if they ever share the same scheduler.
- Fix the `SessionIndexService` logger capture so `session_index_perf` is
  persisted to the configured JSON log file as well as the dev terminal.
- Keep complete-list semantics by default. Do not silently return partial
  inbox/session lists unless a future explicit option or response contract marks
  the list as partial.
- Consider a later explicit deployment option, for example a
  `SESSION_INDEX_STARTUP_WARM=required`-style mode, for environments that want
  readiness to mean "summary indexes are warm." The default should remain
  background warmup.

Acceptance:

- A cold `/api/inbox` over the current real local histories still completes and
  writes complete summary indexes.
- Aggregate parse work may remain large, but sampled peak RSS is bounded by one
  or a small number of active summary parses instead of the full project fan-out.
- `codex_summary_stream` still reports `entryCache.sessions: 0` and
  `codex_entry_read` remains absent for plain Codex summaries.
- `session_index_perf` is present in `logs/server.log` for future harness
  aggregation.
- Cold warmup progress is visible in structured server logs, including file
  counts and byte progress.
- The client can determine whether summary indexes are warming and can display
  a progress indicator without triggering duplicate warming work.
- Server startup reaches the listening/admin state before full summary-index
  warmth unless an explicit non-default startup-warm option is enabled.
- Warm `/api/inbox` remains sub-second on the temp data dir after indexes are
  built.

## Implementation Chunk 3

Implemented 2026-06-30:

- `SessionIndexService` now wraps cold summary-index cache misses in a global
  FIFO/semaphore. The default concurrency is 1 and can be tuned with
  `SESSION_INDEX_SUMMARY_PARSE_CONCURRENCY`.
- Concurrent callers asking for the same summary parse share the same in-flight
  promise instead of launching duplicate provider reads.
- Cold full-validation and uncached dirty-session parses report progress as
  warmup jobs with file counts, cache hits/misses, parsed bytes, active and
  queued parse counts, and recent completed/failed job history.
- Active warmup jobs emit structured `session_index_warmup_progress` logs at a
  bounded interval. `SessionIndexService` now fetches the logger at call time so
  `session_index_perf` persists to `logs/server.log` after logger startup.
- `GET /api/session-index/status` returns current summary parse concurrency,
  global active/queued parse counts, active jobs, and recent jobs.
- Server config, CLI help, and environment settings now document
  `SESSION_INDEX_SUMMARY_PARSE_CONCURRENCY`.

Validation:

```bash
pnpm --filter @yep-anywhere/server test -- \
  test/indexes/SessionIndexService.test.ts
pnpm --filter @yep-anywhere/server test -- \
  test/routes/session-index.test.ts
pnpm --filter @yep-anywhere/server build
pnpm lint
pnpm --filter @yep-anywhere/server test
```

Result:

- Focused session-index tests passed: 24 passed.
- Focused session-index route tests passed: 1 passed.
- Server build passed.
- `pnpm lint` exited 0; it still reports the existing unrelated advisory items
  in `packages/server/src/routes/sessions.ts` and
  `packages/server/test/augments/task-list-augments.test.ts`.
- Full server test suite passed: 155 files, 2366 passed, 6 skipped.

Not implemented in this chunk:

- Automatic background startup warmup. The server still warms summary indexes
  on demand from inbox/session-list requests, but that demand is now bounded and
  observable. A startup warmup pass can reuse the same queue/status machinery if
  first-use latency remains a problem.
- A polished client progress bar. The status endpoint is the server contract
  the client can use later without triggering duplicate warming work.

## Cold-Index Harness After Chunk 3

Ran on 2026-06-30 with a temporary YA data directory and the real local
provider histories:

```bash
PORT=4501 \
MAINTENANCE_PORT=0 \
YEP_DATA_DIR=/tmp/ya-cold-index-queue-IY47sS \
LOG_TO_FILE=true \
LOG_LEVEL=info \
LOG_PRETTY=false \
SESSION_INDEX_LOG_PERF=true \
CODEX_READER_LOG_PARSE=true \
SESSION_INDEX_SUMMARY_PARSE_CONCURRENCY=1 \
pnpm --dir packages/server run dev
```

Cold `/api/inbox` result:

- HTTP 200 in 34.7 seconds, 8187 bytes.
- Response tiers: 0 needs-attention, 0 active, 7 recent-activity, 11 unread-8h,
  8 unread-24h.
- Server RSS sampled from about 343 MB before the request to a 1.72 GB peak.
- RSS after the request settled around 1.17 GB rather than returning to the
  pre-request baseline.
- `/api/session-index/status` samples showed `max_active_parses: 1`,
  `max_queued_parses: 20`, and `max_active_jobs: 21`.

Warm `/api/inbox` against the same temp data dir:

- HTTP 200 in 0.60 seconds, 8187 bytes.
- RSS samples stayed around 1.17 GB.

Log aggregation from `logs/server.log`:

- `session_index_perf` records now persist to file logs.
- 132 `session_index_warmup_progress` records were emitted.
- 1146 `codex_summary_stream` records streamed about 4.50 GB of Codex rollout
  data in aggregate.
- `codex_entry_read` count stayed 0 and `entryCache.sessions` stayed 0 for
  Codex summary streams.
- The global summary parse queue never exceeded one active parse.
- Codex summary streams still saw a 173.3 MB largest file and 32.2 MB largest
  line. The highest recorded RSS after a Codex stream was about 1.39 GB and the
  highest recorded heap after a stream was about 999 MB.

Provider aggregate from `session_index_perf`:

| provider | parse calls | cache miss MB | slowest scope ms | largest scope MB |
| --- | ---: | ---: | ---: | ---: |
| Claude | 3277 | 2708 | 33647 | 1079.8 |
| Codex | 1146 | 4505.9 | 14761 | 1282.0 |

Slowest/largest scopes:

- Claude `/Users/kgraehl/.claude/projects/-Users-kgraehl-code-jstorrent`:
  1164 parses, 1079.8 MB, 33.6 seconds.
- Claude yepanywhere: 628 parses, 357.8 MB, 29.0 seconds.
- Claude tilefun: 365 parses, 320.2 MB, 23.9 seconds.
- Claude webvam: 326 parses, 444.3 MB, 17.9 seconds.
- Codex playbox: 194 parses, 794.0 MB, 14.8 seconds.
- Codex mclone: 140 parses, 1111.6 MB, 10.8 seconds.
- Codex webvam: 159 parses, 1282.0 MB, 10.3 seconds.

Interpretation:

- The queue did what it was supposed to do: different project scopes no longer
  launch concurrent summary parses, and identical parse work can coalesce.
- Cold wall time stayed close to the prior unqueued run because the previous
  cold path was already CPU/IO heavy and the request still needed complete list
  semantics.
- Peak RSS did not improve, and warm RSS stayed high after the cold request.
  This shifts the next investigation away from Codex entry-cache retention and
  toward the remaining full-summary parsers, especially Claude's current
  whole-file `readFile -> trim -> split -> parse -> buildDag` path.
- Background startup warmup remains a UX improvement, not the primary memory
  mitigation. The core server-side primitive now exists; the next memory win is
  reducing what each Claude summary parse allocates.

### Chunk 4: Claude Compact-DAG Summary Parser

Priority: highest after the chunk-3 harness.

Goal:

- Make Claude summary-index cold fill avoid retaining full raw
  `ClaudeSessionEntry[]` objects and full message/tool content while computing
  the same `SessionSummary`.
- Preserve detail loading as-is until there is evidence that visible Claude
  detail reads, not cold summary fills, are the bottleneck.

Implementation shape:

- Add a Claude summary parser that walks JSONL lines and stores compact DAG
  nodes: uuid, parent uuid, line index, timestamp, type, progress exclusion,
  compact logical-parent metadata, first timestamp, first user-title candidate,
  model candidate, usage candidate, and last-agent excerpt candidate.
- Reuse the branch-selection semantics from `buildDag()`:
  - skip entries without uuid and progress nodes for branch selection;
  - choose tip by latest timestamp, then branch length, then line index;
  - follow `parentUuid` and compact-boundary logical parents;
  - keep the existing fallback for missing logical/progress parents.
- After selecting the active branch, derive conversation message count, latest
  model, context usage including compaction overhead, and recent-agent excerpt
  from compact node summaries.
- Compare compact summaries against current full-parse summaries in tests before
  replacing the production path.

Acceptance:

- Claude summary cold fill no longer builds a full raw message array for each
  miss.
- Tests cover rewinds/branches, compaction metadata, model changes, context
  usage, IDE metadata title filtering, and last-agent excerpt behavior.
- The compact parser intentionally remains a summary parser; `getSession()`
  still returns full raw messages.

## Implementation Chunk 4

Implemented 2026-06-30:

- Added a Claude summary-only parser that streams JSONL lines through
  `iterateJsonlLines()` instead of `readFile -> trim -> split`.
- The parser stores compact branch nodes keyed by UUID: parent UUID, logical
  compact parent, parsed-entry line index, timestamp, type, model, usage,
  compaction pre-token metadata, and bounded last-agent excerpt candidates.
- Branch selection mirrors `buildDag()` for summary purposes: progress rows are
  excluded from the DAG, tips are chosen by timestamp then branch length then
  line index, compact logical parents are followed, and missing progress/logical
  parents fall back to the previous parsed node by line order.
- `ClaudeSessionReader.getSessionSummary()` now uses the compact parser.
  Detail loading, subagent loading, visible transcript normalization, and
  fork/resume context still use the full raw message path.
- Added `CLAUDE_READER_LOG_PARSE=true` to emit `claude_summary_stream` metrics
  with file size, line count, parsed entry count, malformed line count, compact
  node count, max line length, parse duration, and memory before/after.
- Added focused reader tests for timestamp-selected active summary branches,
  Claude-Ollama provider inference, context usage fields, last-agent excerpts,
  and progress-parent fallback in summaries. Existing title, branch, and
  compaction tests continue to cover the production summary path.

Validation:

```bash
pnpm --filter @yep-anywhere/server test -- test/sessions/reader.test.ts
pnpm --filter @yep-anywhere/server build
pnpm --filter @yep-anywhere/server test
git diff --check
pnpm lint
```

Result:

- Focused Claude reader tests passed: 48 passed.
- Full server test suite passed: 155 files, 2370 passed, 6 skipped.
- Server build passed.
- `git diff --check` passed.
- `pnpm lint` exited 0; it still reports the existing unrelated advisory items
  in `packages/server/src/routes/sessions.ts` and
  `packages/server/test/augments/task-list-augments.test.ts`.

## Cold-Index Harness After Chunk 4

Ran on 2026-06-30 with a temporary YA data directory and the real local
provider histories:

```bash
PORT=4502 \
MAINTENANCE_PORT=0 \
YEP_DATA_DIR=/tmp/ya-cold-index-claude-XIsx3D \
LOG_TO_FILE=true \
LOG_LEVEL=info \
LOG_PRETTY=false \
SESSION_INDEX_LOG_PERF=true \
CODEX_READER_LOG_PARSE=true \
CLAUDE_READER_LOG_PARSE=true \
SESSION_INDEX_SUMMARY_PARSE_CONCURRENCY=1 \
pnpm --dir packages/server run dev
```

Notes:

- The cold and warm `/api/inbox` responses both completed. The shell harness was
  interrupted during cleanup because the package runner did not exit with the
  child server, so exact `curl` timing output was lost. Response file mtimes and
  sampler rows put cold completion at roughly 43 seconds and warm completion
  about one second later.
- Response tiers were stable: 0 needs-attention, 0 active, 6 recent-activity,
  13 unread-8h, and 6 unread-24h.
- The sampler recorded process-tree RSS from about 743 MB to a 1.80 GB peak,
  ending around 1.69 GB while a watcher-triggered parse was still active. These
  numbers are not perfectly comparable to earlier single-process RSS samples.
- `/api/session-index/status` samples still showed the queue limit holding:
  `max_active_parses: 1`, `max_queued_parses: 19`, `max_active_jobs: 20`.

Claude summary metrics:

- 3277 `claude_summary_stream` records.
- About 2.71 GB of Claude JSONL data streamed.
- Aggregate Claude summary parse duration was about 18.0 seconds.
- Largest Claude file streamed: 61.6 MB.
- Largest single Claude JSONL line: 60.0 MB.
- Slowest Claude summary stream: 7.45 seconds, for that 61.6 MB file with a
  60.0 MB line.
- Malformed Claude lines: 0.

Codex summary metrics in the same run:

- 1147 `codex_summary_stream` records.
- About 4.54 GB of Codex JSONL data streamed.
- Aggregate Codex summary parse duration was about 25.3 seconds.
- Largest Codex file streamed: 173.3 MB.
- Largest single Codex JSONL line: 32.2 MB.

Interpretation:

- The Claude summary path no longer retains full raw `ClaudeSessionEntry[]`
  arrays or full content blocks for every cold summary miss.
- The remaining RSS peak is not explained by retained Claude raw-message arrays.
  It is now dominated by large single-line JSON parses, Codex streams in the
  same cold request, and V8 retaining heap after cold fill.
- Worker/child-process isolation for summary parsing has become more relevant:
  it would let the server release heap after pathological single-line parses.
  That is a stronger cold-index RSS mitigation than further compaction inside
  the main process, but it is also more complex.
- Bounded Codex detail `entryCache` remains important for visible detail and
  historical reads, but it is no longer the clearest explanation for cold
  summary-index RSS.

### Chunk 5: Summary Parser Worker Isolation

Priority: highest if the next target is cold summary-index RSS.

Goal:

- Keep complete-list semantics while preventing pathological summary parses
  from permanently expanding the app server's V8 heap.
- Preserve the existing session-index queue/status contract and provider reader
  behavior from callers' perspective.

Implementation shape:

- Move summary parse execution behind a worker thread or child-process adapter.
  A child process is preferable if the primary goal is releasing heap after a
  huge single-line parse or surviving parser OOM.
- Start with Claude and Codex summary parsers, because both now have streaming
  summary-only code paths and both showed giant individual JSONL lines in the
  chunk-4 harness.
- Keep the existing main-process queue as the scheduler. The queued task sends
  provider, file path, session id, project id, file size/mtime, and any needed
  context-window inputs to the parser worker.
- Return only `SessionSummary | null` plus metrics; never send raw transcript
  entries back to the app process.
- Recycle the worker after a byte/file budget, after a parse timeout, or after
  parsing a line above a large-line threshold.
- Fall back to main-process parsing only as an explicit debug/development mode,
  not as the silent production default for huge files.

Acceptance:

- A cold `/api/inbox` over the current real histories completes with complete
  lists and no app-server heap growth proportional to the largest parsed line.
- Worker metrics preserve `claude_summary_stream` and `codex_summary_stream`
  fields, or emit equivalent worker-scoped events.
- A synthetic giant-line fixture demonstrates that worker recycle releases the
  app-server heap after the parse completes.
- Parser failure marks the session summary as empty or failed according to the
  existing index behavior without crashing the app server.

### Chunk 6: Bounded Entry Cache

Priority: high for detail-read retention. For cold summary-index RSS after
chunk 4, summary parser worker isolation is the stronger next mitigation.

Goal:

- Prevent visible session detail loads, subagent reads, and agent-mapping scans
  from permanently pinning many parsed transcripts in one process.

Implementation shape:

- Replace the unbounded `Map<string, CodexEntryCache>` with an LRU-like cache
  that tracks approximate source bytes, entry count, last access time, and
  session count.
- Add conservative defaults, for example:
  - max cached source bytes;
  - max cached sessions;
  - optional max single-file cacheable size;
  - optional TTL for old entries.
- Allow env overrides for local diagnosis, but keep the default safe without
  user configuration.
- Skip storing a detail parse when the file is larger than the configured
  single-entry or total budget. Return the parsed entries to the current request
  but do not retain them.
- Preserve append behavior for cacheable active sessions.
- Log evictions and expose cache stats through the existing diagnostics path.

Acceptance:

- Repeated detail loads of large historical sessions cannot leave RSS growing
  without bound.
- A cache entry larger than the budget is not retained.
- Tests cover hit, append, stale invalidation, size eviction, count eviction,
  and non-cacheable large files.

### Chunk 7: Detail Parse Queue, Only If Still Needed

Priority: conditional after the summary parse queue and bounded entry cache.

Streaming summaries remove the broadest summary-retention spike, and the chunk
3 queue addresses cold summary-index fan-out. Bounded entry caching removes the
clearest remaining retention leak. Add a separate detail parse queue only if
instrumentation shows many expensive full-detail parses running at once after
those fixes.

Implementation shape if needed:

- Add a provider-root-scoped semaphore for expensive full JSONL parses.
- Coalesce identical file parses by session/file identity.
- Prioritize visible detail loads above background index or historical
  metadata scans.
- Consider byte-aware scheduling so two very large rollouts do not parse at the
  same time.

Acceptance:

- Restart/reconnect bursts cannot start many large full-transcript parses
  concurrently.
- Visible session detail is not starved behind background list/index work.
