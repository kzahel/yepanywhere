# A live Inbox move closes the Labels & Inbox dialog and drops its typed text

`InboxSessionRow` (`packages/client/src/components/InboxTierSection.tsx`) owns
the open state of `SessionLabelsDialog`. When a live update moves the session to
another section, the row is rebuilt there, so the dialog closes and unsaved
labels are lost. This affects Flat and Grouped, and merged Multi-Host Inbox.
Found by reading the code; not reproduced in a browser.

Single-host Inbox already keeps a card in place during an inline rename
(`useInboxRenameHold`). Likely fix: have the row report the open dialog through
the same callback, or lift the dialog above the sections. Multi-Host Inbox has
no hold for either, so an inline rename there is lost the same way.

It predates the Grouped view and was outside the review findings being fixed.

Found 2026-12-22 while keeping Inbox renames through live section moves.
