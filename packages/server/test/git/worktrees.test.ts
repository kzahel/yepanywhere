import { execFile } from "node:child_process";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  isLinkedWorktreeOf,
  listLinkedWorktrees,
  resolveGitWorktree,
} from "../../src/git/worktrees.js";

const execFileAsync = promisify(execFile);
const posix = it.skipIf(process.platform === "win32");

let root: string;
let main: string;
let feature: string;
let detached: string;

async function git(cwd: string, ...args: string[]) {
  await execFileAsync("git", [
    "-C",
    cwd,
    "-c",
    "user.email=a@example.com",
    "-c",
    "user.name=a",
    "-c",
    "protocol.file.allow=always",
    ...args,
  ]);
}

async function repository(name: string) {
  const dir = join(root, name);
  await mkdir(join(dir, "packages", "app"), { recursive: true });
  await writeFile(join(dir, "packages", "app", "a.txt"), "a");
  await git(dir, "init", "-q", "-b", "main");
  await git(dir, "add", "-A");
  await git(dir, "commit", "-q", "-m", "one");
  return dir;
}

/** A folder whose `.git` file claims `gitDir`. */
async function claimant(name: string, gitDir: string) {
  const dir = join(root, name);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, ".git"), `gitdir: ${gitDir}\n`);
  return dir;
}

// Read-only fixture shared by the file; tests that change a repository make
// their own.
beforeAll(async () => {
  // Git records physical, long-form paths; a temp root may be neither.
  root = await realpath(await mkdtemp(join(tmpdir(), "ya-worktrees-")));
  main = await repository("repo");
  feature = join(root, "repo-feature");
  detached = join(root, "repo-detached");
  await git(main, "worktree", "add", "-q", "-b", "work/feature", feature);
  await git(main, "worktree", "add", "-q", "--detach", detached);
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("resolveGitWorktree", () => {
  it("reports a main working tree as its own owner, at any depth", async () => {
    expect(await resolveGitWorktree(main)).toEqual({
      worktreeRoot: main,
      mainRoot: main,
      ownerPath: main,
      gitDir: join(main, ".git"),
      commonDir: join(main, ".git"),
      isLinkedWorktree: false,
      relativeSubpath: "",
      branch: "main",
    });
    const app = join(main, "packages", "app");
    expect(await resolveGitWorktree(app)).toMatchObject({
      worktreeRoot: main,
      ownerPath: app,
      relativeSubpath: join("packages", "app"),
      isLinkedWorktree: false,
    });
  });

  it("maps a linked worktree to the same place in its main one", async () => {
    expect(await resolveGitWorktree(feature)).toEqual({
      worktreeRoot: feature,
      mainRoot: main,
      ownerPath: main,
      gitDir: join(main, ".git", "worktrees", "repo-feature"),
      commonDir: join(main, ".git"),
      isLinkedWorktree: true,
      relativeSubpath: "",
      branch: "work/feature",
    });
    expect(
      await resolveGitWorktree(join(feature, "packages", "app")),
    ).toMatchObject({
      worktreeRoot: feature,
      ownerPath: join(main, "packages", "app"),
      relativeSubpath: join("packages", "app"),
      isLinkedWorktree: true,
    });
    expect(await resolveGitWorktree(detached)).toMatchObject({
      isLinkedWorktree: true,
      branch: null,
    });
  });

  it("reads the relative pointers of worktree.useRelativePaths", async () => {
    const repo = await repository("relative");
    const tree = join(root, "relative-tree");
    await git(repo, "worktree", "add", "-q", "--detach", tree);
    const gitDir = join(repo, ".git", "worktrees", "relative-tree");
    await writeFile(join(tree, ".git"), `gitdir: ${relative(tree, gitDir)}\n`);
    await writeFile(
      join(gitDir, "gitdir"),
      `${relative(gitDir, join(tree, ".git"))}\n`,
    );
    expect(await resolveGitWorktree(tree)).toMatchObject({
      isLinkedWorktree: true,
      ownerPath: repo,
    });
    expect(await listLinkedWorktrees(repo)).toMatchObject([{ path: tree }]);
  });

  posix("sees through links to a worktree and its subfolders", async () => {
    const link = join(root, "link-to-app");
    await symlink(join(feature, "packages", "app"), link);
    expect(await resolveGitWorktree(link)).toMatchObject({
      worktreeRoot: feature,
      ownerPath: join(main, "packages", "app"),
      isLinkedWorktree: true,
    });
  });

  it("answers null outside a repository and for what is not there", async () => {
    const plain = join(root, "plain");
    await mkdir(plain);
    expect(await resolveGitWorktree(plain)).toBeNull();
    // A deleted worktree nested in its repository is not a repository folder.
    expect(await resolveGitWorktree(join(main, "removed"))).toBeNull();
    const malformed = join(root, "malformed");
    await mkdir(malformed);
    await writeFile(join(malformed, ".git"), "not a pointer\n");
    expect(await resolveGitWorktree(malformed)).toBeNull();
  });

  it("keeps a submodule independent of the repository holding it", async () => {
    const outer = await repository("outer");
    await git(outer, "submodule", "add", "-q", main, "sub");
    const sub = join(outer, "sub");
    expect(await resolveGitWorktree(sub)).toMatchObject({
      worktreeRoot: sub,
      isLinkedWorktree: false,
      mainRoot: null,
      ownerPath: null,
    });
    expect(await isLinkedWorktreeOf(outer, sub)).toBe(false);
  });

  it("gives worktrees of a bare repository no owner", async () => {
    // `.git` is the usual name for the bare clone beside its worktrees.
    for (const name of [join("bare-a", "repo.git"), join("bare-b", ".git")]) {
      const bare = join(root, name);
      const tree = join(dirname(bare), "tree");
      await git(root, "clone", "-q", "--bare", main, bare);
      await git(bare, "worktree", "add", "-q", "--detach", tree);
      expect(await resolveGitWorktree(tree)).toMatchObject({
        worktreeRoot: tree,
        isLinkedWorktree: true,
        mainRoot: null,
        ownerPath: null,
      });
      expect(await isLinkedWorktreeOf(dirname(bare), tree)).toBe(false);
      expect(await listLinkedWorktrees(tree)).toMatchObject([{ path: tree }]);
    }
  });

  it("reads core.bare as git does", async () => {
    const repo = await repository("config");
    const tree = join(root, "config-tree");
    await git(repo, "worktree", "add", "-q", "--detach", tree);
    const owned = async (config: string, own?: string) => {
      await writeFile(join(repo, ".git", "config"), config);
      const perTree = join(repo, ".git", "config.worktree");
      if (own === undefined) await rm(perTree, { force: true });
      else await writeFile(perTree, own);
      const { ownerPath } = (await resolveGitWorktree(tree))!;
      return ownerPath === repo;
    };
    for (const value of [
      ...["", " = true", " = YES", " = on", " = -1", " = 01", " = 0x10"],
      ...[" = 1k", ' = "true"', " = true ; why", " = true#why", " ; why"],
      // Not a boolean: git refuses the repository.
      ...[" = maybe", " = 08", ' = "tr', " = true \\"],
    ]) {
      expect(await owned(`[core]\n\tbare${value}\n`), value).toBe(false);
      expect(await owned(`[core]\r\n\tbare${value}\r\n`), value).toBe(false);
    }
    for (const value of [" =", ' = ""', " = false", " = no # yes", " = 0x0"])
      expect(await owned(`[core]\r\nbare${value}\r\n`), value).toBe(true);
    expect(await owned("")).toBe(true);
    expect(await owned("[core] BARE = 1\n[core]\nbare = 0\n")).toBe(true);
    expect(await owned('[core]\nbare = 0\n[core "x"]\nbare = 1\n')).toBe(true);

    // Git reads the second file only with its extension.
    const split = (value: string) =>
      `[core]\nbare = false\n[extensions]\r\n\tworktreeConfig = ${value}\r\n`;
    const bare = "[core] bare ; yes\n";
    expect(await owned("[core]\nbare = false\n", bare)).toBe(true);
    expect(await owned(split("false"), bare)).toBe(true);
    expect(await owned(split("true"), bare)).toBe(false);
    expect(await owned(split("true"), "[core]\nbare = false\n")).toBe(true);
    expect(await owned(split("true"))).toBe(true);
    expect(await owned(split("maybe"))).toBe(false);

    // An included file may set core.bare, before or after this one does.
    const include = "[include]\n\tpath = other\n";
    const conditional = '[includeIf "gitdir:~/[ab]/"]\r\n\tpath = other\r\n';
    for (const section of [include, conditional, "[Include] path = other\n"]) {
      const plain = "[core]\nbare = false\n";
      expect(await owned(plain + section), section).toBe(false);
      expect(await owned(section + plain), section).toBe(false);
      expect(await owned(split("true"), section), section).toBe(false);
      // Git does not read this file without the extension.
      expect(await owned(plain, section), section).toBe(true);
    }
    expect(await owned("[core]\nbare = 0\n# [include]\n")).toBe(true);
  });

  it("requires the object and ref stores of the shared repository", async () => {
    const repo = await repository("layout");
    const tree = join(root, "layout-tree");
    await git(repo, "worktree", "add", "-q", "--detach", tree);
    const recognized = async () =>
      [
        (await listLinkedWorktrees(repo)).length,
        await isLinkedWorktreeOf(repo, tree),
      ] as const;
    const part = (name: string) => join(repo, ".git", name);
    expect(await recognized()).toEqual([1, true]);
    for (const name of ["objects", "refs"]) {
      await rename(part(name), part("aside"));
      expect(await recognized(), name).toEqual([0, false]);
      await writeFile(part(name), "");
      expect(await recognized(), `${name} file`).toEqual([0, false]);
      await rm(part(name));
      await rename(part("aside"), part(name));
    }
    await rename(part("refs"), part("reftable"));
    expect(await recognized()).toEqual([1, true]);
  });

  it("reads only regular repository files of plausible size", async () => {
    const repo = await repository("files");
    const tree = join(root, "files-tree");
    await git(repo, "worktree", "add", "-q", "--detach", tree);
    const common = join(repo, ".git");
    const entry = join(common, "worktrees", "files-tree");
    await writeFile(
      join(common, "config"),
      "[core]\nbare = false\n[extensions]\nworktreeConfig = true\n",
    );
    await writeFile(join(common, "config.worktree"), "");
    const check = () => isLinkedWorktreeOf(repo, tree);
    expect(await check()).toBe(true);
    for (const [file, limit] of [
      [join(tree, ".git"), 64],
      [join(entry, "gitdir"), 64],
      [join(entry, "commondir"), 64],
      [join(entry, "HEAD"), 64],
      [join(common, "HEAD"), 64],
      [join(common, "config"), 256],
      [join(common, "config.worktree"), 256],
    ] as const) {
      const aside = join(root, "files-aside");
      const valid = await readFile(file, "utf8");
      // Line endings alone keep the content valid at any size.
      await writeFile(file, valid.padEnd(limit * 1024, "\n"));
      expect(await check(), `${file} at its limit`).toBe(true);
      await writeFile(file, valid.padEnd(limit * 1024 + 1, "\n"));
      expect(await check(), `${file} over its limit`).toBe(false);
      await writeFile(file, valid);
      if (process.platform === "win32") continue;
      await rename(file, aside);
      await symlink(aside, file);
      expect(await check(), `${file} as a link`).toBe(false);
      await rm(file);
      // Opening a pipe with no writer would never return.
      await execFileAsync("mkfifo", [file]);
      expect(await check(), `${file} as a pipe`).toBe(false);
      await rm(file);
      await rename(aside, file);
      expect(await check(), file).toBe(true);
    }
  });

  it("refuses a repository or registration without a valid HEAD", async () => {
    const repo = await repository("heads");
    const tree = join(root, "heads-tree");
    await git(repo, "worktree", "add", "-q", "-b", "work/heads", tree);
    const entry = join(repo, ".git", "worktrees", "heads-tree");
    const recognized = async () =>
      [
        (await listLinkedWorktrees(tree)).length,
        await isLinkedWorktreeOf(repo, tree),
      ] as const;
    for (const gitDir of [entry, join(repo, ".git")]) {
      const head = join(gitDir, "HEAD");
      const valid = await readFile(head, "utf8");
      for (const content of [
        undefined,
        "",
        "main\n",
        "ref: main\n",
        "abc123",
      ]) {
        await rm(head, { force: true });
        if (content !== undefined) await writeFile(head, content);
        expect(await recognized(), `${head}: ${content}`).toEqual([0, false]);
        expect(await resolveGitWorktree(tree)).toBeNull();
      }
      for (const oid of ["a".repeat(40), "b".repeat(64)]) {
        await writeFile(head, `${oid}\n`);
        expect(await recognized()).toEqual([1, true]);
      }
      await writeFile(head, valid);
    }
    await writeFile(join(entry, "HEAD"), `${"a".repeat(40)}\n`);
    expect(await listLinkedWorktrees(repo)).toMatchObject([{ branch: null }]);
  });

  posix("keeps the spaces a folder name ends in", async () => {
    const repo = await repository("spaces ");
    const tree = join(root, "spaces tree ");
    await git(repo, "worktree", "add", "-q", "--detach", tree);
    expect(await resolveGitWorktree(tree)).toMatchObject({
      worktreeRoot: tree,
      ownerPath: repo,
      isLinkedWorktree: true,
    });
    expect(await isLinkedWorktreeOf(repo, tree)).toBe(true);
    // So may the registration's own name, which only the pointer spells.
    const registry = join(repo, ".git", "worktrees");
    const [name] = await readdir(registry);
    const entry = join(registry, "renamed ");
    await rename(join(registry, name!), entry);
    await writeFile(join(tree, ".git"), `gitdir: ${entry}\r\n`);
    expect(await isLinkedWorktreeOf(repo, tree)).toBe(true);
    // The name without its space is another folder.
    const trimmed = tree.trimEnd();
    await mkdir(trimmed);
    await copyFile(join(tree, ".git"), join(trimmed, ".git"));
    expect(await isLinkedWorktreeOf(repo, trimmed)).toBe(false);
    expect(await listLinkedWorktrees(repo)).toMatchObject([{ path: tree }]);
  });
});

describe("a folder that only claims to be a worktree", () => {
  const unowned = { isLinkedWorktree: false, mainRoot: null, ownerPath: null };

  it("is refused for another worktree's registration", async () => {
    const forged = await claimant(
      "forged-entry",
      join(main, ".git", "worktrees", "repo-feature"),
    );
    expect(await resolveGitWorktree(forged)).toMatchObject(unowned);
    expect(await isLinkedWorktreeOf(main, forged)).toBe(false);
  });

  it("is refused for a registration kept outside the repository", async () => {
    const entry = join(root, "forged-store", "worktrees", "own");
    const forged = await claimant("forged-common", entry);
    await mkdir(entry, { recursive: true });
    await writeFile(join(entry, "HEAD"), "ref: refs/heads/main\n");
    await writeFile(join(entry, "commondir"), `${join(main, ".git")}\n`);
    await writeFile(join(entry, "gitdir"), `${join(forged, ".git")}\n`);
    expect(await resolveGitWorktree(forged)).toMatchObject(unowned);
    expect(await isLinkedWorktreeOf(main, forged)).toBe(false);
  });

  it("is refused for the shared directory itself", async () => {
    const forged = await claimant("forged-main", join(main, ".git"));
    expect(await resolveGitWorktree(forged)).toMatchObject(unowned);
    expect(await isLinkedWorktreeOf(main, forged)).toBe(false);
  });

  posix("is refused for a link to a real worktree's .git file", async () => {
    const forged = join(root, "forged-link");
    await mkdir(forged);
    await symlink(join(feature, ".git"), join(forged, ".git"));
    expect(await resolveGitWorktree(forged)).toBeNull();
    expect(await isLinkedWorktreeOf(main, forged)).toBe(false);
  });

  // The registered worktree's own .git, swapped for a link, would otherwise
  // hand its registration to whatever folder the link leads to.
  posix(
    "is refused when the registered .git is a link to its own",
    async () => {
      const repo = await repository("redirect");
      const tree = join(root, "redirect-tree");
      await git(repo, "worktree", "add", "-q", "--detach", tree);
      const target = await claimant(
        "redirect-target",
        join(repo, ".git", "worktrees", "redirect-tree"),
      );
      expect(await isLinkedWorktreeOf(repo, tree)).toBe(true);
      await rm(join(tree, ".git"));
      await symlink(join(target, ".git"), join(tree, ".git"));
      expect(await resolveGitWorktree(target)).toMatchObject(unowned);
      expect(await resolveGitWorktree(tree)).toBeNull();
      for (const folder of [target, tree])
        expect(await isLinkedWorktreeOf(repo, folder)).toBe(false);
      expect(await listLinkedWorktrees(repo)).toEqual([]);
    },
  );

  it("is refused when the registered folder is a link to its own", async () => {
    const repo = await repository("moved-root");
    const tree = join(root, "moved-root-tree");
    await git(repo, "worktree", "add", "-q", "--detach", tree);
    const target = join(root, "moved-root-target");
    await mkdir(target);
    await copyFile(join(tree, ".git"), join(target, ".git"));
    await rm(tree, { recursive: true });
    await symlink(target, tree, "junction");
    for (const folder of [target, tree])
      expect(await isLinkedWorktreeOf(repo, folder)).toBe(false);
    expect(await listLinkedWorktrees(repo)).toEqual([]);
  });

  posix("is recognized when only a folder above it is a link", async () => {
    const parent = join(root, "real-parent");
    await mkdir(parent);
    const alias = join(root, "alias-parent");
    await symlink(parent, alias);
    const repo = await repository("above");
    const tree = join(parent, "tree");
    await git(repo, "worktree", "add", "-q", "--detach", tree);
    const entry = join(repo, ".git", "worktrees", "tree", "gitdir");
    await writeFile(entry, `${join(alias, "tree", ".git")}\n`);
    expect(await isLinkedWorktreeOf(repo, tree)).toBe(true);
    expect(await listLinkedWorktrees(repo)).toMatchObject([{ path: tree }]);
  });

  it("is refused for a registration that names no .git file", async () => {
    const repo = await repository("misnamed");
    const tree = join(root, "misnamed-tree");
    await git(repo, "worktree", "add", "-q", "--detach", tree);
    const back = join(repo, ".git", "worktrees", "misnamed-tree", "gitdir");
    await copyFile(join(tree, ".git"), join(tree, "other"));
    for (const named of [join(tree, "other"), tree, ""]) {
      await writeFile(back, `${named}\n`);
      expect(await resolveGitWorktree(tree)).toMatchObject(unowned);
      expect(await listLinkedWorktrees(repo)).toEqual([]);
    }
  });
});

describe("listLinkedWorktrees", () => {
  it("lists the same worktrees from anywhere in the repository", async () => {
    const expected = [
      {
        path: detached,
        gitDir: join(main, ".git", "worktrees", "repo-detached"),
        branch: null,
      },
      {
        path: feature,
        gitDir: join(main, ".git", "worktrees", "repo-feature"),
        branch: "work/feature",
      },
    ];
    for (const from of [main, join(main, "packages"), feature])
      expect(await listLinkedWorktrees(from)).toEqual(expected);
    expect(await listLinkedWorktrees(root)).toEqual([]);
  });

  it("drops worktrees that are gone or whose folder was reused", async () => {
    const repo = await repository("churn");
    const trees = ["churn-gone", "churn-reused", "churn-kept"].map((name) =>
      join(root, name),
    );
    for (const tree of trees)
      await git(repo, "worktree", "add", "-q", "--detach", tree);
    const [gone, reused, kept] = trees as [string, string, string];
    await rm(gone, { recursive: true });
    await rm(reused, { recursive: true });
    await repository("churn-reused");
    expect(await listLinkedWorktrees(repo)).toMatchObject([{ path: kept }]);
    expect(await isLinkedWorktreeOf(repo, gone)).toBe(false);
    expect(await isLinkedWorktreeOf(repo, reused)).toBe(false);
    expect(await isLinkedWorktreeOf(repo, kept)).toBe(true);
  });
});

describe("isLinkedWorktreeOf", () => {
  it("matches only the owner's own place in the tree", async () => {
    const app = join("packages", "app");
    expect(await isLinkedWorktreeOf(main, feature)).toBe(true);
    expect(await isLinkedWorktreeOf(join(main, app), join(feature, app))).toBe(
      true,
    );
    expect(await isLinkedWorktreeOf(main, join(feature, app))).toBe(false);
    expect(await isLinkedWorktreeOf(join(main, app), feature)).toBe(false);
    expect(await isLinkedWorktreeOf(main, main)).toBe(false);
    expect(await isLinkedWorktreeOf(feature, main)).toBe(false);
    expect(await isLinkedWorktreeOf(feature, detached)).toBe(false);
    expect(await isLinkedWorktreeOf(main, join(feature, app, "a.txt"))).toBe(
      false,
    );
  });

  posix("accepts either side spelled through a link", async () => {
    const mainLink = join(root, "main-link");
    const featureLink = join(root, "feature-link");
    await symlink(main, mainLink);
    await symlink(feature, featureLink);
    expect(await isLinkedWorktreeOf(mainLink, featureLink)).toBe(true);
    const app = join("packages", "app");
    const appLink = join(root, "feature-app-link");
    await symlink(join(feature, app), appLink);
    expect(await isLinkedWorktreeOf(join(mainLink, app), appLink)).toBe(true);
  });

  // Junctions make the same shapes on Windows without a privilege.
  const link = (target: string, path: string) =>
    symlink(target, path, "junction");

  it("refuses an owner that is a link inside the main checkout", async () => {
    const repo = await repository("links");
    const tree = join(root, "links-tree");
    await git(repo, "worktree", "add", "-q", "--detach", tree);
    const unrelated = await repository("links-unrelated");
    const plain = join(root, "links-plain");
    await mkdir(plain);
    const app = join("packages", "app");
    for (const [name, target, candidate] of [
      ["to-repo", unrelated, tree],
      ["to-plain", plain, tree],
      ["to-root", repo, tree],
      ["to-app", join(repo, app), join(tree, app)],
    ] as const) {
      await link(target, join(repo, name));
      const owner = join(repo, name);
      expect(await isLinkedWorktreeOf(owner, candidate), name).toBe(false);
      // The same name in the worktree does not make it a counterpart.
      await mkdir(join(tree, name));
      expect(await isLinkedWorktreeOf(owner, join(tree, name)), name).toBe(
        false,
      );
    }
    expect(
      await isLinkedWorktreeOf(
        join(repo, "to-root", "packages"),
        join(tree, "packages"),
      ),
    ).toBe(false);
    expect(await isLinkedWorktreeOf(repo, tree)).toBe(true);
  });

  it("refuses a candidate reached through a link inside its worktree", async () => {
    const repo = await repository("inner");
    const tree = join(root, "inner-tree");
    await git(repo, "worktree", "add", "-q", "--detach", tree);
    const outside = join(root, "inner-outside");
    await mkdir(join(outside, "app"), { recursive: true });
    await rm(join(tree, "packages"), { recursive: true });
    await link(outside, join(tree, "packages"));
    await link(tree, join(tree, "self"));
    const app = join("packages", "app");
    expect(await isLinkedWorktreeOf(join(repo, app), join(tree, app))).toBe(
      false,
    );
    expect(await isLinkedWorktreeOf(repo, join(tree, "self"))).toBe(false);
  });

  posix("refuses `..`, which leaves a link by its target", async () => {
    const repo = await repository("dots");
    const tree = join(root, "dots-tree");
    await git(repo, "worktree", "add", "-q", "--detach", tree);
    await symlink(join(tree, "packages", "app"), join(tree, "deep"));
    // The system opens `packages` here; the spelling suggests the root.
    const candidate = `${tree}/deep/..`;
    for (const owner of [repo, join(repo, "packages")])
      expect(await isLinkedWorktreeOf(owner, candidate)).toBe(false);
  });

  it("keeps a repository nested at the same place independent", async () => {
    const repo = await repository("nested");
    const tree = join(root, "nested-tree");
    await git(repo, "worktree", "add", "-q", "--detach", tree);
    const app = join("packages", "app");
    const check = () => isLinkedWorktreeOf(join(repo, app), join(tree, app));
    expect(await check()).toBe(true);
    await git(join(repo, app), "init", "-q");
    expect(await check()).toBe(false);
    await rm(join(repo, app, ".git"), { recursive: true });
    await git(join(tree, app), "init", "-q");
    expect(await check()).toBe(false);
  });
});
