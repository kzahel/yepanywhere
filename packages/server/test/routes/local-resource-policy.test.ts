import * as path from "node:path";
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { toUrlProjectId } from "@yep-anywhere/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectMetadataService } from "../../src/metadata/ProjectMetadataService.js";
import { ProjectScanner } from "../../src/projects/scanner.js";
import {
  OUTSIDE_ALLOWED_FOLDERS,
  resolveFilePath,
} from "../../src/routes/project-file-paths.js";
import type { Project } from "../../src/supervisor/types.js";
import {
  isPathInsideDirectory,
  isSupportedAbsoluteLocalPath,
  LOCAL_MEDIA_EXTENSIONS,
  createLocalResourcePathPolicy,
} from "../../src/routes/local-resource-policy.js";
import { stalledDiscovery } from "../support/stalled-discovery.js";
import {
  addWorktree,
  createRepository,
} from "../utils/git-worktree-fixture.js";
import { projectForPath } from "./route-fixtures.js";

/** Runs between resolving a path and recording which file it names. */
let beforeLstat: (() => Promise<void>) | undefined;
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return {
    ...fs,
    lstat: async (name: string) => {
      await beforeLstat?.();
      return fs.lstat(name);
    },
  };
});

describe("local resource path policy", () => {
  it("classifies local absolute path syntax by server platform", () => {
    expect(isSupportedAbsoluteLocalPath("/tmp/probe.json", "linux")).toBe(true);
    expect(
      isSupportedAbsoluteLocalPath("//host/share/probe.json", "linux"),
    ).toBe(false);
    expect(isSupportedAbsoluteLocalPath("C:/tmp/probe.json", "linux")).toBe(
      false,
    );
    expect(isSupportedAbsoluteLocalPath("C:/tmp/probe.json", "win32")).toBe(
      true,
    );
    expect(isSupportedAbsoluteLocalPath("C:\\tmp\\probe.json", "win32")).toBe(
      true,
    );
    expect(isSupportedAbsoluteLocalPath("/C:/tmp/probe.json", "win32")).toBe(
      true,
    );
    expect(isSupportedAbsoluteLocalPath("tmp/probe.json", "win32")).toBe(false);
  });

  it("keeps resolved files inside allowed directories", () => {
    const root = path.resolve("/tmp/yep-local-resource-root");
    const child = path.join(root, "nested", "probe.json");
    const sibling = path.join(`${root}-sibling`, "probe.json");

    expect(isPathInsideDirectory(child, root)).toBe(true);
    expect(isPathInsideDirectory(sibling, root)).toBe(false);
    expect(isPathInsideDirectory(root, root)).toBe(false);
  });

  it("shares media extension policy with both local resource routes", () => {
    expect(LOCAL_MEDIA_EXTENSIONS.has(".png")).toBe(true);
    expect(LOCAL_MEDIA_EXTENSIONS.has(".ogv")).toBe(true);
    expect(LOCAL_MEDIA_EXTENSIONS.has(".json")).toBe(false);
  });

  it("batch-resolves only regular files inside the allow-set", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "ya-resource-policy-"));
    const outside = await mkdtemp(path.join(tmpdir(), "ya-resource-outside-"));
    try {
      const allowedFile = path.join(root, "allowed.md");
      const outsideFile = path.join(outside, "outside.md");
      await writeFile(allowedFile, "allowed\n");
      await writeFile(outsideFile, "outside\n");
      const policy = createLocalResourcePathPolicy({ allowedPaths: [root] });

      expect(
        policy.findKnownAllowedFilePaths([allowedFile, outsideFile]),
      ).toEqual(new Set());
      expect(
        await policy.findAllowedFilePaths([
          allowedFile,
          outsideFile,
          path.join(root, "missing.md"),
          "/x",
        ]),
      ).toEqual(new Set([allowedFile]));
      expect(
        policy.findKnownAllowedFilePaths([allowedFile, outsideFile]),
      ).toEqual(new Set([allowedFile]));
    } finally {
      await Promise.all([
        rm(root, { recursive: true }),
        rm(outside, { recursive: true }),
      ]);
    }
  });

  it("links from the known projects without waiting for discovery", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "ya-resource-burst-"));
    try {
      const file = path.join(root, "linked.md");
      await writeFile(file, "linked\n");
      let includeProjects = true;
      const projects = [{ path: root } as Project];
      const readRetainedProjects = vi.fn(async () => ({
        projects,
        complete: false,
        refreshing: true,
      }));
      // The session catalog is still reconciling, as after a restart.
      const discovery = Promise.withResolvers<Project[]>();
      const listProjects = vi.fn(() => discovery.promise);
      const policy = createLocalResourcePathPolicy({
        allowedPaths: [],
        includeProjects: () => includeProjects,
        scanner: { listProjects, readRetainedProjects },
      });

      const burst = await Promise.all(
        Array.from({ length: 200 }, () => policy.findAllowedFilePaths([file])),
      );
      expect(burst.every((found) => found.has(file))).toBe(true);
      // One read each of the listed projects and of the separate worktrees.
      expect(readRetainedProjects).toHaveBeenCalledTimes(2);
      expect(listProjects).not.toHaveBeenCalled();

      // Narrowing file access applies to the next lookup.
      includeProjects = false;
      expect(await policy.findAllowedFilePaths([file])).toEqual(new Set());
    } finally {
      await rm(root, { recursive: true });
    }
  });

  it("retries the known projects after a failed read", async () => {
    const readRetainedProjects = vi
      .fn()
      .mockRejectedValueOnce(new Error("read failed"))
      .mockResolvedValue({ projects: [], complete: true, refreshing: false });
    const policy = createLocalResourcePathPolicy({
      allowedPaths: [],
      scanner: { listProjects: async () => [], readRetainedProjects },
    });
    await expect(policy.findAllowedFilePaths(["/x"])).rejects.toThrow(
      "read failed",
    );
    expect(await policy.findAllowedFilePaths(["/x"])).toEqual(new Set());
  });
});

describe("opening a path while project discovery is stalled", () => {
  let root: string;
  let project: string;
  let file: string;

  beforeEach(async () => {
    root = await realpath(await mkdtemp(path.join(tmpdir(), "ya-open-path-")));
    project = path.join(root, "project");
    file = path.join(project, "docs", "notes.md");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "notes\n");
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  it("opens configured folders without reading projects", async () => {
    const scanner = stalledDiscovery([]);
    const policy = createLocalResourcePathPolicy({
      allowedPaths: [project],
      scanner,
    });
    for (const checks of [policy, policy.settled]) {
      expect(await checks.resolveAllowedFilePath(file)).toMatchObject({
        ok: true,
        file: { resolvedPath: file },
      });
      expect(await checks.resolveAllowedDirectory(project)).toEqual({
        ok: true,
        directory: project,
      });
    }
    expect(scanner.readRetainedProjects).not.toHaveBeenCalled();
    expect(scanner.listProjects).not.toHaveBeenCalled();
  });

  it("opens files and folders of a known project at once", async () => {
    const scanner = stalledDiscovery([projectForPath(project)]);
    const policy = createLocalResourcePathPolicy({ allowedPaths: [], scanner });
    expect((await policy.resolveAllowedFilePath(file)).ok).toBe(true);
    expect(await policy.resolveAllowedDirectory(file)).toEqual({
      ok: true,
      directory: path.dirname(file),
      file,
    });
    expect(await policy.isAllowedDirectory(project)).toBe(true);
    expect(await resolveFilePath(root, file, policy)).toBe(file);
    expect(scanner.listProjects).not.toHaveBeenCalled();
  });

  it("answers malformed and missing paths at once", async () => {
    const scanner = stalledDiscovery([]);
    const { settled, ...policy } = createLocalResourcePathPolicy({
      allowedPaths: [],
      scanner,
    });
    for (const checks of [policy, settled]) {
      for (const resolve of [
        checks.resolveAllowedFilePath,
        checks.resolveAllowedDirectory,
      ]) {
        expect(await resolve("docs/notes.md")).toMatchObject({ status: 400 });
        expect(await resolve(path.join(root, "gone.md"))).toMatchObject({
          status: 404,
        });
      }
    }
    expect(scanner.listProjects).not.toHaveBeenCalled();
  });

  it.each([
    { found: "in a project discovery then finds", allowed: true },
    { found: "in no project", allowed: false },
  ])("waits before judging a path $found", async ({ allowed }) => {
    const scanner = stalledDiscovery([]);
    const policy = createLocalResourcePathPolicy({ allowedPaths: [], scanner });
    const opened = policy.resolveAllowedFilePath(file);
    const browsed = policy.resolveAllowedDirectory(project);
    expect(await scanner.outcome(Promise.race([opened, browsed]))).toBe(
      "waits",
    );
    scanner.settle(allowed ? [projectForPath(project)] : []);
    const expected = allowed ? { ok: true } : { ok: false, status: 403 };
    expect(await opened).toMatchObject(expected);
    expect(await browsed).toMatchObject(expected);
  });

  it("never settles on a project only the saved list names", async () => {
    const scanner = stalledDiscovery([projectForPath(project)]);
    const { settled } = createLocalResourcePathPolicy({
      allowedPaths: [],
      scanner,
    });
    const opened = settled.resolveAllowedFilePath(file);
    expect(await scanner.outcome(opened)).toBe("waits");
    // A failed refresh leaves the project listed without confirming it.
    scanner.settle([projectForPath(project)], []);
    expect(await opened).toMatchObject({ ok: false, status: 403 });
    expect(scanner.readRetainedProjects).not.toHaveBeenCalled();
    expect(scanner.listProjects).not.toHaveBeenCalled();
  });

  it("opens from the complete list though the saved one cannot be read", async () => {
    const scanner = stalledDiscovery([]);
    scanner.readRetainedProjects.mockRejectedValue(new Error("unreadable"));
    const policy = createLocalResourcePathPolicy({ allowedPaths: [], scanner });
    scanner.settle([projectForPath(project)]);
    expect((await policy.resolveAllowedFilePath(file)).ok).toBe(true);
    const outside = path.join(root, "outside.md");
    await writeFile(outside, "outside\n");
    expect(await policy.resolveAllowedFilePath(outside)).toMatchObject({
      status: 403,
    });
  });

  it.skipIf(process.platform === "win32")(
    "records no file for a link that takes a resolved name",
    async () => {
      const secret = path.join(root, "secret.md");
      await writeFile(secret, "secret\n");
      const policy = createLocalResourcePathPolicy({ allowedPaths: [project] });
      beforeLstat = async () => {
        beforeLstat = undefined;
        await rm(file);
        await symlink(secret, file);
      };
      expect(await policy.resolveAllowedFilePath(file)).toMatchObject({
        status: 404,
      });
      expect(beforeLstat).toBeUndefined();
    },
  );

  it("applies a setting turned off during the wait", async () => {
    let includeProjects = true;
    const scanner = stalledDiscovery([]);
    const policy = createLocalResourcePathPolicy({
      allowedPaths: [],
      includeProjects: () => includeProjects,
      scanner,
    });
    const opened = policy.resolveAllowedFilePath(file);
    expect(await scanner.outcome(opened)).toBe("waits");
    includeProjects = false;
    scanner.settle([projectForPath(project)]);
    expect(await opened).toMatchObject({ ok: false, status: 403 });
  });

  it.skipIf(process.platform === "win32")(
    "judges the file a link names after the wait, not before it",
    async () => {
      const secret = path.join(root, "secret.md");
      await writeFile(secret, "secret\n");
      // One scanner each, so that the file changes only once both have looked.
      const openScanner = stalledDiscovery([]);
      const nameScanner = stalledDiscovery([]);
      const policyWith = (scanner: typeof openScanner) =>
        createLocalResourcePathPolicy({ allowedPaths: [], scanner });
      const opened =
        policyWith(openScanner).settled.resolveAllowedFilePath(file);
      const named = resolveFilePath(root, file, policyWith(nameScanner));
      expect(await openScanner.outcome(opened)).toBe("waits");
      expect(await nameScanner.outcome(named)).toBe("waits");
      await rm(file);
      await symlink(secret, file);
      openScanner.settle([projectForPath(project)]);
      nameScanner.settle([projectForPath(project)]);
      expect(await opened).toMatchObject({ ok: false, status: 403 });
      expect(await named).toBe(OUTSIDE_ALLOWED_FOLDERS);
    },
  );

  it.skipIf(process.platform === "win32")(
    "does not open into a folder whose access was removed during the wait",
    async () => {
      const shared = path.join(root, "shared");
      await mkdir(shared);
      await writeFile(path.join(shared, "secret.md"), "secret\n");
      let allowedPaths = [shared];
      const scanner = stalledDiscovery([]);
      const policy = createLocalResourcePathPolicy({
        allowedPaths: () => allowedPaths,
        scanner,
      });
      const opened = policy.resolveAllowedFilePath(file);
      expect(await scanner.outcome(opened)).toBe("waits");
      allowedPaths = [];
      await rm(file);
      await symlink(path.join(shared, "secret.md"), file);
      scanner.settle([projectForPath(project)]);
      expect(await opened).toMatchObject({ ok: false, status: 403 });
    },
  );

  it.skipIf(process.platform === "win32")(
    "names an absolute path by what it is after the wait",
    async () => {
      const moved = path.join(project, "moved.md");
      await writeFile(moved, "moved\n");
      const scanner = stalledDiscovery([]);
      const policy = createLocalResourcePathPolicy({
        allowedPaths: [],
        scanner,
      });
      const named = resolveFilePath(root, file, policy);
      expect(await scanner.outcome(named)).toBe("waits");
      await rm(file);
      await symlink(moved, file);
      scanner.settle([projectForPath(project)]);
      expect(await named).toBe(moved);
    },
  );

  it("admits nothing in a worktree hidden as its own project", async () => {
    const main = await createRepository(path.join(root, "repo"));
    const tree = await addWorktree(main, path.join(root, "fix"), "fix");
    const inside = path.join(tree, "packages/app/a.txt");
    const link = path.join(root, "way-in");
    await symlink(tree, link);
    let hidden: string | undefined;
    const policy = createLocalResourcePathPolicy({
      allowedPaths: [],
      scanner: {
        listProjects: async () => [projectForPath(main)],
        isHiddenProjectPath: (folder) => folder === hidden,
      },
    });
    const answers = async () => [
      (await policy.resolveAllowedFilePath(inside)).ok,
      (
        await policy.resolveAllowedFilePath(
          path.join(link, "packages/app/a.txt"),
        )
      ).ok,
      (await policy.findAllowedFilePaths([inside])).size === 1,
      await policy.isAllowedDirectory(tree),
      (await policy.resolveAllowedDirectory(tree)).ok,
    ];
    expect(new Set(await answers())).toEqual(new Set([true]));
    // Applies to the next request, link discovery's cached projects included.
    hidden = tree;
    expect(new Set(await answers())).toEqual(new Set([false]));
    expect((await policy.resolveAllowedFilePath(main)).ok).toBe(false);
    expect(await policy.isAllowedDirectory(main)).toBe(true);
  });

  it("stops admitting a project once it is hidden or projects are excluded", async () => {
    const metadata = new ProjectMetadataService({
      dataDir: path.join(root, "data"),
    });
    await metadata.initialize();
    await metadata.addProject(toUrlProjectId(project), project);
    const scanner = new ProjectScanner({
      projectsDir: path.join(root, "claude"),
      enableCodex: false,
      projectMetadataService: metadata,
    });
    await scanner.listProjects();
    const stalled = stalledDiscovery([]);
    vi.spyOn(scanner, "listProjects").mockImplementation(stalled.listProjects);
    let includeProjects = true;
    const policy = createLocalResourcePathPolicy({
      allowedPaths: [],
      includeProjects: () => includeProjects,
      scanner,
    });
    try {
      expect((await policy.resolveAllowedFilePath(file)).ok).toBe(true);

      includeProjects = false;
      expect(await policy.resolveAllowedFilePath(file)).toMatchObject({
        status: 403,
      });
      expect(stalled.listProjects).not.toHaveBeenCalled();

      includeProjects = true;
      expect((await policy.resolveAllowedFilePath(file)).ok).toBe(true);
      await metadata.hideProject(toUrlProjectId(project), project);
      const opened = policy.resolveAllowedFilePath(file);
      expect(await stalled.outcome(opened)).toBe("waits");
      stalled.settle([]);
      expect(await opened).toMatchObject({ ok: false, status: 403 });
    } finally {
      await scanner.dispose();
    }
  });
});
