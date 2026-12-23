# Limited users see Git and review controls the server refuses

The server answers 403 to a limited user's fetch, pull, push and review
submission (`OWNER_PROJECT_PATHS` in
`packages/server/src/auth/limitedUserPolicy.ts`). Source Control in
`packages/client` was not changed with it, so the controls for them may still
show and fail when used. Hide them for a limited principal as the other refused
controls are.

Found 2026-12-23 while confining Git and review routes for limited users.
