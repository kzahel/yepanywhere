# A folder swapped during a path check can admit a file outside it

`createLocalResourcePathPolicy`
(`packages/server/src/routes/local-resource-policy.ts`) resolves a path with
`realpath`, judges that name, then calls `stat` on it in `openLocated`. If a
folder *above* the file is replaced by a symlink between the two calls, the name
judged is inside an allowed root, but the device and inode recorded are those of
a file outside it. `openAdmittedFileSnapshot` compares the opened file with that
record, so it serves the outside file. A swap after the `stat` is caught, and so
is a link in the file's own place (`O_NOFOLLOW`).

It takes someone who can write inside an allowed folder and win a window of
microseconds, and gives them, or a reader of what they published, one file YA's
own user can read. Reads of a file share inside its own project are not affected:
on Linux `openProjectRelativeFile` walks folder descriptors, and elsewhere it
refuses.

Not fixed in place because Node has no portable open relative to a folder
descriptor. Possible fix: on Linux, open admitted files from the allowed root
with `openCanonicalRootFile`, which needs the policy to return the root that
admitted the path. macOS and Windows would need native code.

Found 2026-12-26 while reviewing public file reads during project discovery.
