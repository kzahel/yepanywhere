---
title: Machine Control and device streaming
description: Offer the separately installed Machine Control app to agents, and stream and control Android devices, emulators, and iOS Simulators from the browser with Device Bridge.
---

Yep Anywhere has two separate, opt-in ways to work with screens beyond the
transcript:

- **Machine Control** lets an *agent* operate the server's desktop and
  browser through the separately installed
  [Machine Control](https://machinecontrol.dev/downloads/) app.
- **Device Bridge** lets *you* watch and touch-control Android devices,
  Android emulators, and iOS Simulators from any browser.

Both are off by default.

## Machine Control

Machine Control is an independent desktop app that owns its own installation,
updates, OS permissions, approvals, and grants. Yep Anywhere does not
download, install, start, or update it. Yep Anywhere's part is to find a
verified installation on the server's computer and tell eligible agent
sessions how to call it.

### Set it up

1. On the computer running the Yep Anywhere server, install Machine Control
   and grant its operating-system permissions there.
2. Open **Settings → Machine Control**. The pane shows the verified version,
   or says the app is missing or could not be verified and links to the
   download page.
3. Choose where to offer it:
   - Turn on **Offer Machine Control to agents** to offer it to every
     eligible new session by default, or
   - leave that off and turn on **Machine Control** in a single session's
     advanced **New Session** options.

An explicit per-session choice always wins over the server default. The
setting applies at the next provider launch, including a resumed session's
next process.

### Verification

Before offering the app, Yep Anywhere verifies the installed package and its
command-line dependencies against Machine Control's official publisher:
the signed app and Team ID on macOS, publisher signatures and catalogs on
Windows, and a signed receipt on Linux. Trust comes from the signature, not
the install location, and verification is repeated at each launch. A missing
or tampered installation is never offered. If only the server default
selected Machine Control, the session simply starts without it; an explicit
request refuses to launch.

### Which sessions can use it

Local Claude-family sessions outside plan mode, unrestricted local Codex
sessions, and local pi sessions *(pi eligibility ships in upcoming 0.15.2 /
source)*. Remote executors, Yep Anywhere sandboxes, and other providers are not
eligible.

### What it does and does not grant

Offering Machine Control adds the verified command and its instructions to
the agent's context. It grants **no** access by itself: Machine Control asks
for and enforces its own approvals on the desktop. Closing a session or
stopping its provider does not revoke access Machine Control already granted;
use Machine Control's own Stop or let its grant expire.

Integration has been accepted in separately tested configurations: native and
browser use on macOS and Windows, and on Linux x64 GNOME Wayland the installed
command-line and core desktop scope only. Linux model and browser use are not
yet accepted. Machine Control is not a sandbox for the server's user account.

## Device Bridge: stream Android and iOS Simulators

Device Bridge streams a device screen to your browser over WebRTC and sends
your taps, gestures, and navigation buttons back. Use it to check a layout or
walk through a flow on a mobile build an agent just produced.

- **Android** devices and emulators connect through ADB on the server.
- **iOS Simulators** on a Mac connect through `simctl`. Real iOS devices are
  not supported.
- **ChromeOS** test machines can be added under **ChromeOS Hosts** as SSH
  host aliases from the server's SSH config.

To set it up:

1. Install ADB (Android platform tools) on the server and make sure it is on
   the server's `PATH`. The streaming helper is started with ADB, so this is
   needed even if you only stream iOS Simulators.
2. Turn on **Settings → Device Bridge → Enable Device Bridge** only when you
   need it.
3. If Settings says the bridge runtime needs downloading or updating, use its
   download action. The server then starts the installed helper on demand.

Discovered devices appear in the **Devices** tab. Stream settings trade frame
rate and resolution against bandwidth, and adaptive quality lowers the frame
rate when packets drop. WebRTC signaling follows whichever connection your
browser already uses to reach the server, direct or relay; video and touch
data then use a WebRTC peer connection.

Device Bridge is experimental. It is a review tool for builds on the host; it
is not the Yep Anywhere Android companion app.

See also [Files and source control](/docs/files-and-source-control) and
[Sessions and approvals](/docs/sessions-and-approvals).
