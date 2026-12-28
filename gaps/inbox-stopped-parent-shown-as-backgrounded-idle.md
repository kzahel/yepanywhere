# Stopped parent session shown under Background with `parent idle` when a spawned child is active

In the Grouped Inbox view, a stopped or rate-limited parent session with no
running process can appear under the `Active` or `Background` section with a
`parent idle` badge whenever a child session it originally created is still
running or in `providerPhase.phase === "background"`. At a glance this looks
like the stopped parent itself still has a live backgrounded process that may
continue once the rate limit clears.

## What is wrong

1. **Stopped parents are promoted into live sections by child activity without
   distinguishing stopped vs. live-idle:**
   `inboxHierarchy.ts` (`packages/client/src/lib/inboxHierarchy.ts:19-26,241-246`)
   places a creation tree in the highest-priority section of any member
   (`needsAttention` > `active` > `background` > `recentActivity`). In
   `InboxTreeCard.tsx` (`packages/client/src/components/InboxTreeCard.tsx:41-87`)
   and `FleetTreeCard.tsx`
   (`packages/client/src/components/FleetTreeCard.tsx:254-265`), any root whose
   own `rootState` is not a live section (`rootIsIdle`) renders the same
   dotted-circle `idleMark` and `parent idle` badge (`inboxParentIdle` in
   `packages/client/src/i18n/en.json:1289-1290`), whether the parent process is
   actually `idle` (still alive) or `not-running` / stopped with a provider
   error (e.g. `Antigravity stopped: Rate limit`).
2. **Section header reads as the parent's own state:**
   When the only live member of the tree is a child in
   `providerPhase.phase === "background"`, the parent card sits alone under
   **`Background (1)`** with collapsed footer `1 in background | 1 just finished`.
   Seeing a rate-limited session under `Background` labeled `parent idle`
   strongly implies the parent's own process is still backgrounded and could
   resume on its own.
3. **Cross-supervisor worker handoff keeps reviving the old dead parent:**
   When a Direct Antigravity session hits a rate limit and work is handed off to
   a new AAR-routed session (since Antigravity Direct-to-AAR switching is blocked
   by `separate_stores`), existing workers retain their original
   `createdBySessionId`. Resuming those workers from the replacement supervisor
   pulls the old stopped/rate-limited parent back up into `Active` /
   `Background` in the Inbox while the actual replacement supervisor lives in a
   different tree.

## Concrete incident

On 2026-12-28 on `work-desktop`, Direct Antigravity session `cabea2d0`
(*Yepanywhere Status Check On Rex*) hit `429 RESOURCE_EXHAUSTED` and stopped
(`state: "not-running"`). After handing the work off to a new AAR-routed
session (`41140b0c`) which resumed `cabea2d0`'s existing Claude implementor
(`1f279cef`), the old stopped `cabea2d0` card appeared under **`Background (1)`**
showing `parent idle`, `Antigravity stopped: Rate limit`, and
`1 in background | 1 just finished`, making it look like the old rate-limited
session still had a live background process running.

## Why not fixed in place

Separating "parent stopped / not-running" from "parent idle" in the Inbox card
(and deciding whether a stopped/errored parent should still act as a `Background`
tree header when its children are active) touches the Inbox item contract,
both local and fleet tree cards (`InboxTreeCard.tsx`, `FleetTreeCard.tsx`), and
copy/visual design in `topics/inbox.md`.

## Direction

1. **Distinguish stopped vs. idle parents in the tree header:** Pass whether the
   root itself has a live process (or stopped runtime error) so `InboxTreeCard`
   and `FleetTreeCard` can render `parent stopped` (or omit the ambiguous
   `parent idle` phrasing when a stopped-error badge is already shown) instead
   of calling a `not-running` session `parent idle`.
2. **Make child-driven section placement explicit:** Clarify in the collapsed
   card (e.g., `child in background` or a clearer visual separation from a
   root-level backgrounded session) that the `Background` / `Active` placement
   comes from a child session, not from a live process on the parent.
3. **Optional follow-up on handoffs:** Consider allowing a continuation/handoff
   or adopted session to reparent (or visually detach) resumed child workers from
   an archived/stopped predecessor.

Found 2026-12-28 while recovering rate-limited Direct Antigravity sessions on `work-desktop`.
