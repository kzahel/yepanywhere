# The relationship browser test can show the creator's real title

`packages/client/e2e/session-relationship-refresh.spec.ts:21` (phone) failed
once in the nine `main` CI runs from `c9def3508` to `fd4088268`
([run 51362595791](https://github.com/kzahel/yepanywhere/actions/runs/51362595791)).
After opening the worker session, the creator link read "Created by: Previous
message" for 5 s instead of "Created by: Durable relationships".

"Previous message" is the server's own title for `mock-session-001`. The spec
mocks the session collection, detail and metadata responses for that session,
so some unmocked source, possibly an activity event or another collection
request, replaced the mocked summary that `SessionCreatorBar` reads. The link
target was correct.

The source has not been identified, so it is unknown whether this is a fixture
leak or a real path where an older summary overwrites a newer title. Start
from the failing run's trace: compare unmocked responses and socket frames
after the worker link was clicked.

Found 2026-12-23 while making `main` CI green.
