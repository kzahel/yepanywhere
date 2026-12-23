# Agent and voice control of an open app, without requiring YA

Status: proposal, nothing implemented. Requested 2026-12-23.

An app or artifact open beside a session can be looked at but not driven. The
agent cannot step it, point at something in it, or ask what it shows, and
speech reaches only the composer. Define one small app-side contract that any
host can drive. YA is one host: it contributes the session, its microphone
channel and its speech recognition. The same app must also run with no YA
present (2026-12-23), so nothing in the contract may name YA or a particular
kind of app.

First consumers, chosen to differ: a slide talk (`next`, `down`, "show the
p99 row") and an interactive plot or report (filter, select, open a section).

## Placement this assumes

- Wide monitor: the [right pane](../../topics/session-right-pane.md),
  collapsible and restorable, or a new tab.
- Narrow window: the existing covering viewer, which hides the discussion
  until dismissed. A top/bottom split is not planned, and phone use is not a
  goal (2026-12-23).

## Reuse before inventing

- **MCP Apps** is already YA's host-to-frame protocol
  ([topic](../../topics/mcp-apps.md)): JSON-RPC over `postMessage`, with
  `ui/message` landing in the composer and `ui/update-model-context` held for
  the next turn. YA implements version `2026-01-26`, whose text does not
  describe calls from host to app. The current draft does, under
  [App-Provided Tools](https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/draft/apps.mdx):
  the app registers tools, and the host uses `tools/list` and `tools/call` on
  it.
- **[WebMCP](https://github.com/webmachinelearning/webmcp)** lets a page
  register tools of nearly the same shape with a supporting browser's own
  agent. Its status page lists a Chrome 149 origin trial. The API is still
  moving, so it belongs behind an adapter.

Recommendation: adopt the MCP Apps draft messages for ordinary artifacts and
proxied apps, not only for views an MCP server declared. Add only what is
missing below, as `_meta` or optional tools.

## App side

A small dependency-free script, bundled into the app, registers tools once and
connects to whichever host is present:

| Situation | Driver |
|---|---|
| Framed by a host (YA pane, or a host page in a new tab) | MCP Apps messages over `postMessage` |
| Plain tab in a WebMCP browser | the browser's agent |
| Plain tab, saved file, no network | the app's own keys and controls |

The last row is the baseline: every command has an ordinary control, and a
missing host is normal, not an error.

Optional conventions, each usable alone:

- **State.** A read-only `get_state` tool returns the current location and
  selection using stable ids. A location that should survive reload lives in
  the URL fragment, so a rebuilt artifact can reopen in place.
- **Direct commands.** A tool may list `keys` and short `phrases` in `_meta`.
  The host matches these itself, so "next" does not wait for a model.
- **Temporary marks.** `show_marks` and `clear_marks` draw text or an arrow
  against a stable element id. Marks belong to one revision, are dismissible,
  and are never written into the artifact's source. Today the agent can only
  imitate this by editing the artifact.

## Host side in YA

1. **Agent to app.** Add list and call verbs beside `ya-agent view`
   ([view inspection](../../topics/agent-self.md#view-inspection)). A call
   goes to one reporting tab, by default the selected one, and its result
   names that tab. No open app, an app without tools, and a timeout are
   distinct failures.
2. **New tab.** Open a host page that frames the app above a thin strip with
   text entry, microphone, and last-command status. The app then sees the same
   protocol as in the pane. The strip is also the standalone host for someone
   without YA, with speech optional there.
3. **Speech.** The host captures audio. The artifact origin's permissions
   policy denies the microphone
   (`packages/server/src/artifacts/ArtifactServer.ts`), and YA already owns
   [capture and warm mic](../../topics/streaming-speech-capture.md).

A finished utterance aimed at the app is handled in this order:

1. An exact declared phrase calls its tool directly.
2. Anything else goes to the session as a normal user turn with the app's
   state attached; the agent answers or calls tools.
3. An app may ask to receive transcript text, for dictation or for following
   a speaker. The user grants this per app, and it stops when the app loses
   focus or closes.

The mic's target, composer or app, is always visible and never switches by
itself.

**What to pass to the app.** Transcript text is the proposed default. Passing
recognizer configuration or a service connection would suit an app that needs
its own audio timing, but it also needs a microphone permission change and
short-lived credentials under the
[direct speech rules](../../topics/direct-xai-speech.md#contract). Defer it
until an app shows that text with timestamps is insufficient.

## Trust

- The app is untrusted. Tool names, descriptions, state and results are data
  to the agent, never instructions.
- An app cannot start a turn. `ui/message` keeps filling the composer only.
- The host checks the source window and origin on every message, and sends no
  YA credentials, audio, or unrelated session text.
- Calling an app tool is an action. The sandbox exception for view inspection
  covers read-only tools, so this needs its own review before sandboxed or
  limited-user sessions get it. Public shares get none of it.

## Boundaries with nearby work

- [Artifact review comments](artifact-review-comments.md) owns user comments
  and review rounds. Share its target ids; do not add comments here.
- [Agent-visible session view](agent-visible-session-view.md) owns which app
  is open. This owns what can be done with it.
- [Interactives § Meta-UI protocol](../../topics/interactives.md#meta-ui-protocol-comment-to-agent-from-the-app-view)
  proposed the app-to-agent half. MCP Apps' `ui/message` covers it.

## Smallest useful trial

One static HTML artifact with three tools: `get_state`, `go_to`, `show_marks`.

1. In the pane, the agent reads the state, moves the app and points at an
   element, with no reload.
2. In a new tab, typing "next" in the strip has the same effect as the key.
3. Saying "next" with a warm mic does it too, with no model call.
4. Opened from disk with networking off, the keys still work and nothing
   reports a missing host.

Repeat 1 and 2 with the second, unlike app before settling any names.

## Unresolved

- Whether to track the MCP Apps draft now or wait for its next dated version.
- Whether the app script lives in YA, in `~/agents`, or in its own package.
  It must be pinned and copied into builds, not coupled as a submodule.
- How to offer marks on artifacts built without the script. The pane cannot
  reach into another origin, so the artifact server would have to add it.
- Whether steering a busy session is the right default for step 2 of speech,
  or whether the utterance should queue.

Contributing-model: opus-5.6
