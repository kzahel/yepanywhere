---
slug: glossary-session-scope-and-codenames
noticed: 2026-11-29
where: topics/glossary-tooltips.md
---

# Session-Scoped Subprogram Glossaries and Highlighted-Code Tooltips

Follow-on sketches for [glossary-tooltips](../../topics/glossary-tooltips.md).

**Landed 2026-11-29:**
- Project-wide `GLOSSARY.md` discovery for assistant chat prose (no manual
  root-`GLOSSARY.md` include links required).
- Backticked codename alternatives matching inside inline `` `code` `` spans
  (and identifier tokens) at token edges, punctuation, and letter–digit
  boundaries (`run-technique2`, `ftc-nc-pilots-stack-v1`).

## 1. Efficient session-scoped subprogram glossary activation

**Goal:** On large monorepos with many subprogram glossaries, avoid watching
and merging unrelated subtrees by activating subprogram glossaries from recent
session signals:
- Trigger conditions: the agent reads a subtree's `PROGRAM.md` or
  `GLOSSARY.md`, reads/writes/edits any file inside the subtree, or
  path-references a file inside the subtree in recent tool output or prose.
- Nearest-ancestor walk from each observed path activates any enclosing
  `GLOSSARY.md` (reusing `ProjectPathIndex.findExisting` and existing
  observed-directory watches, avoiding directory walks).
- Overlap precedence: session-active nearer program glossaries rank ahead of
  unrelated sibling glossaries, reducing cross-program term collisions.

## 2. Deferred sketch: multiline fenced ```` ``` ```` blocks and highlighted code files

Extending backticked codename tooltips to multiline fenced code blocks and
Shiki-highlighted code files in FileViewer is intentionally deferred:

- Inline `` `code` `` spans address the primary chat-comprehensibility need
  without touching syntax-highlighted DOM.
- Open questions for a later pass: splitting/annotating inside Shiki token
  spans without breaking line alignment or copy fidelity; avoiding visual noise
  on dense source files (e.g., hover-only or opt-in toggle); scoping to
  identifier/string tokens vs. comments.

Contributing-model: 4-neon.
