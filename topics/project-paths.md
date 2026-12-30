# Project Paths And Links

> A project is a folder. A symbolic link is a way to reach one, never a
> project of its own: work a person starts through a link belongs to the
> folder the link names at that moment, and stays there.

Topic: project-paths

Status: **implemented (2026-11-14)** for adding a project and starting a
session from the UI, on macOS and Linux. Qualified with real Claude and Codex
processes on both; see [limits](#limits). Filing linked worktrees under their
project, opening their files, starting v0 sessions in them and switching
between them in Source Control: **implemented (2026-12-26)**.

## Why

A process started in a path that passes through a link runs in the real
folder. Claude records that real folder, while Codex records and re-reads
whatever path it was given. Treating the link's spelling as the project
therefore produced a second project card for the real folder, counts that
disagreed with lists, history that returned 404 once a link changed, a
warning that never cleared, and conversations that silently moved to another
folder when a link was retargeted. Resolving the path once, at the moment a
person selects it, removes the disagreement instead of reconciling it
afterward.

## Contract

- **Adding a project** registers the folder the given path names. Adding
  `~/work` when it is a link to `/Volumes/ext/work` adds the project
  `/Volumes/ext/work`; the link is not listed as a second project. The response
  carries that project, and the client continues with its id. The originally
  entered path (with `~` expanded to the home directory) is preserved as
  `displayPath` in project metadata so UI labels and copyable paths show the
  path the user recognizes, while harness launches continue to use the resolved
  physical folder as `cwd`.
- **Resolved path as a secondary lookup key.** When a stored project's `path`
  is itself a symlink (such as a pre-2026-11-14, provider-discovered, or
  limited-user project), discovery records its `realpath` as `resolvedPath`
  and indexes `resolved_identity_key` in `project_discovery_facts`. Project
  lookups and New Session path search check `path`, `displayPath`, and
  `resolvedPath` (as well as `~/`-shortened forms).
- **Starting a session from the UI** in any project starts it in the folder
  that project's path names now, and saves it under that folder's project.
  The creation receipt names that project. For a project that is a folder
  this changes nothing.
- **A saved session keeps its folder.** Its project, its provider's working
  folder and every later resume use the path saved when it started.
  Retargeting, renaming or removing a link afterward changes none of them.
  A link retargeted from folder A to folder B sends only sessions started
  afterward to B.
- **Two spellings of one folder are one project.** `/tmp/x` and
  `/private/tmp/x` on macOS, a link, and a chain of links all name the same
  project when started or added.
- **A folder replaced at the same path is the same project.** YA does not
  track a folder's filesystem identity. Deleting a folder and creating
  another at that path gives the saved sessions the new folder.
- **Saved history does not need the folder.** Opening a saved session reads
  its transcript whether or not the project folder, or a link to it, still
  exists. A missing folder never makes a saved session "not found".
- **Unadded temporary folders stay out of project lists.** Discovered projects
  strictly inside the system temporary directory (other than detached workspaces
  and projects added by hand) are omitted from `/api/projects` and v0 project
  lists unless a session is currently running there, and do not retain code
  names, whether or not their folder has been deleted yet. (A linked worktree
  under `/tmp` still folds into its owning project, and a server whose own
  `dataDir` is inside a temporary directory—such as an isolated test server—
  keeps unadded temporary projects visible by default.) When a temporary folder
  is deleted, it leaves the lists once idle and returns if the folder does. A
  folder missing anywhere else stays listed, since it may have moved or be on
  an unmounted drive.
- **Records of vanished projects are forgotten.** After a complete project
  read, a removed-project record or code name is dropped when its folder is
  gone, no session names it, and it was not added by hand. So deleting the
  transcripts of unwanted sessions clears everything else YA kept for their
  projects. A removed project with a limited user as owner keeps its record.
- **Detached workspaces are recreated at launch.** Starting or resuming
  in the shared No project workspace or a limited user's private workspace
  recreates that same temporary directory if it was deleted, including for
  sandboxed and hosted launches.
- **Continuing work in other projects needs the folder.** Sending to a stopped
  session whose folder is gone is refused with HTTP 409 and
  `reason: "project-folder-missing"`. The message names the folder, says the
  history is still available and that restoring the folder allows continuing.
  Nothing is started somewhere else, with one exception: a Claude session
  whose working folder was a worktree its transcript records for the saved
  project continues in the saved project, as Claude itself does
  ([Claude transcript relocation](session-identity.md#claude-transcript-relocation)).
  A session [created in a worktree](session-identity.md#folder-a-resumed-session-runs-in)
  is refused like any other when that worktree is gone, naming the worktree. It
  can still be [handed off](#continuing-a-worktrees-session) to its project.
  A session whose process is still running keeps accepting input.
- **A Claude session keeps its saved project when its link changes.** A
  session saved under a link is listed under that saved project even after
  the link is retargeted or removed, and no "could not be matched" warning is
  raised for it. See
  [session identity](session-identity.md#current-implementation).

## Linked Git worktrees

`packages/server/src/git/worktrees.ts` decides whether a folder is a linked
worktree of a project, from the repository's files and without running `git`:

- A folder's own `.git` file is only a claim. The repository's `worktrees/`
  entry must name that exact file back. A copied, linked or handwritten `.git`
  file makes no folder a worktree of someone else's repository, and neither
  does a registered worktree when it, or its own `.git`, was replaced by a
  link.
- On Windows, git's pointer files may spell a drive as WSL mounts it by
  default: `/mnt/c/repo` in a worktree made by `git` in WSL is `C:\repo`. Either
  file, or both, may do so, and every check here applies to the translated path.
  The path as Windows reads it wins when something exists there. Other WSL
  paths, such as `/mnt/wsl/...`, `/home/...` or a changed mount root, are not
  translated, so those folders count as no worktree. Paths a caller sends, such
  as v0's `worktreePath`, are not translated either.
- The registration and the repository must each have a valid `HEAD`, and the
  repository its object and ref stores. Otherwise the folder counts as no
  worktree; a detached `HEAD` only has no branch.
- Only regular files of plausible size are read, so a pipe or a huge file under
  one of git's names cannot stall a scan.
- A worktree belongs to the same place in the main working tree: its root to
  the repository root, and `packages/app` to `packages/app`, never to the root.
- The project's folder is resolved on its own as well, and must be in the main
  working tree of the same repository. A repository nested at the matching
  place is independent on either side.
- Neither path may follow a link or junction below its working tree's root, so
  a link inside the checkout is not the folder it leads to. A link that leads
  to the root, or from outside straight to the folder, is accepted.
- Worktrees of a bare repository, submodules and repositories whose `.git` is
  kept elsewhere have no main working tree to belong to and stay independent.
  So do those of a repository whose `core.bare` cannot be told from its own
  config: a value git would refuse, or an `[include]` that might set it.
- Both paths are compared by the folder they name on macOS and Linux, and by
  spelling on Windows, as everywhere in this contract. A backslash separates
  folders only on Windows; elsewhere it is part of a folder's name.

### A worktree's sessions are listed under its project

A linked worktree is not a project of its own. A session a person started in
one, inside or outside YA and with any provider, belongs to the main project:

- **One card.** Project lists, session lists, search, Inbox, counts, latest
  activity and v0's `projectId` all use the main project, including when it has
  no session of its own. An address saved with the worktree as the project
  still opens, is still changed or hidden as the main project, and a live share
  made for one still serves its session. The change is only in what is listed:
  the transcript, its binding and the folder the session resumes in stay the
  worktree's
  ([session identity](session-identity.md#folder-a-resumed-session-runs-in)).
- **The session names its worktree.** Session lists, details and metadata carry
  `worktreePath` when a session runs in a worktree of the project it is listed
  under. The session header shows that folder's name beside the project, with
  the full path as its tooltip. It links to
  [Source Control on that worktree](source-control.md#worktree-switcher). For a
  project below the repository root it names the worktree, not the folder both
  have. Public shares omit the path.
- **Links are remembered.** `project_worktree_links` records a worktree's owner
  once the check above has passed. Nothing on disk can say whose a deleted
  worktree was, so the record is kept and the sessions stay where they were,
  across restarts. It is dropped or changed only when the path exists again and
  is something else: a plain folder, a repository, or a worktree of another
  project. A path or repository that cannot be read changes nothing.
- **A link counts by where it ends.** The main project can itself become a
  worktree later. Sessions are then filed under the last project in the chain,
  and access rules judge the worktree against that one. Links that lead back
  to themselves file nothing. While the rules cannot answer for a new end, the
  worktree stays under the project it had, also when a link further along the
  chain is to be dropped.
- **One folder, one transcript store.** Two transcripts with one session id in
  two worktrees of a project are still an identity conflict, and are withheld
  as they would be in two projects: no list shows either, a request for the id
  answers 404, and neither is given a saved identity, in whatever order the
  folders and providers are read. A Claude and a Codex session count alike. An identity saved, or a folder recorded, before the second
  one appeared still says which is meant. Once one of the two is gone the
  other is listed and opens.
- **Checks are cheap.** Links are checked when projects are discovered and when
  the session catalog names a folder not seen before. Requests that arrive
  during a check share the next one. A folder with its own
  `.git/HEAD` is settled by that one lookup, and `git` is never run. An append to
  a worktree transcript updates the main project without discovery.
- **Adding a worktree adds its project.** `POST /api/projects` answers with the
  main project, as it does for a link. A name typed with it applies only if
  that project was not listed yet. A refused request leaves no link. Whether
  the user may have the project is checked in the step that links and lists
  it, and a project another request listed or hid meanwhile stays as that
  request left it. A worktree that may not be filed under its project after
  all is added as itself.
- **Access is not widened.** A worktree stays its own project when it or the
  main project belongs to a different limited user, when the main project
  belongs to a limited user and the worktree is outside their directory, or
  when a user's access to the worktree is higher than to the main project.
  Otherwise access to a project includes its worktrees' sessions
  ([limited users](limited-users.md#project-creation)).
- **Moving a session still wins.** One filed under another project by hand
  stays there. Moving it back to its worktree's project clears that choice.
- **Hiding goes by the project shown.** A worktree is shown or hidden with its
  project.
- **Files are granted by folder.** Rules that decide which files may be read
  keep treating each worktree as its own folder. A limited user who may read a
  worktree's session through the main project reads the worktree's files, or
  an artifact made there, only when their grants cover the worktree too.

### Files opened from a worktree's session

The main checkout can hold other bytes at the same relative path, so it never
stands in for the worktree:

- **A file is named by its folder's id.** A session's relative paths are
  resolved against its worktree, and every request for one of its files names
  the worktree folder's own project id: the viewer, raw and new-tab reads,
  folder lists, diffs, change badges, comments and shares, and the composer's
  `/v` and `@` file searches. Its own reads and
  tool-result images still name the project it is listed under. Links in
  session details, hydrated messages, the live stream and subagent transcripts
  agree. An older server does not know the id and answers 404, not with the
  main checkout's file.
- **An absolute path keeps its own folder.** A worktree's session that names
  the main checkout's file opens that file, and a session in the main checkout
  that names a worktree's file opens the worktree's, in the viewer and through
  `/api/local-file` and `/api/local-image` alike. `file-owner` answers with the
  worktree as the file's project. Where projects nest, the file belongs to the
  deepest one's folder in the worktree. A backslash separates folders only in a
  Windows project; elsewhere it stays part of the name.
- **A worktree needs no earlier session.** The superuser's file reads accept a
  worktree of a listed project that no scan has seen, once
  [the check above](#linked-git-worktrees) passes for that request. A project
  listed only for its worktrees' sessions counts, and so do its own files. A
  folder beside a project, a `.git` file the repository does not name back, a
  worktree of a repository that is no project here, a hidden project's
  worktree, and a worktree that is itself a hidden project are refused. That
  holds for the worktree's id and for an absolute path alike: a hidden
  worktree's file is not served, and `file-owner` names no project for it,
  though its main project is listed. The deepest worktree holding the file
  decides. Its id must spell the folder's real path, because access is judged
  by the path as written.
- **A reader without the folder learns nothing about it.** For a limited user
  whose grants do not cover the worktree, its requests answer 404 and the
  session's messages mark no name as an existing file. An image a tool named by
  path is reported as unavailable, without its size, and its bytes are refused
  even after another reader's request captured them. An image inside the
  transcript is part of the conversation and is shown.
- **A deleted worktree has no files.** The session still opens. Nothing in it
  is marked as a file, and a link made earlier opens to "not found".
- **Public shares gain nothing.** A share reads files as before: inside the
  folder of the project it was made for, never in a worktree, and it does not
  name the worktree. One made for a worktree's session under the main project
  can therefore show the main checkout's file for a relative name.

`packages/server/src/projects/worktree-file-folder.ts` decides which unlisted
worktrees may be read, `packages/server/src/sessions/session-file-folder.ts`
which folder a session's names belong to, and `SessionMetadataContext` in the
client which id a request uses.

Limits:

- A worktree deleted before this version ran was never verified. Its sessions
  keep their own card, and so do those of a worktree whose main checkout has no
  matching subfolder.
- Saving an edit and running a preview need a worktree that discovery lists,
  meaning one with a session.
- A review or a [project app](project-service.md) is stored for the folder it
  was made in.
- A fork or clone that an earlier version made of a session YA created in a
  worktree saved no worktree, and keeps running in the main checkout.

### Continuing a worktree's session

A session that runs in a worktree goes on there, whether a person started it in
a terminal or YA
[created it there](session-identity.md#folder-a-resumed-session-runs-in):

- **Successors stay in the worktree.** Fork, Clone, Restart in either mode, the
  handoff of a cold session, fork after a summary and title generation all run
  in it, and the new session is listed under the main project with the same
  worktree badge. A bang command runs there too. A successor of a session YA
  created saves the worktree and its owner, as its source did. One of a session
  started by hand saves neither, because the worktree's link files it.
- **A moved session has left.** Successors of a session filed under another
  project run in that project's folder. A sandboxed session's run in its
  sandbox folder.
- **A deleted worktree is refused, not replaced.** Those actions, rewinding and
  `/clearloop` answer 409 with `reason: "project-folder-missing"`, as sending
  does. Nothing starts in the main checkout under the name of the worktree.
  Output of earlier bang commands stays readable for a session YA created.
- **Only a folder known to be gone counts as deleted.** One that cannot be read,
  such as on an unmounted volume, answers 503 and nothing starts.
- **The worktree is checked again at the start.** A summary, a compaction or a
  full worker queue can hold a successor back while the folder is deleted, or
  another repository takes its path. Right before the transcript is copied,
  before a provider writes the summary and before the new session's provider
  starts, the folder must still be a linked worktree of the project it belonged
  to when the user asked. That project is saved with the request as
  `worktreeOwner`, since a scan may have dropped the replaced worktree's link by
  then. It serves only this check and does not decide where the session is
  listed. Otherwise nothing is copied or started, and the refusal has the code
  `worktree_unavailable` or, for a fork, names the session that keeps the saved
  request. A session that `/clear` starts there is checked the same way.
  `packages/server/src/supervisor/creation-worktree.ts` owns this check.
- **A handoff can leave a deleted worktree.** It needs only the transcript, so
  it reads what the session saved and starts in the folder of the project the
  session is listed under, with no worktree of its own. That is the main
  project, or the one a sandboxed session was moved to. This holds for every
  provider. The preview and the
  restart report where in
  [`handoffTarget`](restart-handoff-template.md#where-the-successor-starts).
  When that project's folder is gone too, both answer 404. A cold session's
  automatic handoff does not do this, because nobody chose to change folders.
- **The user is offered that handoff.** The error for a message refused this
  way has a **Continue in main project** button. It opens the Handoff dialog,
  as the session menu does. The dialog then names the deleted worktree, says
  where the handoff starts and disables Fork. Servers
  without the `deleted-worktree-handoff` capability get no button.
- **Access goes by the worktree.** A limited user needs to be allowed to start
  sessions in the worktree to resume, fork or clone its session, whoever
  started it. A saved request for one is checked against the current grants
  again before it starts, for the worktree as well as its project. Restart is
  not open to them.

`packages/server/src/routes/session-work-project.ts` opens the folder, or
refuses, for all of these.

### Listing and choosing a repository's worktrees

`listLinkedWorktrees` reads what a repository has registered now, from its
files and without running `git`. It is not the same list as the remembered
links above, which keep deleted worktrees and only cover folders that hold
sessions or were added.

- **Source Control** lists them for the selected project, and reads, compares,
  pulls and pushes the one chosen, seen by a scan or not
  ([worktree switcher](source-control.md#worktree-switcher)).
- **HTTP v0** starts a session in one when `createSession` names its
  `worktreePath`, and refuses a folder that is no worktree of the project
  ([run in a Git worktree](http-api-v0.md#run-in-a-git-worktree)).

Neither creates or removes a worktree, and neither makes one a project.

## What a provider is told

A provider process is started in the physical folder and inherits no `PWD`.
The server removes `PWD` and `OLDPWD` from its own environment at startup
(`packages/server/src/startupEnv.ts`): they are the launching shell's
spelling of its directory, and a child started in that same folder would
trust them over `getcwd`. Bash does, and so does Go's `os.Getwd`, which is
how a server launched from `~/ya` made `agy` record that link as a workspace
beside the real folder for every session in the project
([Antigravity](antigravity.md)). A provider that names its own folder
therefore names the real one.

A provider run outside YA from a linked directory can still record the link
alone: `agy`'s own terminal UI does, because it trusts its shell's `PWD`.
YA files such a session under the folder the recorded path names when it
catalogs it (`readAntigravityMetadata`), and adopts it under that folder, so
the link gets no project of its own. A discovered Antigravity session that
was adopted under a link's spelling before 2026-12-11 moves to that folder
the first time it is listed (`rehomeDiscovered`), and only then: once its
saved project is a folder, retargeting the link moves nothing. Only a
session YA discovered moves; one a person started in a link-spelled project
keeps it, as [upgrades](#upgrades) says. Claude and Codex record the
physical folder themselves.

One limit follows. If such a link is retargeted, the catalog counts the
session under the link's new folder while the session stays listed under
its saved one, since `agy` recorded only the link.

## Upgrades

No stored record is rewritten. Resolving an old link today says where it
points now, not where a session ran, so sessions saved under a link's
spelling keep that project and their public ids. After upgrading:

- A project whose path is already a folder behaves exactly as before.
- A project saved under a link's spelling keeps its card and its old
  sessions. Sessions started in it from the UI land in the real folder's
  project, so such a project divides once into the old card and the real
  folder's card, and nothing moves afterward.
- This applies to every project on a host whose home directory is itself
  reached through a link (Fedora Atomic's `/home`, a network home), because
  each such path differs from its real path.

## Limits

- **Limited users.** Their ownership and grants name a project by its
  selected path ([limited users](limited-users.md#project-creation)). A
  project a limited user owns, a session a limited user starts, and an added
  path a limited user may already reach all keep the selected path. A
  superuser's own session in a link-spelled project shared by grant lands in
  the real folder's project, which that grant does not cover.
- **Automation keeps the project it was given.** The Project Queue, the
  [HTTP v0](http-api-v0.md) create operation, review launches and
  continuations of an existing session (fork, clone, restart) start in the
  project they name. Each is keyed to that project or continues one of its
  sessions. The v0 operation can also name a
  [worktree of that project](http-api-v0.md#run-in-a-git-worktree) to run in.
- **Windows** paths are not resolved. A Windows process keeps the path it was
  given, and resolving there rewrites mapped and `subst` drives to network
  paths.
- **Other providers** take the same resolved path, since resolution happens
  before a provider is chosen, but only Claude and Codex are qualified with
  real processes.
- The remaining defects for projects saved under a link before this contract
  are recorded in the
  [narrowed gap](../gaps/link-spelled-projects-saved-before-path-resolution.md).

## Verification

`packages/server/test/native-app/app-project-link.test.ts` runs the pinned
Claude and Codex executables through the real application: a session started
through a link is saved and listed under the folder, resumes in that folder
after the link is retargeted (asserted from the shell's own `pwd` output),
stays readable with the folder deleted, and is then refused on resume.
`test/projects/launch-project.test.ts` covers the resolution rule,
`test/routes/projects.test.ts` adding through a link, and
`test/sessions/catalog-identity-projection.test.ts` a saved Claude session
whose link changes.

For worktrees, `test/git/worktrees.test.ts` covers the check itself and
`test/projects/project-worktree-links.test.ts` the remembered links, both on
real repositories. `test/routes/folded-worktree-projects.test.ts` lists, reads
and adds Claude, Codex and Antigravity worktree sessions through the whole app,
and hands off all five providers' sessions from a deleted worktree;
`test/routes/worktree-session.test.ts` resumes and continues one in every way,
for sessions started by hand and by YA, before and after its worktree is
deleted; and `test/auth/project-creation-app.test.ts` covers limited users.
`test/routes/worktree-session-files.test.ts` opens files whose bytes differ
between the two checkouts through every address, and refuses look-alikes.
`WorktreeSessionFileLinks.test.tsx` covers the client's links and requests.
`test/routes/source-control-worktrees.test.ts` and
`GitStatusPage.worktrees.test.tsx` cover the switcher.

## See also

- [Session identity](session-identity.md): bindings, the saved project and
  conflict containment.
- [Project names](project-names.md): the name a project shows.
- [Project directory storage](project-directory-storage.md): none of this
  writes into a project.
