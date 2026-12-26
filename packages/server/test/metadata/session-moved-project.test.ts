import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { decideLimitedRoute } from "../../src/auth/limitedUserPolicy.js";
import { encodeProjectId } from "../../src/projects/paths.js";
import { sandboxWorkingProjectPath } from "../../src/sessions/session-sandbox-inheritance.js";
import { persistedSandboxFromProcess } from "../../src/supervisor/sessionSandboxMetadata.js";
import { createTestSessionMetadataService } from "../utils/session-metadata-database.js";

const origin = "/work/origin";
const moved = "/work/moved";
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ya-moved-session-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true });
});

async function open() {
  const service = createTestSessionMetadataService(dir);
  await service.initialize();
  return service;
}

/** What a process launched in the original project records about itself. */
function running(level: "none" | "project-write") {
  return persistedSandboxFromProcess({
    launchProjectId: encodeProjectId(origin),
    projectPath: origin,
    provider: "claude",
    sandboxEnforcement: { effective: level },
    ...(level === "project-write"
      ? { sandboxProjectPath: origin, sandboxStateKey: "state" }
      : {}),
  });
}

it.each(["none", "project-write"] as const)(
  "keeps a %s session where it was moved when its process records itself again",
  async (level) => {
    const service = await open();
    await service.setSessionSandbox("s", running(level));
    await service.setWorkingProject(
      "s",
      encodeProjectId(moved),
      encodeProjectId(origin),
    );
    await service.setSessionSandbox("s", running(level));

    const saved = (await open()).getMetadata("s");
    expect(saved?.workingProjectId).toBe(encodeProjectId(moved));
    // The move is a label: what the sandbox may write does not follow it.
    expect(saved?.sandboxProjectPath).toBe(origin);
    if (level === "project-write")
      expect(sandboxWorkingProjectPath(saved, moved)).toBe(origin);
  },
);

it("still finds a sandboxed session moved back to its first project", async () => {
  const service = await open();
  await service.setSessionSandbox("s", running("project-write"));
  await service.setWorkingProject(
    "s",
    encodeProjectId(moved),
    encodeProjectId(origin),
  );
  await service.setWorkingProject("s", undefined, undefined);
  expect(service.getMetadata("s")?.workingProjectId).toBe(
    encodeProjectId(origin),
  );
});

it("leaves an unsandboxed session moved back under its transcript's project", async () => {
  const service = await open();
  await service.setSessionSandbox("s", running("none"));
  await service.setWorkingProject("s", undefined, undefined);
  const elsewhere = { ...running("none"), projectId: encodeProjectId(moved) };
  await service.setSessionSandbox("s", elsewhere);
  expect(service.getMetadata("s")?.workingProjectId).toBeUndefined();
});

it("does not let a limited user move a session", () => {
  expect(
    decideLimitedRoute({
      method: "PUT",
      path: `/api/projects/${encodeProjectId(origin)}/sessions/s/project`,
    }).kind,
  ).toBe("deny");
});
