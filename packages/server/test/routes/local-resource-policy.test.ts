import * as path from "node:path";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import type { Project } from "../../src/supervisor/types.js";
import {
  isPathInsideDirectory,
  isSupportedAbsoluteLocalPath,
  LOCAL_MEDIA_EXTENSIONS,
  createLocalResourcePathPolicy,
} from "../../src/routes/local-resource-policy.js";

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
      expect(readRetainedProjects).toHaveBeenCalledTimes(1);
      expect(listProjects).not.toHaveBeenCalled();

      // Opening a file still decides from complete discovery.
      const opened = policy.resolveAllowedFilePath(file);
      discovery.resolve([]);
      expect(await opened).toMatchObject({ ok: false, status: 403 });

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
