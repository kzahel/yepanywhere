# Two browser tests fail intermittently or only on one host

- `e2e/rendez-composer.spec.ts:85`: in `beginDraft`, a typed draft sometimes
  has not reached the server after 10 seconds (`fields.text` is `undefined` at
  line 221). The field itself keeps every key. Failed on CI for `5eabeff2b`;
  one of two runs locally.
- `e2e/question-aside.spec.ts:11`: the queued message is outside the viewport
  after the aside card opens (line 291). Failed four times out of four on
  graehl's Linux host, twice without the rest of the suite; passes on CI.

The first may be real: a draft that is not saved. Start from whether the save
was dropped or only late. Not fixed here because neither is related to the
change being pushed.

Found 2026-12-24 while publishing after a rebase.
