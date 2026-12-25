# Let sessions check resources and subscribe to low-capacity alerts

Before delegating a build, a boss could check free space on the build volume
and CPU headroom. While the build runs, it could hear that space has fallen
below the owner's threshold. A session doing GPU work could opt into just
the alerts for its devices. One YA watcher supplies every answer.

## What the owner turns on

Put a shared Monitoring section in server settings. Start every measurement
and alert type off. With everything off, start no watcher, schedule no polls,
make no cloud requests and add nothing to prompts. Disabling the last
monitor also stops a running watcher and cancels pending notifications.

Give each monitor its own targets, sampling interval, default warning and
critical thresholds, units, and choice of latest sample or exponential
moving average (EMA). Show what the threshold applies to and let the owner
check the current value before enabling alerts. Possible first measurements:

| Resource | Example of a low reading | Target |
| --- | --- | --- |
| Disk | Available bytes or percentage free | Selected filesystem |
| GPU | Free device memory | Selected device |
| CPU | Spare CPU capacity averaged over a chosen interval | Host |
| AWS fleet | Healthy, available workers below a desired count | Configured account, region and fleet |

Decide what counts as available for a fleet before choosing defaults.
An idle instance, unused accelerator memory and capacity AWS might launch
answer different questions. Show the source of each reading. An unavailable
probe or stale cloud response means unknown, never zero.

## Which filesystems may be touched

Offer checkboxes for local mount roots plus an editable list of paths.
Someone can name a worktree through a symlink and care about the volume
holding its target. Show the mapping and measure each filesystem once.

Default to local filesystems only. An owner who excludes NFS must be able to
open settings, add a path, request a fresh reading and run indefinitely
without probing an NFS mount, even a dead one. Discover candidates from
mount metadata without running an unrestricted `df` or querying space on
every mount. Check each path component and symlink destination against
the mount policy **before** accessing it. A final check after `realpath`
can already have touched a remote mount. Account for nested mounts,
automounts, bind mounts, symlink changes and remounts. Skip ambiguous
targets with an explanation where the platform cannot guarantee the
exclusion. Keep any network opt-in explicit and per target.

## One source of measurements

YA owns the only OS and cloud poller. It could run in TypeScript in the
server or as a separately built helper. Both expose the same operations:

- Read selected targets on demand. Return the latest sample or EMA, with
  optional measurement time and a stale indication. A freshness request
  shares any in-flight read and respects the global throttle. Report when
  the last sample is all that is available.
- Subscribe to readings or threshold transitions by resource, target, alert
  type and minimum severity. Evaluate subscriptions against shared samples.
  A hundred sessions asking before delegation must cost one sample per
  target per interval. Bound concurrency, timeouts and retries globally.
- Notify on entering a low state, escalation and optional recovery. Use
  separate recovery thresholds or a sustained recovery interval to avoid
  flapping. Coalesce repeated observations while a session is busy.

Follow [resource quiescence](../../topics/architecture-mandates.md#resource-quiescence).
An enabled alert rule owns background sampling. Poll-only measurements can
idle until requested. Closing a settings preview releases its interest.
An idle session owns no sampling loop.

## Who hears about it

- Automatically subscribe a [project boss](../../topics/project-boss.md)
  to enabled alerts when it takes the role. Its default prompt names only
  enabled measurements, the actual command to poll them and the alerts it
  receives. Suggest checking relevant resources before delegating. Update
  those instructions as settings change and remove the automatic
  subscription when the role ends. Preserve explicit subscriptions.
- Let any other authorized session opt in or out through its menu or a
  slash command. Show effective subscriptions and their origin. A possible
  server option to notify every active session stays off by default.
- Deliver a short note naming the target, reading, threshold, severity and
  sample time. Keep the latest pending state for the next turn. Decide
  separately whether critical alerts may wake an idle boss and spend a turn.
  A subscription grants no authority to launch instances, stop jobs or
  delete files. Keep host paths and fleet details out of public shares.

Check with a disabled server, concurrent pollers, a boss change, a stale
probe, a near-threshold oscillation and an excluded mount behind a symlink.
Verify that the excluded target sees no filesystem operations. Early warnings
complement [disk-full handling](../../topics/disk-full-degraded-mode.md)
and cannot guarantee [session state survives a failed write](../disk-full-leaves-session-state-degraded.md).

Requested 2026-12-25 while discussing boss delegation.
Contributing-model: 6.3-Astra
