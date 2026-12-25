# The session page and its message boxes are giant React hubs

The session page and the components it composes are each one huge React
function holding hundreds of hooks. Each change is slow to review and easy to
regress, including the keystroke-latency contract. Moving one small feature
out at a time, as doc 058 Phase 2 has done, takes out only a few hundred lines
per slice and leaves the structure as it was.

Measured 2026-11-07 at `097d8298d` (`packages/client/src`):

| File | Lines | useState | Effects (incl. layout) | useCallback | useRef |
|---|---|---|---|---|---|
| `pages/SessionPage.tsx` | 7,655 | 40 | 33 | 97 | 35 |
| `components/NewSessionForm.tsx` | 5,975 | 40 | 22 | 39 | 41 |
| `components/MessageList.tsx` | 5,710 | 19 | 51 | 55 | 61 |
| `components/MessageInput.tsx` | 4,543 | 20 | 14 | 57 | 30 |
| `components/MessageInputToolbar.tsx` | 3,804 | 8 | 7 | 9 | 12 |

`SessionPageContent` alone is about 7,000 lines and roughly 280 hook calls.

## What makes it worse than size

- **The message boxes were copies.** Fixed by proposal 1 (plan 178,
  2026-11-07): the new-session and in-session boxes now share one
  dictation core, key and paste helpers, the speech field and the per-file
  attachment prepare step, and the floating composer, a third copy, was
  removed. `MessageInput.tsx` went from 4,543 to 4,023 lines and
  `NewSessionForm.tsx` from 5,975 to 5,535. Plan 178 lists the differences
  found between the copies and how each was settled. Attachment state stays separate: the session page, not the
  in-session box, owns its uploads.
- **Sending a message was about 1,100 lines of the session page.** Fixed by
  proposal 2 (plan 179, 2026-11-07): the decisions (what text, which
  settings, which route, which failure notice) are plain functions in
  `lib/sessionComposerSendDecisions.ts` with unit tests, and the effects
  (requests, toasts, draft updates and traces, in their old order) are in
  `lib/sessionComposerSend.ts`, which the page calls each render.
  `SessionPage.tsx` went from 7,655 to 6,560 lines.
- **Starting a new session is one 572-line callback.** `handleStartSession`
  in `NewSessionForm.tsx`, beside about 600 lines of option pickers (provider,
  model, effort, recap, suggestions, permissions, sandbox) whose state is most
  of the form's 40 `useState` calls.
- **The toolbar's view was one 1,783-line function**
  (`MessageInputToolbarView`), mostly layout. Fixed by proposal 6.
- **The message list's scroll machinery** (61 refs, 21 layout effects) is
  interleaved with row rendering; doc 058 slice 2.5 marks it high risk.

## Burn-down plan

In order. Proposals 1 to 3 change code shape (consolidation or plain-function
extraction), which the move-only slice contract does not allow. Each needs a
short plan before code, like the session-launch service (plan 177). Under the
maintainer's rule, a difference found between copies that is harmless gets
its own commit with a test, and one a user could see is asked about. Proposals
4 to 6 are ordinary move-only slices recorded in doc 058 Phase 2.

1. **One shared message-box core.** Done 2026-11-07 in
   [plan 178](../docs/tactical/178-shared-composer-dictation.md), which lists
   every difference between the copies and how each is handled.
2. **Sending as plain functions.** Done 2026-11-07 in
   [plan 179](../docs/tactical/179-session-composer-send-decisions.md): the
   decisions are plain functions with unit tests, and a plain send module
   (not a hook; the page calls it each render) performs the effects in
   their old order.
3. **New-session options and start split.** One hook owns the option state,
   using one reducer where state changes together, plus an options panel
   component; starting and queueing take the plain-function shape of
   proposal 2. Done 2026-11-08 in
   [plan 180](../docs/tactical/180-new-session-options-and-start.md); the
   launch-path differences it kept are in
   [a follow-up gap](new-session-start-and-queue-differences.md).
4. **Remaining session-page feature hooks** (move-only). Done 2026-11-08 in
   [plan 181](../docs/tactical/181-session-page-feature-hooks.md): fork,
   clone, handoff and copy (about 470 lines), queued-message actions (about
   345), title editing (about 320), attachment upload (about 170), recall
   and navigation actions (about 165), and route sync (about 85).
   `SessionPage.tsx` went from 6,560 to 5,157 lines.
5. **Message list** (move-only). The components, icons and pure helpers
   defined above the `MessageList` function, and the pending and queued
   rows, moved to their own files on 2026-12-24 (slices 2.54 and 2.55).
   The scroll machinery and the rest of the hooks followed on 2026-12-25
   (slices 2.70, 2.5 and 2.71).
6. **Toolbar view sections** (move-only). Split `MessageInputToolbarView`
   into a component per toolbar region. Done 2026-12-24 in doc 058 slices
   2.56 to 2.58: `MessageInputToolbar.tsx` went from 3,771 to 1,921 lines.
   The view keeps the hooks and the overflow decisions; the 2.58 landing
   note names what is left.
7. **Session page header, footer and pop-ups** (move-only, taken before 5
   and 6 because the header changes most often). Done 2026-11-08 in
   [plan 182](../docs/tactical/182-session-page-header-and-footer.md): the
   header, composer footer and pop-ups are components, and the header's
   actions and project move menu are hooks. `SessionPage.tsx` went from
   5,157 to 3,909 lines.
8. **The message box's send routes.** Not move-only. The message box's
   eight send functions become one route-driven `deliver`, with its
   decisions as plain tested functions and its effects in a hook, and the
   differences between the copies that had no reason behind them unified.
   Done 2026-11-08 in
   [plan 184](../docs/tactical/184-message-box-send-routes.md):
   `MessageInput.tsx` went from 4,023 to 3,185 lines.
9. **The session page's draft state** (move-only, then one unification).
   The composer attachment state, the correction draft and the draft
   attachment hydration move into hooks, and the two ways of starting a
   correction become one step. Done 2026-11-08 in
   [plan 187](../docs/tactical/187-session-page-draft-hooks.md):
   `SessionPage.tsx` went from 3,903 to 3,621 lines.
10. **One composer draft attachment model** (not move-only). The session
    page, New Session and the Project Queue editor each keep a copy of the
    attachment list, uploads, the staging batch, the saved-draft write and
    hydration, the preview revoke and the navigation guard. One hook
    replaces the three, with each difference between the copies settled
    once. Done 2026-11-09 in
    [plan 188](../docs/tactical/188-shared-composer-draft-attachments.md):
    `NewSessionForm.tsx` went from 3,120 to 2,689 lines and the Project
    Queue editor from 386 to 262; production code is about 570 lines
    smaller overall.

## Progress update (2026-12-25)

All five original hubs are now retired below 1,500 lines with every
function at or below cognitive complexity 50:

- `components/MessageInputToolbar.tsx`: 3,804 → 1,149 lines (slice 2.64,
  `5d1c77849`)
- `components/NewSessionForm.tsx`: 5,975 → 1,177 lines (slice 2.65,
  `176afb4dc`)
- `components/MessageInput.tsx`: 4,543 → 1,314 lines (slice 2.68,
  `51f079f62`)
- `pages/SessionPage.tsx`: 7,655 → 1,315 lines (slice 2.69, `310d5f98d`)
- `components/MessageList.tsx`: 5,710 → 1,064 lines (slices 2.70, 2.5 and
  2.71)

The scroll and follow machinery now has its own hooks, so nothing remains open
under this gap. Delete it together with the plan links that point here.

Ownership and slice rows: [doc 058](../docs/tactical/058-typescript-module-boundary-refactor.md),
priority-queue item 2. The broader hub-growth record is
[oversized hub modules](sketches/oversized-hub-modules.md). Delete this entry
when `MessageList.tsx` no longer holds unrelated scroll machinery interleaved
with row rendering.

Found 2026-11-07 while landing doc 058 slices 2.13 to 2.15 and surveying what
remained.
