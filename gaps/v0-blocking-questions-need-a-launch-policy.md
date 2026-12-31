# A v0-launched session can block on a provider question nobody can answer

Claude's `AskUserQuestion` stops the turn until it is answered. When an agent
launches a session through HTTP v0, nobody may be watching the YA UI. Since
revision `2026-12-31.1` a caller that watches `requests` can answer with
[`respond`](../topics/http-api-v0.md#target-owned-peer-apis-and-session-control--2026-11-13),
except a question with a secret. What remains is the caller that does not
watch: nothing answers for it, and it cannot say so at launch.

Codex's question works differently: it is a soft prompt, and the turn
continues. It needs no blocking treatment, but an agent should still be able
to notice it.

Why this was not designed alongside plan 192:

- **Claude and Codex questions have different semantics.** One answer shape
  would misrepresent one of them.
- **A launch-time policy conflicts with an existing rule.** The natural policy
  options are: block (today), auto-answer, or deny the tool so the agent
  proceeds without asking. But [Claude provider control](../topics/CLAUDE.md)
  requires that `AskUserQuestion` is never auto-allowed or auto-denied by
  permission mode or permission rules. Any deny or auto-answer option changes
  that rule and needs an explicit decision, probably as an explicit launch
  option that defaults to blocking.
- **Answering has no authority of its own.** It uses the grants of an approval;
  whether it should have its own category is undecided.

Found 2026-11-13 while designing v0 session control after a Codex session
launched on a Windows peer blocked unrecoverably.
