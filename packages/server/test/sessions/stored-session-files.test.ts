import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  nativeSessionRef,
  parseNativeSessionId,
  toUrlProjectId,
} from "@yep-anywhere/shared";
import { afterEach, expect, it } from "vitest";
import { ProjectScanner } from "../../src/projects/scanner.js";
import { GrokSessionReader } from "../../src/sessions/grok-reader.js";
import { createStoredSessionFiles } from "../../src/sessions/stored-session-files.js";
import type { Project } from "../../src/supervisor/types.js";
import {
  closeTestDiscoveryDatabases,
  createTestSessionMetadataService,
  seedSavedMetadata,
} from "../utils/session-metadata-database.js";

let root: string;
afterEach(async () => {
  closeTestDiscoveryDatabases();
  await rm(root, { recursive: true, force: true });
});

it("finds a Grok session's media and transcript once its worktree is gone", async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "ya-stored-files-")));
  const main = join(root, "project");
  const worktree = join(root, "project-feature");
  await mkdir(main);
  const store = join(root, "grok");
  const stored = join(store, encodeURIComponent(worktree), "native-session");
  await mkdir(stored, { recursive: true });
  await writeFile(
    join(stored, "summary.json"),
    JSON.stringify({
      info: { id: "native-session", cwd: worktree },
      created_at: "2026-11-01T00:00:00Z",
      updated_at: "2026-11-01T00:00:01Z",
      generated_title: "Worktree session",
      num_messages: 1,
      current_model_id: "grok-build",
    }),
  );
  await writeFile(join(stored, "updates.jsonl"), "");
  const metadata = createTestSessionMetadataService(join(root, "data"));
  await metadata.initialize();
  const { sessionId } = metadata.identities.adoptCopiedNative({
    native: nativeSessionRef(
      "grok",
      store,
      parseNativeSessionId("native-session"),
    ),
    provider: "grok",
    projectId: toUrlProjectId(worktree),
    createdAt: "2026-11-01T00:00:00.000Z",
  });
  await seedSavedMetadata(metadata, sessionId, {
    worktreePath: worktree,
    workingProjectId: toUrlProjectId(main),
  });
  const readerFactory = (project: Project) =>
    new GrokSessionReader({ sessionsDir: store, projectPath: project.path });
  const files = createStoredSessionFiles(
    { sessionMetadataService: metadata },
    {
      scanner: new ProjectScanner({
        projectsDir: join(root, "claude"),
        enableCodex: false,
      }),
      sessionReadLifetime: new AbortController(),
      readerFactory,
      sessionProviderResolutionDeps: () => ({
        readerFactory,
        identities: metadata.identities,
      }),
    },
  );

  expect(
    await files.providerSourceRoots({
      provider: "grok",
      projectPath: main,
      sessionId,
    }),
  ).toEqual([join(stored, "images"), join(stored, "videos")]);
  expect(
    await files.resolveStoredSessionFile(
      { sessionId, projectId: toUrlProjectId(main) },
      new AbortController().signal,
    ),
  ).toMatchObject({ filePath: expect.stringContaining(stored) });
});
