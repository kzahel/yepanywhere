# Done block proposal

Review-only fixture for showing an agent's `[YA-DONE scope=all|step]` block as
a formatted row instead of raw marker text. The recap and prose rows are the
production `RenderItemComponent`; only the done row is new. It shares the
recap's indent, glyph column and italics but keeps brighter text, because it is
part of the reply. A solid disc and "All done" mean `scope=all`; an open ring
and "Step done" mean `scope=step`. A has no box, B uses the recap's box.

From the repository root:

```sh
pnpm --filter @yep-anywhere/client exec tsc -p mockups/done-block/tsconfig.json
pnpm --filter @yep-anywhere/client exec vite build --config mockups/done-block/vite.config.ts
pnpm -s artifact:capture .artifacts/mockups/done-block/index.html --json
```

Add `?theme=light` to the entry URL for the light theme.
