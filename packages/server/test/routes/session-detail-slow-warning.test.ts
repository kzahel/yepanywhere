import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toUrlProjectId } from "@yep-anywhere/shared";
import { afterEach, expect, it, vi } from "vitest";
import { createApp } from "../setup/create-app.js";
import { captureWarnings, expectWithout } from "../utils/warnings.js";

let root: string;
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

it("says how a slow detail read acquired its rows and what it rendered again", async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "ya-detail-slow-")));
  const project = join(root, "project");
  const projectsDir = join(root, "claude-projects");
  const sessionDir = join(
    projectsDir,
    project.replaceAll(/[^a-zA-Z0-9]/g, "-"),
  );
  await mkdir(project, { recursive: true });
  await mkdir(sessionDir, { recursive: true });
  const row = (uuid: string, parentUuid: string | null, role: string) =>
    JSON.stringify({
      type: role,
      cwd: project,
      sessionId: "slow-session",
      uuid,
      parentUuid,
      timestamp: "2026-12-01T00:00:00.000Z",
      message: { role, content: "**private prose**" },
    });
  await writeFile(
    join(sessionDir, "slow-session.jsonl"),
    `${[row("u1", null, "user"), row("a1", "u1", "assistant")].join("\n")}\n`,
  );
  const warnings = captureWarnings();
  const { app } = createApp({ projectsDir, persistedAugmentDelayMs: 260 });
  const projectId = toUrlProjectId(project);
  const read = (query = "") =>
    app.request(`/api/projects/${projectId}/sessions/slow-session${query}`, {
      headers: { "X-Yep-Anywhere": "true" },
    });

  expect((await read()).status).toBe(200);
  expect((await read("?afterMessageId=u1")).status).toBe(200);
  expect((await read("?fullHistory=1&fullHistoryReason=test")).status).toBe(
    200,
  );

  const slow = warnings.of("session_detail_slow");
  expect(slow.map((payload) => payload.readMode)).toEqual([
    "indexed",
    "indexed",
    "full-fallback",
  ]);
  const { augmentDiagnostics } = slow[0] as {
    augmentDiagnostics: Record<string, number> & {
      unretainedReasons: Record<string, number>;
    };
  };
  expect(augmentDiagnostics).toMatchObject({
    cacheHits: expect.any(Number),
    cacheJoins: expect.any(Number),
    cacheMisses: 1,
    unretainedCount: expect.any(Number),
    inputMessages: 2,
  });
  expect(
    Object.values(augmentDiagnostics.unretainedReasons).reduce(
      (sum, count) => sum + count,
      0,
    ),
  ).toBe(augmentDiagnostics.unretainedCount);
  expectWithout(slow, root, "private prose");
});
