import { execFile } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  rename,
  rm,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { promisify } from "node:util";
import {
  type GitDiffResult,
  type GitStatusInfo,
  toUrlProjectId,
} from "@yep-anywhere/shared";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type Principal,
  PRINCIPAL_VARIABLE,
} from "../../src/auth/principal.js";
import { GIT_DIFF_PREVIEW_MAX_TOTAL_BYTES } from "../../src/git/diffPreviewGuards.js";
import type { ProjectScanner } from "../../src/projects/scanner.js";
import { createGitBrowseRoutes } from "../../src/routes/git-browse.js";
import { createGitStatusRoutes } from "../../src/routes/git-status.js";
import { canCreateSymlinks } from "../utils/symlink-support.js";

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

function app(principal?: Principal, path = repo) {
  const project = { id: toUrlProjectId(path), path };
  const scanner = {
    getProject: async () => project,
    getOrCreateProject: async () => project,
  } as unknown as ProjectScanner;
  const routes = new Hono();
  routes.use("*", async (c, next) => {
    if (principal) c.set(PRINCIPAL_VARIABLE as never, principal as never);
    await next();
  });
  routes.route("/", createGitStatusRoutes({ scanner }));
  routes.route("/", createGitBrowseRoutes({ scanner }));
  return (path: string, body?: unknown) =>
    routes.request(`/${project.id}/git${path}`, {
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
    if (canCreateSymlinks) {
      await symlink(secret, join(repo, "link.txt"));
      await symlink(tempDir, join(repo, "dir"));
    }
    const request = app(principal);
    const bodies = [
      ...[secret, "../secret.txt", "sub/../../secret.txt"].flatMap((path) => [
        { path, status: "?" },
        { path, status: "M" },
        { path, status: "M", againstHead: true },
        { path: "a.txt", origPath: path, status: "R", againstHead: true },
      ]),
      ...(canCreateSymlinks ? ["link.txt", "dir/secret.txt"] : []).flatMap(
        (path) => [
          { path, status: "?" },
          { path, status: "M" },
          { path, status: "M", againstHead: true },
        ],
      ),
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
    if (canCreateSymlinks) await symlink("a.txt", join(repo, "inside.txt"));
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
    if (canCreateSymlinks)
      expect(await lines({ path: "inside.txt", status: "?" })).toContain(
        "+TWO",
      );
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

  it("reads both sides from the project when it is a subfolder of the repository", async () => {
    const project = join(repo, "sub");
    await mkdir(project);
    await writeFile(join(project, "a.txt"), "mine\n");
    await writeFile(join(project, "kept.txt"), "kept\n");
    await git("add", "-A");
    await git("commit", "-m", "subfolder");
    await writeFile(join(project, "a.txt"), "changed\n");
    await writeFile(join(repo, "a.txt"), "staged sibling\n");
    await git("add", "a.txt");
    const request = app(LIMITED, project);
    // The list names the file as the diff takes it.
    const { files } = (await (await request("")).json()) as GitStatusInfo;
    expect(files.map((file) => file.path)).toContain("a.txt");

    for (const body of [
      { staged: false, status: "M" },
      { staged: false, status: "M", againstHead: true },
    ]) {
      const response = await request("/diff", { path: "a.txt", ...body });
      expect(response.status).toBe(200);
      const { structuredPatch } = (await response.json()) as GitDiffResult;
      expect(structuredPatch.flatMap((hunk) => hunk.lines)).toEqual([
        "-mine",
        "+changed",
      ]);
    }

    // `moved.txt` exists only at the repository's top level.
    for (const body of [
      { path: "moved.txt", staged: true, status: "D" },
      { path: "moved.txt", staged: false, status: "D" },
      { path: "moved.txt", staged: true, status: "A" },
      { path: "moved.txt", staged: true, status: "M" },
      { path: "moved.txt", staged: false, status: "M" },
      { path: "moved.txt", staged: false, status: "M", againstHead: true },
      {
        path: "kept.txt",
        origPath: "moved.txt",
        staged: false,
        status: "R",
        againstHead: true,
      },
    ]) {
      const text = await (await request("/diff", body)).text();
      expect(text, JSON.stringify(body)).not.toContain("alpha");
    }
  });

  it("names the one file asked for when its name is also a pattern", async () => {
    await writeFile(join(repo, "b.txt"), "text\n");
    await writeFile(join(repo, "[b].txt"), "text\n");
    await git("add", "-A");
    await git("commit", "-m", "pattern");
    await writeFile(join(repo, "b.txt"), Buffer.from([0, 1, 2]));
    await writeFile(join(repo, "[b].txt"), "changed\n");
    const response = await app()("/diff", {
      path: "[b].txt",
      staged: false,
      status: "M",
    });
    const { structuredPatch } = (await response.json()) as GitDiffResult;
    expect(structuredPatch.flatMap((hunk) => hunk.lines)).toEqual([
      "-text",
      "+changed",
    ]);
  });

  it("says a file above the ceiling is too large instead of reading it", async () => {
    const size = GIT_DIFF_PREVIEW_MAX_TOTAL_BYTES + 1;
    // Long lines: Git takes seconds to diff millions of short ones.
    await writeFile(
      join(repo, "a.txt"),
      `${"x".repeat(99)}\n`.repeat(Math.ceil(size / 100)),
    );
    // Sparse, so it costs no disk.
    await writeFile(join(repo, "huge.log"), "");
    await truncate(join(repo, "huge.log"), size);
    for (const body of [
      { path: "huge.log", status: "?" },
      { path: "a.txt", status: "M" },
      { path: "a.txt", status: "M", againstHead: true },
    ]) {
      const response = await app()("/diff", { staged: false, ...body });
      expect(response.status).toBe(200);
      expect((await response.json()) as GitDiffResult).toMatchObject({
        structuredPatch: [],
        previewSkipped: {
          reason: "content-too-large",
          maxTotalBytes: GIT_DIFF_PREVIEW_MAX_TOTAL_BYTES,
        },
      });
    }
  });

  it.skipIf(process.platform === "win32")(
    "refuses a FIFO or socket without opening it",
    async () => {
      await execFileAsync("mkfifo", [join(repo, "pipe")]);
      await rm(join(repo, "moved.txt"));
      await execFileAsync("mkfifo", [join(repo, "moved.txt")]);
      const socket = createServer().listen(join(repo, "sock"));
      await once(socket, "listening");
      try {
        const request = app(LIMITED);
        for (const path of ["pipe", "moved.txt", "sock"]) {
          for (const body of [
            { status: "?" },
            { status: "A" },
            { status: "M" },
            { status: "M", againstHead: true },
          ]) {
            const response = await request("/diff", {
              path,
              staged: false,
              ...body,
            });
            expect(response.status, `${path} ${JSON.stringify(body)}`).toBe(
              400,
            );
          }
        }
      } finally {
        socket.close();
      }
    },
  );
});

it("closes fetch, pull and push to a limited user", async () => {
  for (const operation of ["/check-remote", "/pull", "/push"]) {
    expect((await app(LIMITED)(operation, {})).status, operation).toBe(403);
    expect((await app()(operation, {})).status, operation).not.toBe(403);
  }
});

/** Writes programs that leave a marker, and says which of them have run. */
async function markedPrograms() {
  const markers = join(tempDir, "markers");
  const bin = join(tempDir, "bin");
  await mkdir(markers);
  await mkdir(bin);
  const write = async (path: string, name: string, tail = "") => {
    await writeFile(path, `#!/bin/sh\ntouch '${markers}/${name}'\n${tail}`);
    await chmod(path, 0o755);
    return path;
  };
  return {
    program: (name: string, tail?: string) =>
      write(join(bin, name), name, tail),
    hook: (name: string) => write(join(repo, ".git/hooks", name), name),
    /** What ran since the last call. */
    ran: async () => {
      const names = (await readdir(markers)).sort();
      for (const name of names) await rm(join(markers, name));
      return names;
    },
  };
}

/** A bare `origin` that `main` tracks. */
async function addOrigin() {
  const origin = join(tempDir, "r.git");
  await execFileAsync("git", ["init", "--bare", "-b", "main", origin]);
  await git("remote", "add", "origin", origin);
  await git("push", "-u", "origin", "main");
  return origin;
}

it.skipIf(process.platform === "win32")(
  "runs no configured fsmonitor, diff, textconv or signature program on a read",
  async () => {
    const { program, ran } = await markedPrograms();
    await writeFile(join(repo, ".gitattributes"), "a.txt diff=evil\n");
    await writeFile(join(repo, "a.txt"), "one\n2\nthree\n");
    await git("add", "-A");
    await git("commit", "-m", "second");
    // A commit that claims a signature, so that showing it wants a verifier.
    const signed = join(tempDir, "signed-commit");
    const commit = await git("cat-file", "commit", "HEAD");
    await writeFile(
      signed,
      `${commit.replace(
        "\n\n",
        "\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n AAAA\n -----END PGP SIGNATURE-----\n\n",
      )}\n`,
    );
    const head = await git("hash-object", "-t", "commit", "-w", signed);
    await git("update-ref", "refs/heads/main", head);
    await writeFile(join(repo, "a.txt"), "one\n2\n3\n");

    await git("config", "log.showSignature", "true");
    await git("config", "gpg.program", await program("verifier", "exit 1\n"));
    await git("config", "core.fsmonitor", await program("fsmonitor"));
    await git(
      "config",
      "diff.evil.textconv",
      await program("textconv", 'cat "$1"\n'),
    );

    // Control: plain Git runs each of them.
    await git("log");
    await git("diff");
    await git("config", "diff.external", await program("ext"));
    await git("diff");
    expect(await ran()).toEqual(["ext", "fsmonitor", "textconv", "verifier"]);

    const request = app();
    const change = { path: "a.txt", staged: false, status: "M" };
    const responses = [
      await request(""),
      await request("/diff", change),
      await request("/diff", { ...change, againstHead: true }),
      await request("/commits"),
      await request(`/commit/${head}`),
      await request("/blame?path=a.txt"),
    ];
    expect(responses.map((response) => response.status)).toEqual(
      responses.map(() => 200),
    );
    expect(await ran()).toEqual([]);
  },
);

it.skipIf(process.platform === "win32")(
  "runs the repository's hooks on the owner's pull and push, not on a fetch",
  async () => {
    const { hook, ran } = await markedPrograms();
    const origin = await addOrigin();
    const elsewhere = join(tempDir, "elsewhere");
    await execFileAsync("git", ["clone", origin, elsewhere]);
    const there = (...args: string[]) =>
      execFileAsync("git", ["-C", elsewhere, ...args]);
    await there(
      ...["-c", "user.name=Other", "-c", "user.email=other@example.com"],
      ...["commit", "--allow-empty", "-m", "elsewhere"],
    );
    await there("push");
    for (const name of ["pre-push", "post-merge", "reference-transaction"])
      await hook(name);
    const request = app();

    expect((await request("/check-remote", {})).status).toBe(200);
    expect(await git("rev-list", "--count", "HEAD..origin/main")).toBe("1");
    expect(await ran()).toEqual([]);

    expect((await request("/pull", {})).status).toBe(200);
    expect(await ran()).toContain("post-merge");

    await git("commit", "--allow-empty", "-m", "here");
    await ran();
    expect((await request("/push", {})).status).toBe(200);
    expect(await ran()).toContain("pre-push");
    expect(await git("rev-parse", "origin/main")).toBe(
      await git("rev-parse", "HEAD"),
    );
  },
);
