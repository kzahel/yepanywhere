---
title: Limited users (preview)
description: Give trusted family members or collaborators their own login with access to selected projects, sandboxed sessions, and attributed usage.
---

Limited users are named accounts the server owner creates for people they
trust, such as family members or close collaborators. Each one signs in with
their own username and password and sees only the projects the owner grants.
The owner keeps full access to everything.

> **Preview for trusted sharing.** Limited users help prevent accidental
> access and keep work attributed. They are not hardened isolation between
> people who do not trust each other: everyone's sessions share one Yep
> Anywhere process, data directory, and host account.

## Before you start

- Turn on **Require Password** in **Settings → Local Access**
  ([Local access and passwords](/docs/local-access)). Limited users need it.
- **Starting sessions requires Linux.** Every session a limited user starts
  runs in Yep Anywhere's project-write sandbox with its network firewall on,
  and that sandbox currently uses Bubblewrap on Linux. On macOS and Windows
  servers, limited users can view the projects they are granted but cannot
  start or join sessions.

## Turn it on and add a user

1. Open **Settings → Users**.
2. Turn on limited users, or simply add the first user; adding one turns the
   feature on.
3. Enter a username (3–32 lowercase letters, digits, and hyphens, starting
   and ending with a letter or digit) and a password. The user's editor opens.

Choices in the editor save immediately; there is no Save button. Turning the
feature off keeps the accounts but refuses their logins, including sign-ins
already in progress.

## What you can grant

Each project gets one access level per user:

| Level | The user can |
| --- | --- |
| View sessions | Read every session in the project, including other people's. |
| Join fresh sessions | Also act in a recent session someone else started: send messages, attach files, answer and approve requests, interrupt, and change its permission mode. The session must be running in the project-write sandbox with its network firewall on; otherwise it stays read-only to them. |
| Start sessions | Also start their own sandboxed sessions in the project. |

A user can always read sessions they started, even after the project's grant
is removed; those sessions then no longer appear in their lists.

### Freshness

Anything that makes the provider work on an existing session's context (a
message, an answer or approval, a queued or steered message, or a resume)
requires the session to be recent. This applies to every session a limited
user touches, including their own. A session counts as recent while its last
provider activity is within the provider's cache-warm window (60 minutes for
Claude-family providers, 10 for others, Codex included) plus the user's join
window offset. Reading, interrupting, and changing the permission mode work on
older sessions too. With Start sessions access, a message to an older session
starts a new session seeded with a handoff of the old one; with only join
access, the older session is read-only.

The editor also offers:

- **Locked provider, model, effort**, any subset. Locked choices disappear
  from the user's New Session form and are enforced by the server.
- **Join window offset (minutes)**, from −5 to +60, added to the provider's
  cache-warm window to set the freshness cutoff described above.
- **A project creation directory**, under which the user may create new
  projects. With none set, they cannot create projects.
- **New projects from templates**: None, Selected templates, or Any
  configured template. A creation directory is also required. The default is
  Any when a creation directory is set and None otherwise.
- **Allow No project sessions**, which gives the user a private scratch
  workspace without access to anyone else's.
- **Allow public apps** (off by default) and **Allow copying private app
  links** (on by default) for [hosted app addresses](/docs/project-apps).
- **Enabled**, **Act as**, and **Delete**. Deleting removes the account, its
  grants, and its usage history but keeps project files.

A project's own settings also offer **Share with limited users**, available to
the owner and to the limited user who created the project.

## Shared instructions and browser defaults

**Settings → Users** can add instruction text to every limited user's
sessions, or to one user's. A *Browser defaults for limited users* panel
publishes preferences such as theme and composer options; each user's browser
applies a new revision once and may change them afterward.

## Signing in

With limited users enabled, the direct login page asks for an optional
username: leave it blank to sign in as the owner. Over the relay, a limited
user enters their username in **Log in as** at
[yepanywhere.com/remote](https://yepanywhere.com/remote); the server name
stays the same. See [iPad and iPhone Home Screen](/docs/home-screen) to give a
limited user an app icon.

A limited user's lists show only the projects they are granted and the
sessions in them, plus a reduced set of settings. They can log out from **Settings →
Users**. Changing a user's password ends their existing logins.

To test what a user sees, the owner can choose **Act as** in their editor.
The sidebar then ends with **Stop acting as** that user.

## Usage

**Settings → Users** reports who used the server: interaction time, sessions,
turns, words, and provider tokens per person, split by model and by project,
for the last 7 days or everything recorded. Attribution is stamped by the
server, never taken from the request.

## Not available yet

These are planned but not part of the current preview:

- A personal default workspace directory (such as `~/username`) that doubles
  as the user's writable sandbox, and an owner-chosen choice between personal
  directory and current-project-only write scope.
- Default template grants applied automatically to new and existing users.
- Separate viewer and editor roles beyond the three access levels above, and
  session guests.
- Limited-user sessions on macOS, Windows, or remote executors.

See also [Local access and passwords](/docs/local-access) and
[Security and privacy](/docs/security-and-privacy).
