# A transcript replaced during a read is reported as current

`readAppendSourceBatch` (`packages/server/src/sessions/transcript-append-source.ts`)
checks the file it has open after reading it. If another file is renamed over
the path meanwhile, the old one still looks unchanged and the batch reports
itself done. The next read notices and starts over, so issue indexing, content
search and the conversation file are wrong only until then. Harnesses append to
their transcripts, so this needs an outside tool.

Fix: compare the path's device and inode with the open file's after the batch.

The same holds for the parent file of a fork: only the file the cursor stands in
is checked, so a parent rewritten later is not noticed.

Found 2026-12-25 by an independent review of the scope read.
