# Disk exhaustion can leave session state incomplete after space is freed

On 2026-12-02 at 14:33 CET, repeated Inbox and All Sessions requests failed
with `SQLITE_FULL`. The captured stack reached `SessionQueryCheckpoint.beginReplacement`
while invalidating a rebuildable checkpoint. After space was freed, both YA
databases passed SQLite `quick_check`. These checks cover database structure.
They cannot establish that a provider transcript contains every turn shown
live or that a binding still names its current location.

In the same incident, Claude moved a `blockfun` transcript to its `android-flat`
worktree while keeping the session ID. YA still bound the ID to the original
native directory. The retained catalog withheld the moved row, Inbox kept
warning after refresh and backend replacement, and the session detail returned
zero transcript entries. Claude's relocation records and the new file show
the move. A one-row scope repair on a database copy restored the Inbox entry
and 264 transcript entries without changing the public ID or saved project.
The binding would also reject this move on a healthy disk. The checkpoint
failure does not establish a causal link between disk exhaustion and the move.
After backing up the live database and applying the same repair, the
replacement backend reported a complete catalog and served the session in
the project Inbox and transcript detail.

The operator also reported lost lines in Claude's native JSONL during disk
exhaustion. The relocated file inspected afterward contained 264 parseable
lines with a final newline and no unresolved `parentUuid` references. An
entire failed append can leave no malformed line or dangling reference. We
lack a pre-incident transcript or a live-event comparison for this file, so
the extent and mechanism of the reported loss remain unverified.

Qualify failure and recovery with a real Claude runtime and a size-limited
filesystem. Inject disk exhaustion during an optional checkpoint write, a
durable YA mutation, and a Claude transcript append. Compare live events and
acknowledged inputs with committed transcript records before and after freeing
space and restarting. Include complete missing records, a partial final
record and a verified transcript relocation. An earlier incident killed the
server and dropped relay access after an unhandled stream error. A restart
can clear unsafe process state, but it cannot restore omitted provider bytes
or locate a moved transcript without additional evidence.

Decide which reads and provider controls can remain available, which writes
must fail closed, and what condition warrants a controlled stop or restart.
Evaluate early disk-pressure warnings, write budgets, serving the last good
Inbox view when its checkpoint cannot be saved, and reconciling provider
state before resuming writes. Keep verified relocation repair scoped to the
original public session and preserve the guard against ambiguous sources.
[Disk-full degraded mode](../topics/disk-full-degraded-mode.md) ·
[Session identity](../topics/session-identity.md) ·
[Live and persisted transcript parity](../topics/stream-persisted-render-parity.md)

Found 2026-12-02 while recovering the Inbox and investigating disk exhaustion.
