# Project Paths And Links

> A project is a folder. A symbolic link is a way to reach one, never a
> project of its own: work a person starts through a link belongs to the
> folder the link names at that moment, and stays there.

Topic: project-paths

Status: **implemented (2026-11-14)** for adding a project and starting a
session from the UI, on macOS and Linux. Qualified with real Claude and Codex
processes on both; see [limits](#limits).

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
- **A deleted temporary folder leaves the lists.** When a project's folder was
  under the system temporary directory and is gone, the project and its
  sessions leave the lists as if the project had been removed, unless a
  session is still running there. Probes and tests leave many of these. It
  returns when the folder does, and nothing is saved about it. A folder
  missing anywhere else stays listed, since it may have moved or be on an
  unmounted drive.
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
  is refused like any other when that worktree is gone, naming the worktree.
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
  spelling on Windows, as everywhere in this contract.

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
  sessions.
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

## See also

- [Session identity](session-identity.md): bindings, the saved project and
  conflict containment.
- [Project names](project-names.md): the name a project shows.
- [Project directory storage](project-directory-storage.md): none of this
  writes into a project.
