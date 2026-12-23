# Expanding condensed activity drops keyboard focus

Activating a turn's activity summary from the keyboard replaces the summary's
DOM node, so focus falls back to the document body. The next key press no longer
reaches the summary, and a screen reader loses its place. It happens on expand
in every Conversation View, with complete messages.

The turn's rows move in front of the summary (`projectConversationView` in
`packages/client/src/lib/sessionDetail/conversationView.ts`), which changes the
first row of the assistant turn. That row names the turn's React key
(`renderItems.ts`, `firstItem.type:firstItem.id`), so the whole turn mounts
again. `MessageList.toggleConversationActivity` restores
the scroll position but not focus.

Trimmed loading refocuses the new summary itself, in `PlaceKeeper` of
`packages/client/src/contexts/TrimmedRowsContext.tsx`, but only in a session
that loaded trimmed rows, because behavior with that experiment off had to stay
unchanged. Likely cheap fix: a key for the assistant turn that expanding does not
change, or the same refocus for every session, and then remove it there.

Found 2026-12-23 while adding expansion of trimmed turns.
