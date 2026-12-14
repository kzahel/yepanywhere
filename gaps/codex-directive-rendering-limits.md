# Codex directive labels lack follow-up actions and thread-local artifact links

The server renders Codex display annotations in
`packages/server/src/augments/codex-directives.ts`. Three behaviors wait on
their owning UI or session context:

- A follow-up label has no prompt tooltip or click-to-send action. A future
  composer integration needs the prompt payload and an explicit send gesture.
- A bare `::codex-inline-vis` filename becomes a text chip. Resolving it needs
  the Codex thread's artifact directory and the existing file-access checks.
- Copying message source preserves the full follow-up directive. Label
  substitution belongs in the source-aware copy flow so displayed labels map
  back to the correct source spans.

Found 2026-12-14 while adding Codex assistant directive rendering.
