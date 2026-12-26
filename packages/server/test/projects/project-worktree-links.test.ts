import { chmod, mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { encodeProjectId } from "../../src/projects/paths.js";
import {
  ProjectWorktreeLinks,
  worktreeIdentityKey,
} from "../../src/projects/project-worktree-links.js";
import {
  addWorktree,
  createRepository,
  git,
} from "../utils/git-worktree-fixture.js";
import {
  closeTestDiscoveryDatabases,
  openTestDiscoveryDatabase,
} from "../utils/session-metadata-database.js";

let root: string;
let main: string;
let feature: string;
const allow = () => true;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "ya-worktree-links-")));
  main = await createRepository(join(root, "repo"));
  feature = await addWorktree(main, join(root, "repo-feature"), "feature");
});

afterEach(async () => {
  closeTestDiscoveryDatabases();
  await rm(root, { recursive: true, force: true });
});

/** The links a server started on this data directory would hold. */
const openLinks = () =>
  new ProjectWorktreeLinks(openTestDiscoveryDatabase(join(root, "data")));
const listed = (...paths: string[]) => paths.map((path) => ({ path }));

it("keeps a deleted worktree's owner across restarts, until the path is something else", async () => {
  const links = openLinks();
  expect(await links.sweep(listed(main, feature), allow)).toBe(true);
  const link = {
    worktreePath: feature,
    ownerPath: main,
    ownerProjectId: encodeProjectId(main),
  };
  expect(links.list()).toEqual([link]);
  // Nothing changed, so nothing is written or announced.
  const { revision } = links;
  expect(await links.sweep(listed(main, feature), allow)).toBe(false);
  expect(links.revision).toBe(revision);

  // Removed the usual way, then its record in the repository pruned.
  await rm(feature, { recursive: true });
  await git(main, "worktree", "prune");
  const restarted = openLinks();
  expect(restarted.list()).toEqual([link]);
  // The folder is still named by its transcripts, or by nothing at all.
  await restarted.sweep(listed(main, feature), allow);
  await restarted.sweep(listed(main), allow);
  expect(restarted.linkOf(feature)).toEqual(link);

  // An empty folder, then an unrelated repository, is not that worktree.
  await mkdir(feature);
  expect(await restarted.sweep(listed(main), allow)).toBe(true);
  expect(openLinks().list()).toEqual([]);
  await rm(feature, { recursive: true });
  await createRepository(feature);
  expect(await restarted.sweep(listed(main, feature), allow)).toBe(false);
});

it("drops a link when its folder becomes a repository, and moves it to a new owner", async () => {
  const links = openLinks();
  await links.sweep(listed(main, feature), allow);
  await git(main, "worktree", "remove", feature);
  const other = await createRepository(join(root, "other"));
  await addWorktree(other, feature, "feature");
  expect(await links.sweep(listed(main, other), allow)).toBe(true);
  expect(links.owningProjectId(encodeProjectId(feature))).toBe(
    encodeProjectId(other),
  );
  expect(openLinks().worktreesOf(encodeProjectId(other))).toEqual([feature]);

  await git(other, "worktree", "remove", feature);
  await createRepository(feature);
  expect(await links.sweep(listed(main, other), allow)).toBe(true);
  expect(openLinks().list()).toEqual([]);
});

it("links a folder below a worktree to the same folder of the main checkout", async () => {
  const links = openLinks();
  const app = join(feature, "packages", "app");
  // One the main checkout does not have stays a project of its own.
  const onlyThere = join(feature, "packages", "extra");
  await mkdir(onlyThere);
  await links.sweep(listed(main, feature, app, onlyThere), allow);
  expect(links.linkOf(app)?.ownerPath).toBe(join(main, "packages", "app"));
  expect(links.linkOf(onlyThere)).toBeUndefined();
});

it("never links a worktree of a bare repository or a submodule", async () => {
  const bare = join(root, "bare.git");
  await git(root, "clone", "-q", "--bare", main, bare);
  const ofBare = await addWorktree(bare, join(root, "of-bare"), "of-bare");
  const outer = await createRepository(join(root, "outer"));
  await git(outer, "submodule", "add", "-q", main, "inner");
  const links = openLinks();
  expect(
    await links.sweep(
      listed(main, bare, ofBare, outer, join(outer, "inner")),
      allow,
    ),
  ).toBe(false);
  expect(links.list()).toEqual([]);
});

it("changes nothing while access is undecided and unlinks once it is refused", async () => {
  const links = openLinks();
  await links.sweep(listed(main, feature), allow);
  await links.sweep(listed(main, feature), () => {
    throw new Error("projects are still loading");
  });
  expect(links.linkOf(feature)?.ownerPath).toBe(main);
  await links.sweep(listed(main, feature), () => false);
  expect(openLinks().list()).toEqual([]);
});

it("names the owner as its project is listed", async () => {
  const alias = join(root, "alias");
  await symlink(main, alias);
  const links = openLinks();
  await links.sweep(
    [{ path: alias, resolvedPath: main }, { path: feature }],
    allow,
  );
  expect(links.owningProjectId(encodeProjectId(feature))).toBe(
    encodeProjectId(alias),
  );
});

it.skipIf(process.platform === "win32")(
  "tells a backslash in a name from a folder separator",
  async () => {
    const slashed = join(root, "a", "b");
    const backslashed = join(root, "a\\b");
    await mkdir(join(root, "a"));
    await addWorktree(main, slashed, "slashed");
    await mkdir(backslashed);
    const links = openLinks();
    await links.sweep(listed(main, slashed, backslashed), allow);
    expect(worktreeIdentityKey(backslashed)).not.toBe(
      worktreeIdentityKey(slashed),
    );
    expect(links.linkOf(slashed)?.ownerPath).toBe(main);
    expect(links.linkOf(backslashed)).toBeUndefined();
    // An owner's name may hold one too.
    const odd = await createRepository(join(root, "odd\\repo"));
    const ofOdd = await addWorktree(odd, join(root, "of-odd"), "of-odd");
    await links.sweep(listed(ofOdd), allow);
    expect(links.linkOf(ofOdd)?.ownerPath).toBe(odd);
  },
);

it("judges a kept link by the project its owner has since come to belong to", async () => {
  const links = openLinks();
  await links.sweep(listed(main, feature), allow);
  // The worktree is gone, and its old project is now a worktree of another.
  await rm(feature, { recursive: true });
  await rm(main, { recursive: true });
  const other = await createRepository(join(root, "other"));
  await addWorktree(other, main, "was-a-project");

  // While that cannot be decided, nothing moves.
  const undecided = (worktree: string, owner: string) => {
    if (worktree === feature && owner === other)
      throw new Error("the user list is loading");
    return true;
  };
  expect(await links.sweep(listed(main, other), undecided)).toBe(false);
  expect(links.linkOf(feature)?.ownerPath).toBe(main);
  expect(links.linkOf(main)).toBeUndefined();

  const refused = (worktree: string, owner: string) =>
    !(worktree === feature && owner === other);
  expect(await links.sweep(listed(main, other), refused)).toBe(true);
  expect(links.linkOf(main)?.ownerPath).toBe(other);
  expect(links.linkOf(feature)).toBeUndefined();
  expect(links.worktreesOf(encodeProjectId(other))).toEqual([main]);
});

/** `/gone/a` filed under `middle`, itself filed under `/project`. */
async function chainThrough(middle: string) {
  const links = openLinks();
  await links.record("/gone/a", middle, allow);
  await links.record(middle, "/project", allow);
  expect(links.linkOf("/gone/a")?.ownerPath).toBe("/project");
  return links;
}

it("keeps a worktree's project while it is not known whether it may move up a shortened chain", async () => {
  // It is a repository of its own now, so it is nobody's worktree.
  const middle = await createRepository(join(root, "middle"));
  const links = await chainThrough(middle);
  await links.sweep([], (worktree, owner) => {
    if (worktree === "/gone/a" && owner === middle)
      throw new Error("the user list is loading");
    return true;
  });
  expect(links.linkOf("/gone/a")?.ownerPath).toBe("/project");
  expect(openLinks().linkOf("/gone/a")?.ownerPath).toBe("/project");

  expect(await links.sweep([], allow)).toBe(true);
  expect(links.linkOf(middle)).toBeUndefined();
  expect(links.linkOf("/gone/a")?.ownerPath).toBe(middle);
});

it("keeps that project even when access rules took the next link away", async () => {
  const links = await chainThrough("/gone/b");
  const rules = (mayKeep: boolean) => (worktree: string, owner: string) => {
    if (worktree === "/gone/b") return false;
    if (owner === "/gone/b") throw new Error("the user list is loading");
    return mayKeep;
  };
  await links.sweep([], rules(true));
  expect(links.linkOf("/gone/b")).toBeUndefined();
  expect(links.linkOf("/gone/a")?.ownerPath).toBe("/project");
  // Not when the rules refuse that project too.
  await links.sweep([], rules(false));
  expect(openLinks().list()).toEqual([]);
});

it("follows a kept link to its last owner, and files nothing by links in a circle", async () => {
  const database = openTestDiscoveryDatabase(join(root, "data"));
  const insert = database.prepare(
    "INSERT INTO project_worktree_links(worktree_identity_key,worktree_path,owner_project_id,owner_path,updated_at) VALUES(?,?,?,?,'')",
  );
  const chain = ["/gone/a", "/gone/b", "/gone/c", "/project"];
  for (const [from, to] of [
    ...chain.slice(0, -1).map((path, i) => [path, chain[i + 1]!] as const),
    ["/loop/a", "/loop/b"] as const,
    ["/loop/b", "/loop/a"] as const,
  ])
    insert.run(from, from, encodeProjectId(to), to);
  insert.finalize();
  const links = openLinks();
  expect(links.linkOf("/gone/a")).toEqual({
    worktreePath: "/gone/a",
    ownerPath: "/project",
    ownerProjectId: encodeProjectId("/project"),
  });
  expect(links.worktreesOf(encodeProjectId("/project"))).toEqual(
    chain.slice(0, -1),
  );
  expect(links.linkOf("/loop/a")).toBeUndefined();
  expect(links.worktreesOf(encodeProjectId("/loop/a"))).toEqual([]);
  // A check breaks the circle instead of following it.
  await links.sweep([], allow);
  expect(links.list().filter((l) => l.worktreePath.includes("loop"))).toEqual([
    expect.objectContaining({ worktreePath: "/loop/b" }),
  ]);
});

it("drops a link when the owner's folder becomes a repository of its own", async () => {
  const links = openLinks();
  const [app, ownerApp] = [feature, main].map((repo) =>
    join(repo, "packages", "app"),
  ) as [string, string];
  await links.sweep(listed(main, app), allow);
  expect(links.linkOf(app)?.ownerPath).toBe(ownerApp);
  // Checking out a branch without the folder is no reason to drop it.
  await rm(ownerApp, { recursive: true });
  expect(await links.sweep(listed(main, app), allow)).toBe(false);
  await createRepository(ownerApp);
  expect(await links.sweep(listed(main, app), allow)).toBe(true);
  expect(links.linkOf(app)).toBeUndefined();
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "keeps a link while the repository cannot be read",
  async () => {
    const links = openLinks();
    await links.sweep(listed(main, feature), allow);
    await chmod(join(main, ".git"), 0);
    try {
      expect(await links.sweep(listed(main, feature), allow)).toBe(false);
      expect(links.linkOf(feature)?.ownerPath).toBe(main);
    } finally {
      await chmod(join(main, ".git"), 0o755);
    }
  },
);

it("does not lose a link recorded while a check runs", async () => {
  const links = openLinks();
  const later = await addWorktree(main, join(root, "repo-later"), "later");
  let asked = () => {};
  const asking = new Promise<void>((resolve) => (asked = resolve));
  let answer = (_: boolean) => {};
  const sweep = links.sweep(listed(main, feature), () => {
    asked();
    return new Promise<boolean>((resolve) => (answer = resolve));
  });
  await asking;
  const recorded = links.record(later, main, allow);
  answer(true);
  expect(await recorded).toBe(main);
  await sweep;
  expect(new Set(openLinks().worktreesOf(encodeProjectId(main)))).toEqual(
    new Set([feature, later]),
  );
  // One that access rules refuse is not recorded at all.
  await links.sweep([], () => false);
  expect(await links.record(later, main, () => false)).toBeNull();
  expect(openLinks().list()).toEqual([]);
});
