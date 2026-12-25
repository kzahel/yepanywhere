# A search match preview covers a navigation control on phones

In `packages/client/e2e/public-share-delegation.spec.ts`, open search at
375 × 812, type `question 3` and scroll as in the test. In the
`share-search-375` capture the final preview, `root question 39`, covers
the arrow above Go. The capture shows visual overlap. It does not establish
whether taps reach the control.

The floating share buttons already step aside. This preview comes from
the shared `packages/client/src/components/UserTurnNavigator.tsx`. Check
whether its preview layout can reserve the visible panel bounds from
`packages/client/src/hooks/useMessageListIsearch.tsx` in both viewers.
The share fixture alone cannot check positioning in a session with a
composer.

Found 2026-12-25 while verifying delegated Live Share navigation.
Contributing-model: 6.3-Astra
