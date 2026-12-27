# Sketch: measure whether file splits went too far

Status: sketch; implementation not authorized.
Date: 2026-12-27
Contributing-model: claude-opus-5-6

## Question

File-size, complexity and import-cycle scores improved sharply in the
2026-12-24/25 split waves
([Plan 058](../../docs/tactical/058-typescript-module-boundary-refactor.md)).
Those scores cannot show a split that went too far. If one feature now needs
edits in many more files, the splits probably cut across real boundaries.

## Proposal (graehl, 2026-12-27)

Track commits, and compare feature work with the files it edits. Options:

1. **Score features.** An agent assigns each commit a number of features
   implemented, by a rubric for what counts as one feature's worth (Jira-style
   thinking, acknowledged).
2. **List features.** An agent names the features in each commit and the
   number of files edited for each.
3. **Commit stats only.** Always make refactors separate commits with no
   feature in them, then use plain Git statistics on the rest.

Past commits can be classified too, from the commit message, the change and
common sense, so a baseline need not wait for new history.

## Suggested shape (agent)

Start with 2 on past commits, and use 3 as the habit going forward. Named
features can be checked by a reader; points from 1 drift between raters and
add little until the list proves useful.

- **Unit:** a feature or fix, which may span several commits. Group by
  `Topic:` trailer, plan and adjacency, so commit granularity does not decide
  the result.
- **Classes:** feature, fix, refactor, mixed, other. Exclude refactors. Report
  mixed commits separately instead of guessing a division.
- **Record per feature:** commits, production files edited, files created,
  lines changed, and how many edited files hold only wiring (imports, props,
  re-exports). Count tests, docs and generated files apart.
- **Compare:** medians and spread before and after the waves, among features
  of similar size and the same package.

### Correct for smaller files

Splitting raises files per feature even when every split is good, so a higher
count alone does not show oversplitting. Two better signals:

- **Siblings changing together.** For modules extracted from the same file,
  how often does a later feature edit two or more of them? Often suggests the
  seam is wrong; rarely suggests it is real. This needs no feature rubric, only
  the refactor/feature classification.
- **Old boundaries as control.** Map each new module back to the file it came
  from and count edits in those terms too. If features touch the same number
  of original files as before but many more current ones, splitting caused the
  spread. If both rose, the features were broader.

## First look

Commits touching production sources under `packages/*/src`, all classes mixed,
counted 2026-12-27 without feature classification:

| Window | Commits | Median files | 90th percentile |
|---|---:|---:|---:|
| 2026-11-24 to 12-24 | 584 | 4 | 19 |
| since 2026-12-26 | 29 | 3 | 15 |

This shows no sign of oversplitting, but settles nothing: the later sample is
small and two days long, and refactors are in both.

## Pilot

Classify about 50 features before the waves and every feature since, then
read the sibling pairs that change together most. Have a second pass classify
a sample independently to see whether the labels hold up. Wait until enough
features have landed after the splits for a comparison to mean something.

Use the result to merge or re-cut specific modules. It should not become a
lint, ceiling or target: files per feature is easy to lower by making files
large again.

## Open questions

- Is a trailer worth adding to mark refactor commits, or is the subject enough?
- How many features after the split make the comparison worth running?
- Should tokens read per task, from session transcripts, be a second measure?

Related: [module boundary refactor](../../topics/typescript-module-boundary-refactor.md),
[import cycle report](../../topics/import-cycle-report.md),
[committed-change session attribution](committed-change-session-attribution.md).
