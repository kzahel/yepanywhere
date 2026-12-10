// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { Project } from "../../types";
import {
  findProjectByInput,
  matchesProjectQuery,
  normalizeProjectInput,
  sortProjectsForChooser,
} from "../newSessionProjects";

function project(
  id: string,
  name: string,
  path: string,
  lastActivity: string | null,
): Project {
  return {
    id,
    name,
    path,
    lastActivity,
    sessionCount: 0,
    activeOwnedCount: 0,
    activeExternalCount: 0,
  };
}

describe("new session project helpers", () => {
  it("sorts recent projects first, then activity, name, and path", () => {
    const projects = [
      project("old", "Zulu", "/work/zulu", "2026-07-01T10:00:00.000Z"),
      project("recent-2", "Alpha", "/work/alpha", null),
      project("active", "Beta", "/work/beta", "2026-07-05T10:00:00.000Z"),
      project("recent-1", "Gamma", "/work/gamma", "2026-07-02T10:00:00.000Z"),
    ];

    expect(
      sortProjectsForChooser(projects, ["recent-1", "recent-2"]).map(
        (item) => item.id,
      ),
    ).toEqual(["recent-1", "recent-2", "active", "old"]);
  });

  it("normalizes typed project input before matching paths or unique names", () => {
    const projects = [
      project("alpha", "Alpha", "/work/alpha", null),
      project("duplicate-a", "Shared", "/work/shared-a", null),
      project("duplicate-b", "Shared", "/work/shared-b", null),
    ];

    expect(normalizeProjectInput("  /work/alpha/  ")).toBe("/work/alpha");
    expect(findProjectByInput(projects, "/work/alpha/")?.id).toBe("alpha");
    expect(findProjectByInput(projects, "alpha")?.id).toBe("alpha");
    expect(findProjectByInput(projects, "shared")).toBeNull();
    expect(findProjectByInput(projects, " ")).toBeNull();
  });

  it("matches ~/ paths against home-directory project paths", () => {
    const pixel = project("pixel", "pixel", "/home/graehl/pixel", null);
    const other = project("other", "other", "/work/other", null);

    expect(matchesProjectQuery(pixel, "~/pixel")).toBe(true);
    expect(matchesProjectQuery(pixel, "~/pix")).toBe(true);
    expect(matchesProjectQuery(other, "~/pixel")).toBe(false);
    expect(findProjectByInput([pixel, other], "~/pixel")?.id).toBe("pixel");
    expect(findProjectByInput([pixel, other], "~/pixel/")?.id).toBe("pixel");

    // Ambiguous across two home directories stays unresolved on exact match.
    const secondHome = project("pixel-2", "pixel", "/home/other/pixel", null);
    expect(findProjectByInput([pixel, secondHome], "~/pixel")).toBeNull();
  });

  it("matches displayPath and resolvedPath in search and exact input", () => {
    const linkedDisplay = {
      ...project("ya", "yepanywhere", "/local/graehl/yepanywhere", null),
      displayPath: "/home/graehl/ya",
    };
    const legacyLink = {
      ...project("pixel", "pixel", "/home/graehl/pixel", null),
      resolvedPath: "/local/graehl/pixel",
    };

    expect(matchesProjectQuery(linkedDisplay, "~/ya")).toBe(true);
    expect(
      matchesProjectQuery(linkedDisplay, "/local/graehl/yepanywhere"),
    ).toBe(true);
    expect(findProjectByInput([linkedDisplay, legacyLink], "~/ya")?.id).toBe(
      "ya",
    );
    expect(
      findProjectByInput([linkedDisplay, legacyLink], "/home/graehl/ya")?.id,
    ).toBe("ya");
    expect(matchesProjectQuery(legacyLink, "/local/graehl/pixel")).toBe(true);
    expect(
      findProjectByInput([linkedDisplay, legacyLink], "/local/graehl/pixel")
        ?.id,
    ).toBe("pixel");
  });
});
