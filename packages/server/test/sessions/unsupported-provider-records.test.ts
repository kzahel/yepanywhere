import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toUrlProjectId } from "@yep-anywhere/shared";
import { expect, it, vi } from "vitest";
import { SessionMetadataService } from "../../src/metadata/SessionMetadataService.js";
import {
  UNSUPPORTED_PROVIDER_MESSAGE,
  UnsupportedProviderError,
} from "../../src/sdk/providers/unsupported-provider.js";
import { DiscoverySqliteService } from "../../src/storage/discovery-sqlite.js";
import { createApp } from "../setup/create-app.js";
import { ScriptedClaudeProvider } from "../support/scripted-provider.js";

const owner = { kind: "superuser" } as const;

it("keeps records of a removed provider inert across a profile reopen", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "ya-removed-provider-")),
  );
  const projectPath = join(root, "project");
  const projectId = toUrlProjectId(projectPath);
  const dataDir = join(root, "data");
  const publicId = "permanent-removed-public";
  await mkdir(projectPath);
  let storage: DiscoverySqliteService | undefined;
  let app: ReturnType<typeof createApp> | undefined;
  const open = async () => {
    storage = new DiscoverySqliteService({
      dataDir,
      probeNetworkFilesystem: () => undefined,
    });
    const metadata = new SessionMetadataService({
      dataDir,
      database: storage.getDatabase(),
    });
    await metadata.initialize();
    return metadata;
  };
  try {
    // Records an earlier version wrote: a session bound to native Gemini CLI
    // storage, its saved metadata, and a creation that never started.
    const written = await open();
    const database = storage!.getDatabase();
    const saved = written.creations.admit({
      requestId: "removed-provider-request",
      context: {
        owner,
        source: { kind: "request", provenance: { surface: "web" } },
      },
      request: {
        projectPath,
        projectId,
        provider: "claude",
        message: "original saved input",
        settings: {
          permissionMode: "default",
          requestedModel: "default",
          thinking: null,
          effort: null,
          serviceTier: null,
        },
        launch: { schemaVersion: 1 },
      },
    });
    const creationSession = saved.sessionId;
    for (const [sql, ...values] of [
      [
        "INSERT INTO session_identities VALUES (?, 'gemini-acp', ?, '2026-11-01T00:00:00Z', 'gemini', ?, 'native-removed')",
        publicId,
        projectId,
        join(root, "native"),
      ],
      [
        "UPDATE session_identities SET provider = 'gemini-acp' WHERE session_id = ?",
        creationSession,
      ],
      [
        `UPDATE session_creations SET payload_json = replace(payload_json, '"provider":"claude"', '"provider":"gemini-acp"') WHERE session_id = ?`,
        creationSession,
      ],
    ] as const) {
      const statement = database.prepare(sql);
      try {
        statement.run(...values);
      } finally {
        statement.finalize();
      }
    }
    await written.setProvider(publicId, "gemini-acp" as never);
    storage!.close();

    const metadata = await open();
    const claude = new ScriptedClaudeProvider();
    const startClaude = vi.spyOn(claude, "startSession");
    app = createApp({
      provider: claude,
      dataDir,
      discoverySqlite: storage!,
      sessionMetadataService: metadata,
      projectsDir: join(root, "ambient"),
    });
    const target = `/api/projects/${projectId}/sessions/${publicId}`;
    for (const path of [target, `${target}/metadata`])
      expect((await app.app.request(path)).status).toBe(404);
    for (const path of ["/api/sessions", "/api/inbox", "/api/projects"])
      expect((await app.app.request(path)).status, path).toBe(200);

    for (const [path, body] of [
      [`${target}/resume`, { message: "keep the original provider" }],
      [`${target}/resume`, { message: "no replacement", provider: "claude" }],
      [`${target}/reactivate`, {}],
      ...["gemini", "gemini-acp"].map(
        (provider) =>
          [
            `/api/projects/${projectId}/session-creations`,
            { message: "no launch", provider },
          ] as const,
      ),
    ] as const) {
      const response = await app.app.request(path, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Yep-Anywhere": "true",
        },
        body: JSON.stringify(body),
      });
      expect(response.status, await response.clone().text()).toBe(409);
      expect(await response.json()).toMatchObject({
        error: UNSUPPORTED_PROVIDER_MESSAGE,
      });
    }
    await expect(
      app.supervisor.resumeSession(publicId, projectPath, {
        text: "no background resume",
      }),
    ).rejects.toThrow(UnsupportedProviderError);

    expect(metadata.creations.listProjections()).toEqual([]);
    const reopened = metadata.creations.get(owner, "removed-provider-request");
    const authorize = vi.fn();
    await expect(
      app.supervisor.startSavedSession(reopened!.attempt, authorize),
    ).rejects.toThrow(UnsupportedProviderError);
    expect(authorize).not.toHaveBeenCalled();
    expect(startClaude).not.toHaveBeenCalled();
    expect(app.supervisor.getAllProcesses()).toHaveLength(0);
  } finally {
    await app?.disposeSessionReaders();
    storage?.close();
    await rm(root, { recursive: true, force: true });
    vi.restoreAllMocks();
  }
});
