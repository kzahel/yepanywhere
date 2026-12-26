# Clearing the public vhost root takes effect only after a restart

Saving the artifact configuration with an empty `vhostPublicRoot` returns
success and saves the setting, but the running `ArtifactServer` keeps the old
root. `name.<root>` therefore keeps answering on the artifact listener until YA
restarts, though its owner has just turned the public addresses off. Rows still
apply their own access rule: a public one stays readable, others need a link or
password.

`ArtifactServer.configure` (`packages/server/src/artifacts/ArtifactServer.ts`)
validates the configuration again with its current one as `previous`, and
`parseVhostPublicRoot` reads an absent root as "keep the previous one".
`artifactConfigWriter` has already settled what an absent field means, so there
an absent root means cleared. `alwaysRewriteVhostLinks` has the same fault when
turned off.

Not fixed in place because it changes delivery rather than path checks. Likely
fix: leave both fields out of `previous` in `configure`, as `vhostSites` is when
the new configuration has it, with a test that the old address stops answering.

Found 2026-12-26 while checking which saves open a published file to more readers.
