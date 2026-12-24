# Four hand-written `<select>` popups ignore the YA theme

The open option list of a `<select>` is drawn by the browser from the
element's `color-scheme` plus UA defaults, so it does not follow YA's palette
unless the options name their colors. The shared `Select`
(`packages/client/src/components/ui/Field.module.css`, `.select option`) does
that since `b723e2fd5`, and the session search scope picker has its own rule.

Four selects bypass both and still color only the closed control:

- the project and provider pickers in
  `packages/client/src/components/NewSessionQueueOptions.tsx` (`:168`, `:294`);
- the Parakeet model and microphone pickers in
  `packages/client/src/components/SpeechControlMenu.tsx` (`:461`, `:585`).

Cheap fix: use the shared `Select`, whose caller `className` may add layout.

Found 2026-09-20 while moving limited-user management into Settings → Users,
from a capture of the project-access select under the `auto` theme on a light
desktop: a white popup with grey text and a harsh blue highlight under a dark
control. Narrowed 2026-12-24 to the selects the shared fix does not reach,
from reading the code, not a new capture.
