# Limited users see Git and review controls the server refuses

The server answers 403 to a limited user's fetch, pull, push and review
submission (`OWNER_PROJECT_PATHS` in
`packages/server/src/auth/limitedUserPolicy.ts`). The client still shows the
controls, which then fail when used. All paths are under `packages/client/src`:

- Fetch, pull and push: `checkGitRemote`, `pullGit` and `pushGit` in
  `hooks/useGitActions.ts`, used by `pages/GitStatusPage.tsx`.
- Review submission: `submitReview` in `pages/ReviewSubmitModal.tsx`, and in
  `hooks/useReviewCommentDraft.ts`, which `pages/DiffCommentLayer.tsx` and
  `pages/BlameView.tsx` use for sending one comment at once.

The fix is to hide them for a limited principal (`hooks/useActingPrincipal.ts`),
as other refused controls are. Deferred because the change that closed the
routes was server-only, and nothing is exposed meanwhile. Hiding them also needs
a design decision: a limited user may still write review comments, so the review
panel needs a state in which comments are kept but cannot be sent.

Found 2026-12-23 while confining Git and review routes for limited users.
