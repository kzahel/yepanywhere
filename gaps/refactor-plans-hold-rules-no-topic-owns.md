# Nine finished refactor plans hold rules that no topic states

Plans 178 to 181, 182 (session page header and footer), 184 and 186 to 188
are landed. They cannot be retired yet: some of their rules are written nowhere
else, and [plan 058](../docs/tactical/058-typescript-module-boundary-refactor.md)
still has open work that depends on them (its Codex row 4.13 names plan 186 as
its model). An audit on 2026-12-24 compared each plan with the topics and the
code. Before deleting a plan, move these and check the wording against current
code:

- **178, 181, 182, 187 → `topics/typescript-module-boundary-refactor.md`:** how
  to move React hooks and markup. Keep effects in declaration order; add only
  refs and state setters to moved dependency lists; keep the composer footer's
  imports from `MessageInput` type-only so it stays lazy; list only stable
  values in `biome.json` `stableResult`.
- **178 → `topics/mic-button-speech-ui.md`:** repeated Escape keydowns are
  ignored while dictating, and New Session deliberately sends no speech
  metadata.
- **179 → composer acknowledgement safety:** when Send and Queue retry by
  resuming, and when Queue may treat a message as already delivered.
- **180 → `topics/session-defaults.md`:** which New Session choices are saved
  as defaults and which never are.
- **184 → `topics/fork-from-turn.md`, `mic-button-speech-ui.md`,
  `bang-commands.md`:** what fork mode allows, that voice auto-send takes the
  main action's route, and that every route except the forks runs `!!` locally.
- **186 → `topics/codex-sessions.md`:** when a Codex session accepts requests,
  who owns `pendingTurnStart`, the shutdown order, and late binding of provider
  methods.
- **187 → `topics/edit-turn.md`:** starting a second correction keeps the first
  set-aside draft and discards the composer's attachments.
- **188 → `topics/attachment-intake.md`:** the shared composer attachment
  hook's rules for in-flight, cancelled, orphaned and restored uploads. This is
  the largest missing piece.

[New Session differences](new-session-start-and-queue-differences.md) also
cites plan 180 for its evidence; move that inline before deleting the plan.

Plan 184 recorded two behaviors as open:

- a dictated `!!` command that fails after its draft was set aside is not
  restored, unlike a typed one ([bang commands](../topics/bang-commands.md));
- a Project Queue new session aimed at another project runs a `!!` draft in the
  current session's project.

Found 2026-12-24 while retiring completed plans.
