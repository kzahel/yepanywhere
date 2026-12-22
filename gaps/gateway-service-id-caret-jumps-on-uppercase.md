# Typing a capital inside a gateway service's id moves the caret to the end

The id field in `packages/client/src/pages/settings/GatewayServicesSettings.tsx`
lowercases its text and turns other characters into `-` as it is typed. When
that changes the text, React writes the new value back into the input, and the
browser puts the caret at its end. Typing `GPU` after the first letter of
`local` in Chromium gives `lgocalpu` instead of `lgpuocal`. No character is
lost, and typing at the end of the id is unaffected.

Not fixed with the id field's focus loss, which was a separate cause. Cheap
fix: restore the caret after the rewrite, or leave the text as typed and
normalize it when the field is left. Cover it with real keys in a browser;
jsdom does not move the caret the same way.

Found 2026-12-22 while fixing the gateway service id field's focus loss.
