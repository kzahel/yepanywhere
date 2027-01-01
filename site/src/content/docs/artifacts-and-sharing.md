---
title: Artifacts and sharing
description: Preview agent-built HTML safely in an isolated viewer, and deliberately publish read-only live or frozen session links and file links.
---

Agents often produce something you want to look at or show someone: an HTML
report, a prototype page, an image, a recording. Yep Anywhere separates two
jobs:

- **Previewing** an artifact yourself, through your normal authenticated
  connection, with active content kept away from Yep Anywhere's own origin.
- **Sharing** a session or file with someone else through a deliberate,
  revocable public link.

## Source first, scripts isolated

Agent- or project-written HTML, SVG, and XML never run on Yep Anywhere's own
web origin, where they could borrow your signed-in session. Opening such a
file can show its source or a scriptless preview. Downloading it returns the
original bytes as an attachment that the browser does not execute.

Running a page's scripts happens only in a separate, credential-free origin:

- **Managed previews through the hosted client.** When you use
  [yepanywhere.com/remote](https://yepanywhere.com/remote), or a compatible
  [Chrome extension](/docs/chrome-extension#current-limits) build, with a
  current server, opening an HTML file in preview runs it in a fresh
  `artifact-<random>.yepanywhere.com` origin for that viewer. No listener,
  public address, or tunnel needs configuring. Its files travel over your
  authenticated, end-to-end encrypted connection under a read-only lease that
  lasts 30 minutes and ends on server restart. **Stop** returns to the
  scriptless view. This path is qualified in Chrome.
- **Your own artifact address.** In **Settings → Apps**, you can instead serve
  artifacts from an address you configure, such as
  `http://artifacts.localhost:3400` locally or a public HTTPS address behind
  your own tunnel. A configured address takes precedence. Those documents
  travel directly to that address rather than through the encrypted relay, so
  a TLS-terminating proxy can read them. Links expire after a configurable
  1 to 30 days (7 by default).

When neither a managed viewer nor a usable configured artifact address is
available, HTML stays in source or scriptless preview.

### Running local HTML

**Scripts paused** (**JS off** on a phone) means the page contains scripts
that are disabled. Select the label or play icon to run the page. Opening
the running local preview in a new tab takes you directly to the isolated
page. **Copy viewer link** still copies the File Viewer address.

To run local HTML previews automatically, turn on **Run scripts automatically
when opening HTML previews** in **Settings → Apps → Local HTML previews**.
It starts off, applies only to this browser on a local connection with
`artifacts.localhost`, and also applies when opening a preview in a new tab.
Only enable it if you trust the files you open and their folders.

### What a preview can reach

A preview can load neighboring files in the HTML file's folder: styles,
images, fonts, scripts, modules, JSON, and linked pages. No manifest or ZIP is
needed. It cannot use Yep Anywhere's APIs or your credentials.

Treat the folder as readable by the page: a script can read and send out any
non-hidden file in that folder, so an entry file at a project's root exposes
the whole project to its own scripts. Keep untrusted bundles in their own
folder. The preview does not run a project's dev server or emulate a backend.

## Public sharing

Public sharing is opt-in and is a **different trust boundary** from Remote
Access. Remote Access traffic is end-to-end encrypted, so the relay cannot
read it. Public share traffic is not: anyone with the link can read the shared
content, and a relay or share operator who inspects the relay can see the
request, its secret, and the response.

Review content before sharing, and revoke links when they are no longer
needed. Public sharing requires **Public Read-Only Share** in Remote Access
settings and a working relay connection to create new links.

### Session links

From a session's **Share** action you can create a read-only link:

- A **live** link follows the session as it continues. **Stop live updates**
  converts it to a frozen snapshot without revoking it.
- A **frozen** link captures the conversation through its latest completed
  turn, and that transcript does not change afterward. Project files it links
  to are frozen with it only when the server's filesystems support a
  copy-on-write snapshot. Otherwise those files are read live from the
  project, so later edits can be exposed; owner and viewer then see a warning
  saying so.

A live link can also open images, video and audio stored outside the project,
if the conversation shows them and they are in a folder allowed under the
server's file access setting. Frozen links can't open files outside the project.

A session can have several links; each is revoked independently. Source
Control is never exposed through a share.

### Include delegated work

A link starts with just the session you're sharing. When sharing a
[project boss](/docs/project-boss), use **Include workers** to choose up
to 32 workers. The selection stays fixed. Removing a worker from the boss
later leaves its shared history accessible until you revoke the link.

**Include subagents** also shares nested subagents of the main session
and selected workers, including future subagents while live. A link can
show up to 256 subagents. If the full set can't be captured, freezing
fails and the link stays live.

Viewers switch transcripts under **Delegated work**. Check each included
session's history, tool output and linked files before sharing. A worker
can disclose information the boss never mentioned. Even a link to the
boss alone can show details the boss quoted.

### File links

From the File Viewer you can share a single project file. A file link serves
that file and the assets it references as they currently exist, so later
edits appear. It is not a snapshot. The File Viewer can also serve the file at
its own readable address under **Serve at its own address**; that address and
the share link are managed separately, and revoking one does not stop the
other.

### Manage and revoke

- Revoke a single link, every link for a session, or every public link on
  the server from the share manager. Left- or right-click the session's
  broadcast icon, or use **Manage all public shares** beside the setting.
- Turning **Public Read-Only Share** off revokes every session and file link.
  Turning it back on starts empty.

A viewer's browser tab is not an identity. Revoking the link is the only way
to remove a link holder's access.

See also [Security and privacy](/docs/security-and-privacy),
[Files and source control](/docs/files-and-source-control), and
[Project apps and hosted apps](/docs/project-apps).
