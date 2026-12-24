import { ScriptedClaudeProvider } from "../support/scripted-provider.js";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { toUrlProjectId } from "@yep-anywhere/shared";
import { createApp } from "../setup/create-app.js";
import { seedTestCatalog } from "../utils/session-catalog.js";
import { loadCapture } from "../utils/captured-provider-replay.js";
import { createConversationRead } from "../../src/core-api/conversation.js";

it("reads a captured native session for v0 through the real app and catalog", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ya-conversation-app-"));
  const capture = await loadCapture("claude-basic-2026-09-12");
  const path = join(directory, `${capture.manifest.sessionId}.jsonl`);
  await writeFile(
    path,
    `${capture.native.map((row) => JSON.stringify(row)).join("\n")}\n`,
  );
  await seedTestCatalog(directory, [
    {
      catalogFamily: "claude",
      storeKey: "fixture",
      scan: async () => ({
        sourceVersion: "1",
        rows: [
          {
            sessionId: capture.manifest.sessionId,
            catalogFamily: "claude",
            storeKey: "fixture",
            projectId: toUrlProjectId(capture.manifest.projectPath),
            projectPath: capture.manifest.projectPath,
            projectIdentityKey: capture.manifest.projectPath,
            updatedAt: "2026-09-12T00:00:00.000Z",
            fidelity: "tail",
            sourceVersion: "1",
            location: { kind: "file", path },
          },
        ],
      }),
    },
  ]);
  // Version update discovery has no role in this contract test.
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(null, { status: 503 })),
  );
  const app = createApp({
    dataDir: directory,
    projectsDir: join(directory, "no-projects"),
    provider: new ScriptedClaudeProvider(),
  });
  // This fixture supplies a retained catalog, not a provider project directory.
  // Focused-watch filesystem discovery is covered by its own integration tests.
  const projectLookup = vi
    .spyOn(app.scanner, "getProject")
    .mockResolvedValue(null);
  const projectCreation = vi
    .spyOn(app.scanner, "getOrCreateProject")
    .mockResolvedValue(null);
  try {
    const conversation = await createConversationRead(
      app.conversationSubscriptions,
    )(capture.manifest.sessionId, {});
    expect(conversation.sessionId).toBe(capture.manifest.sessionId);
    expect(conversation.messages.length).toBeGreaterThan(2);
  } finally {
    app.stopNotifications();
    await app.disposeSessionReaders();
    projectLookup.mockRestore();
    projectCreation.mockRestore();
    vi.unstubAllGlobals();
    await rm(directory, { recursive: true, force: true });
  }
});
