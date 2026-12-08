# New Session cannot start a Codex pool session that spends credits

YA accepts `routerAllowCredits` on v0 and REST session creation and maps AAR's
`credits_required` refusal to the `router-credits-required` creation failure
([Codex credits](../topics/agent-auth-router.md#codex-credits-2026-12-08)).
The web New Session form offers no way to give that consent, so a user whose
pool has only credit-backed accounts sees the refusal and must use the v0 API.

Not added in place because `packages/client/src/components/NewSessionForm.tsx`
and `packages/client/src/api/client.ts` are at their source-file budgets; the
option needs a move-only extraction first. The likely shape is a Codex-only
"Allow Codex credits" choice beside the router selection (or a retry action on
the refusal notice), sending `routerAllowCredits` and showing each account's
`credits` balance from selection. It must stay per-creation and never become a
saved default.

Found 2026-12-08 while adding Codex credit consent to AAR pool admission.
