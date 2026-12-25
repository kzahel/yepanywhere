# Antigravity can still show a dismissed live question in the sidebar

The sidebar in `packages/client/src/components/SessionAsyncQuestionsButton.tsx`
reads a reminder by planner step and index. The transcript in
`packages/client/src/lib/asyncQuestions.ts` uses the live turn, chunk and
index. Opening the form can match these rows, but seeing or dismissing it
updates only the live record. A draft may also stay behind when a session
switches from live rows to log history.

Navigation prefers an exact ID. For a live row it looks for a unique match
within two minutes of the step, using the question text, mode and choices.
Older previews lack the fingerprint and only supply the title and index.
Multiple identical questions or a long-running row can defeat the match.
The live session's own question menu opens each loaded card directly.

Carry the planner identity through the live provider when available and
reconcile existing records without replacing an active draft. The answer
form fix left this migration separate because a guess based on timing can
move a draft to the wrong occurrence of a repeated question.

Found 2026-12-25 while reviewing Antigravity question navigation.

Contributing-model: 6.3-Astra
Contributing-model: 6.2-Sol
