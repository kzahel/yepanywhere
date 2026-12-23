import { execFile } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { type GitDiffResult, toUrlProjectId } from "@yep-anywhere/shared";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type Principal,
  PRINCIPAL_VARIABLE,
} from "../../src/auth/principal.js";
import type { ProjectScanner } from "../../src/projects/scanner.js";
import { createGitBrowseRoutes } from "../../src/routes/git-browse.js";
import { createGitStatusRoutes } from "../../src/routes/git-status.js";

const execFileAsync = promisify(execFile);
const LIMITED = { kind: "limited", username: "bob" } as Principal;

let tempDir: string;
let repo: string;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "yep-git-confinement-"));
  repo = join(tempDir, "repo");
  await mkdir(repo);
  await git("init", "-b", "main");
  await git("config", "user.email", "ya-test@example.com");
  await git("config", "user.name", "YA Test");
  await writeFile(join(repo, "a.txt"), "one\ntwo\nthree\n");
  await writeFile(join(repo, "moved.txt"), "alpha\nbeta\ngamma\ndelta\n");
  await git("add", "-A");
  await git("commit", "-m", "first");
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

async function git(...args: string[]) {
  return (await execFileAsync("git", ["-C", repo, ...args])).stdout.trim();
}

function app(principal?: Principal) {
  const scanner = {
    getProject: async () => ({ id: toUrlProjectId(repo), path: repo }),
    getOrCreateProject: async () => ({ id: toUrlProjectId(repo), path: repo }),
  } as unknown as ProjectScanner;
  const routes = new Hono();
  routes.use("*", async (c, next) => {
    if (principal) c.set(PRINCIPAL_VARIABLE as never, principal as never);
    await next();
  });
  routes.route("/", createGitStatusRoutes({ scanner }));
  routes.route("/", createGitBrowseRoutes({ scanner }));
  return (path: string, body?: unknown) =>
    routes.request(`/${toUrlProjectId(repo)}/git${path}`, {
      ...(body === undefined
        ? {}
        : {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          }),
    });
}

/** topics/source-control.md § Repository confinement. */
describe("working-tree diffs", () => {
  it.each([
    ["the superuser", undefined],
    ["a limited user", LIMITED],
  ])("reads nothing outside the repository for %s", async (_who, principal) => {
    const secret = join(tempDir, "secret.txt");
    await writeFile(secret, "TOP SECRET\n");
    await symlink(secret, join(repo, "link.txt"));
    await symlink(tempDir, join(repo, "dir"));
    const request = app(principal);
    const bodies = [
      ...[secret, "../secret.txt", "sub/../../secret.txt"].flatMap((path) => [
        { path, status: "?" },
        { path, status: "M" },
        { path, status: "M", againstHead: true },
        { path: "a.txt", origPath: path, status: "R", againstHead: true },
      ]),
      ...["link.txt", "dir/secret.txt"].flatMap((path) => [
        { path, status: "?" },
        { path, status: "M" },
        { path, status: "M", againstHead: true },
      ]),
    ];
    for (const body of bodies) {
      const response = await request("/diff", { staged: false, ...body });
      expect(response.status, JSON.stringify(body)).toBe(400);
      expect(await response.text()).not.toContain("TOP SECRET");
    }
  });

  it("still diffs tracked, untracked, renamed and linked files", async () => {
    await writeFile(join(repo, "a.txt"), "one\nTWO\nthree\n");
    await writeFile(join(repo, "new.txt"), "brand new\n");
    await symlink("a.txt", join(repo, "inside.txt"));
    await rename(join(repo, "moved.txt"), join(repo, "renamed.txt"));
    await git("add", "-A", "moved.txt", "renamed.txt");
    const request = app(LIMITED);
    const lines = async (body: Record<string, unknown>) => {
      const response = await request("/diff", { staged: false, ...body });
      expect(response.status, JSON.stringify(body)).toBe(200);
      const { structuredPatch } = (await response.json()) as GitDiffResult;
      return structuredPatch
        .flatMap((hunk) => hunk.lines)
        .filter((line) => /^[+-]/.test(line));
    };
    expect(await lines({ path: "a.txt", status: "M" })).toEqual([
      "-two",
      "+TWO",
    ]);
    expect(await lines({ path: "new.txt", status: "?" })).toEqual([
      "+brand new",
    ]);
    expect(await lines({ path: "inside.txt", status: "?" })).toContain("+TWO");
    // Compared with the file it was renamed from, nothing changed.
    expect(
      await lines({
        path: "renamed.txt",
        origPath: "moved.txt",
        status: "R",
        againstHead: true,
      }),
    ).toEqual([]);
  });
});

it("closes fetch, pull and push to a limited user", async () => {
  for (const operation of ["/check-remote", "/pull", "/push"]) {
    expect((await app(LIMITED)(operation, {})).status, operation).toBe(403);
    expect((await app()(operation, {})).status, operation).not.toBe(403);
  }
});

it.skipIf(process.platform === "win32")(
  "runs no program a repository's configuration names",
  async () => {
    const markers = join(tempDir, "markers");
    await mkdir(markers);
    const program = async (path: string, name: string, tail = "") => {
      await writeFile(path, `#!/bin/sh\ntouch '${markers}/${name}'\n${tail}`);
      await chmod(path, 0o755);
      return path;
    };
    const ran = async () => (await readdir(markers)).sort();

    await execFileAsync("git", ["init", "--bare", join(tempDir, "r.git")]);
    await git("remote", "add", "origin", join(tempDir, "r.git"));
    await git("push", "-u", "origin", "main");
    await writeFile(join(repo, ".gitattributes"), "a.txt diff=evil\n");
    await writeFile(join(repo, "a.txt"), "one\n2\nthree\n");
    await git("add", "-A");
    await git("commit", "-m", "second");
    await writeFile(join(repo, "a.txt"), "one\n2\n3\n");
    await program(join(repo, ".git/hooks/pre-push"), "hook");
    const bin = join(tempDir, "bin");
    await mkdir(bin);
    await git(
      "config",
      "core.fsmonitor",
      await program(join(bin, "fsmonitor"), "fsmonitor"),
    );
    await git(
      "config",
      "diff.evil.textconv",
      await program(join(bin, "textconv"), "textconv", 'cat "$1"\n'),
    );

    // Control: plain Git runs each of them.
    await git("status");
    await git("diff");
    await git("push", "--dry-run");
    await git(
      "config",
      "diff.external",
      await program(join(bin, "ext"), "ext"),
    );
    await git("diff");
    expect(await ran()).toEqual(["ext", "fsmonitor", "hook", "textconv"]);
    for (const name of await ran()) await rm(join(markers, name));

    const request = app();
    const head = await git("rev-parse", "HEAD");
    const responses = [
      await request(""),
      await request("/diff", { path: "a.txt", staged: false, status: "M" }),
      await request("/diff", {
        path: "a.txt",
        staged: false,
        status: "M",
        againstHead: true,
      }),
      await request("/commits"),
      await request(`/commit/${head}`),
      await request("/blame?path=a.txt"),
      await request("/push", {}),
    ];
    expect(responses.map((response) => response.status)).toEqual(
      responses.map(() => 200),
    );
    expect(await ran()).toEqual([]);
    expect(await git("rev-parse", "origin/main")).toBe(head);
  },
);
