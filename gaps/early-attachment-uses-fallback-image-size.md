# An image attached before the session loads uses the fallback size

`useSessionAttachmentUploads` picks the image preparation profile at the moment
a file is added. `getAttachmentUploadProfile`
(`packages/client/src/hooks/useAttachmentUploadQuality.ts`) needs both the
session's model and its provider row. Until both arrive it returns the generic
fallback: 2000 px on the long edge and a 3 MiB budget.

[Attachment intake](../topics/attachment-intake.md#image-upload-quality)
defines that fallback for servers that publish no sizing. A current server that
has not answered yet gets the same treatment, silently:

- HD on a high-resolution Claude model prepares 2000 px instead of 2576 px, and
  on Codex 2000 px instead of 2048 px.
- An older or unresolved Claude model gets 2000 px instead of its 1568 px cap.

The staged file is never prepared again, so waiting does not recover the
detail. New Session and the Project Queue editor call the same function with
their own provider state and have not been checked for this case.

Delaying either `/api/providers` or the session response by 1.5 s reproduces it
every time in `image-upload-quality.spec.ts` without its readiness waits.
[CI 51000508676](https://github.com/kzahel/yepanywhere/actions/runs/51000508676)
hit it with no added delay: the file was added about 40 ms after both responses.
That spec now waits for the model and provider row, so it does not cover this
defect.

Likely fix: have `uploadFiles` accept a pending profile, show the upload chip at
once and prepare the image when the profile resolves. It was not fixed in place
because the provider list can wait on CLI probes. How long an attachment may be
held, and what happens when the list fails, is a product choice shared by three
composers.

Found 2026-12-22 while repairing CI on `main`.
