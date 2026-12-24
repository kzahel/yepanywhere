# Speech vocabulary on a network data directory warns nobody

Vocabulary learning keeps two files in the data directory: the vocabulary
database and `speech-seen.bloom`, a 256 MB filter that
`packages/server/src/services/voice/blocked-bloom.ts` opens `r+` and rewrites
one block at a time at hashed offsets. When the data directory is a network
share, both are there and nothing says so. The startup refusal for
`discovery.sqlite` ([required SQLite](../topics/required-sqlite.md) § Data
directory placement) covers neither, and the banner
(`packages/client/src/components/StorageFilesystemBanner.tsx`) keys only on
`sqlite.networkFilesystem`.

Before `df8027084` the files went through a scratch-space reservation that
could fall back to the data directory. That reservation is gone;
`packages/server/src/services/voice/legacy-vocabulary-directories.ts` now only
names the old locations so their files can be adopted. The missing warning is
what remains.

## One banner, one signal, a varying reason

The maintainer has settled the shape: not a second status field and not a
second banner. One placement signal carries a reason text, and the banner
behaves the same whether startup found the data directory on a share or
vocabulary learning is enabled with its files there. Otherwise a user with a
network home directory is told two things at once and given two instructions
for one action.

## The filter may share, the database may not

- **The filter may stay on a network filesystem.** It takes no locks and is
  the learning feature's own working set. Refusing it would disable learning to
  avoid a cost that the user can accept.
- **The database may not.** `vocabulary-database.ts` asks for write-ahead
  logging, which SQLite does not support over a network filesystem because the
  shared-memory file has to be memory mapped. The pragma's returned mode is not
  checked. SQLite is expected to stay in the rollback journal instead, one file
  lock per transaction, which is the mode that produced the original outage. So
  the database would not fail loudly. Verify that fallback before relying on
  this description.

## The consequence for the migration button

The banner is the entry point for offering to move the data directory
([the migration gap](sketches/network-filesystem-banner-offers-no-migration.md)),
and a move needs no live handles in it. A refused `discovery.sqlite` was never
opened, so that path arrives clean. Vocabulary learning arrives with both files
open. While learning is on, the banner can warn but cannot offer a working move
without a real close-and-reopen sequence around the copy. That is separate
machinery and should not be assumed.

Found 2026-09-10, raised by the maintainer while reviewing the data-directory
filesystem check: the lock-free half of speech vocabulary deserves the same
warning as the locked half.
