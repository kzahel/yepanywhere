import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nativeSessionRef, parseNativeSessionId } from "@yep-anywhere/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeProjectId } from "../../src/projects/paths.js";
import { createSessionsRoutes } from "../../src/routes/sessions.js";
import { ClaudeGatewayProvider } from "../../src/sdk/providers/claude-gateway.js";
import { ClaudeSessionReader } from "../../src/sessions/reader.js";
import { Supervisor } from "../../src/supervisor/Supervisor.js";
import type { Project } from "../../src/supervisor/types.js";
import {
  closeTestDiscoveryDatabases,
  createTestSessionMetadataService,
} from "../utils/session-metadata-database.js";
import { ScriptedClaudeProvider } from "../support/scripted-provider.js";
import { stubProjectLookups } from "./route-fixtures.js";

describe("Claude-family clone route", () => {
  const sourceId = "source-session";
  let root: string;
  let project: Project;
  let metadata: ReturnType<typeof createTestSessionMetadataService>;
  let launchModel: string;

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "ya-claude-clone-")));
    const config = join(root, "claude");
    const projectPath = join(root, "project");
    const sessionDir = join(config, "projects", "project");
    vi.stubEnv("CLAUDE_CONFIG_DIR", config);
    await mkdir(projectPath);
    await mkdir(sessionDir, { recursive: true });
    await writeFile(
      join(sessionDir, sourceId + ".jsonl"),
      `${JSON.stringify({
        type: "user",
        uuid: "source-prompt",
        parentUuid: null,
        timestamp: "2026-12-22T00:00:00Z",
        sessionId: sourceId,
        session_id: sourceId,
        message: { role: "user", content: "Build the canvas" },
      })}\n${JSON.stringify({
        type: "assistant",
        uuid: "source-reply",
        parentUuid: "source-prompt",
        timestamp: "2026-12-22T00:00:01Z",
        sessionId: sourceId,
        message: {
          role: "assistant",
          model: "org/shared-model",
          content: [{ type: "text", text: "Done." }],
        },
      })}\n`,
    );
    project = {
      id: encodeProjectId(projectPath),
      path: projectPath,
      name: "project",
      sessionCount: 1,
      sessionDir,
      activeOwnedCount: 0,
      activeExternalCount: 0,
      lastActivity: null,
      provider: "claude",
    };
    metadata = createTestSessionMetadataService(join(root, "ya"));
    await metadata.initialize();
    launchModel = "svc-b::org/shared-model";
    await metadata.recordEffectiveLaunchSettings(sourceId, {
      requestedModel: launchModel,
      permissionMode: "default",
      serviceTier: null,
      thinking: null,
      effort: null,
    });
  });

  afterEach(async () => {
    closeTestDiscoveryDatabases();
    await ClaudeGatewayProvider.configureGatewayServices({ services: [] });
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  function clone() {
    const routes = createSessionsRoutes({
      supervisor: new Supervisor({
        provider: new ScriptedClaudeProvider(),
        sessionMetadataService: metadata,
        resolveNativeSessionSource: async (id) => ({
          native: nativeSessionRef(
            "claude",
            project.sessionDir,
            parseNativeSessionId(id),
          ),
          projectId: project.id,
          filePath: join(project.sessionDir, id + ".jsonl"),
        }),
      }),
      scanner: stubProjectLookups({ getOrCreateProject: async () => project }),
      readerFactory: () =>
        new ClaudeSessionReader({ sessionDir: project.sessionDir }),
      sessionMetadataService: metadata,
    });
    return routes.request(
      `/projects/${project.id}/sessions/${sourceId}/clone`,
      { method: "POST" },
    );
  }

  it.each([
    ["claude-gateway", "claude-gateway", "project provider"],
    ["claude-ollama", "claude-ollama", "project provider"],
    ["claude", "claude-gateway", "disk inference"],
  ] as const)(
    "clones a %s project as %s using %s",
    async (projectProvider, provider, basis) => {
      project.provider = projectProvider;
      if (basis === "disk inference")
        await ClaudeGatewayProvider.configureGateway({
          url: "https://gateway.example.test",
        });
      const response = await clone();
      expect(response.status, await response.clone().text()).toBe(200);
      const { sessionId } = (await response.json()) as { sessionId: string };
      expect(metadata.getMetadata(sessionId)).toMatchObject({
        provider,
        forkedFromSessionId: sourceId,
        requestedModel: launchModel,
      });
      const lines = (
        await readFile(join(project.sessionDir, sessionId + ".jsonl"), "utf8")
      )
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(lines).toMatchObject([
        { sessionId, session_id: sessionId, uuid: "source-prompt" },
        { sessionId, uuid: "source-reply", parentUuid: "source-prompt" },
      ]);
    },
  );

  it("keeps Pi off the Claude JSONL clone route", async () => {
    project.provider = "pi";
    const response = await clone();
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "Clone is not supported for pi sessions",
    });
  });
});
