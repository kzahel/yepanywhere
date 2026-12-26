# A session load waits for the catalog reconcile to refuse a tool image

`ToolResultMediaStore.resolvePermittedSourcePath` asks the file-access policy
about each tool-result image or video named by path. An allowed path answers at
once, but the policy refuses one only after `ProjectScanner.listProjects`, which
waits for a running session-catalog reconcile (248 s after one restart). A
transcript citing media outside every allowed folder and known project therefore
does not show until then. Grok's own image and video folders are affected too:
they are consulted only after the policy refuses.

Not fixed with the other waits because the choice is separate. Checking Grok's
folders first costs a session lookup for each image. Refusing from an incomplete
project list would show media of a project not discovered yet as unavailable
until the transcript is read again, and live captures may not be retried.

Found 2026-12-26 while making file opens answer during the same reconcile.
