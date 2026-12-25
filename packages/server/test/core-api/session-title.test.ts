import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { toUrlProjectId } from "@yep-anywhere/shared";
import { expect, it } from "vitest";
import type { AppResult } from "../../src/app.js";
import { ProjectMetadataService } from "../../src/metadata/ProjectMetadataService.js";
import { ServerSettingsService } from "../../src/services/ServerSettingsService.js";
import { MessageQueue } from "../../src/sdk/messageQueue.js";
import { createApp } from "../setup/create-app.js";
import { controlledProvider } from "../support/scripted-provider.js";
import { seedTestCatalog } from "../utils/session-catalog.js";
import {
  closeTestDiscoveryDatabases,
  createTestSessionMetadataService,
} from "../utils/session-metadata-database.js";

const script = fileURLToPath(
  new URL("../../../../scripts/ya-v0.mjs", import.meta.url),
);

/** Its sessions stay open after a turn, so each keeps its place in the list. */
const provider = controlledProvider({
  async startSession({ newSessionId }) {
    const closed = Promise.withResolvers<void>();
    return {
      iterator: (async function* () {
        yield { type: "system", subtype: "init", session_id: newSessionId };
        yield { type: "result", session_id: newSessionId };
        await closed.promise;
      })(),
      queue: new MessageQueue(),
      abort: async () => closed.resolve(),
    };
  },
});

function runCli(url: string, args: string[]) {
  return new Promise<{ code: number; stdout: string; stderr: string }>(
    (resolve) => {
      execFile(
        process.execPath,
        [script, ...args, "--json"],
        // Nothing inherited: under YA the environment names the live server.
        {
          env: {
            PATH: process.env.PATH,
            AGENT_SERVER_URL: url,
            ACLI_QUIET: "1",
          },
        },
        (error, stdout, stderr) =>
          resolve({ code: Number(error?.code ?? 0), stdout, stderr }),
      );
    },
  );
}

it("names a session at launch, renames it and brings back its own title from the command line", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "ya-v0-title-"));
  let instance: AppResult | undefined;
  let server: ReturnType<typeof serve> | undefined;
  try {
    const projectPath = join(dataDir, "visible");
    const projectId = toUrlProjectId(projectPath);
    await mkdir(projectPath);
    const projects = new ProjectMetadataService({ dataDir });
    const metadata = createTestSessionMetadataService(dataDir);
    const settings = new ServerSettingsService({ dataDir });
    await Promise.all([
      projects.initialize(),
      metadata.initialize(),
      settings.initialize(),
    ]);
    await projects.addProject(projectId, projectPath);
    await settings.updateSettings({ agentApiManagementEnabled: true });
    await seedTestCatalog(dataDir, []);
    instance = createApp({
      provider,
      dataDir,
      projectsDir: join(dataDir, "empty-projects"),
      sessionMetadataService: metadata,
      projectMetadataService: projects,
      serverSettingsService: settings,
      authDisabled: true,
      externalSessionsEnabled: false,
    });
    const { app } = instance;
    const address = await new Promise<AddressInfo>((resolve) => {
      server = serve(
        { fetch: app.fetch, port: 0, hostname: "127.0.0.1" },
        resolve,
      );
    });
    const run = async (...args: string[]) => {
      const result = await runCli(`http://127.0.0.1:${address.port}`, args);
      expect(result.code, result.stderr).toBe(0);
      return result.stdout
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
    };
    const launch = async (...args: string[]) => {
      const records = await run(
        "new",
        "--project",
        projectId,
        "--provider",
        "claude",
        "--prompt",
        "Review the pending work",
        "--detach",
        ...args,
      );
      return records.find(({ type }) => type === "accepted")
        .sessionId as string;
    };

    const named = await launch("--title", "  Pending   review ");
    const unnamed = await launch("--title", " ");
    expect(metadata.getMetadata(named)?.customTitle).toBe("Pending review");
    expect(metadata.getMetadata(unnamed)?.customTitle).toBeUndefined();
    const listed = await run("sessions");
    expect(listed).toContainEqual(
      expect.objectContaining({
        id: named,
        title: "Pending review",
        hasCustomTitle: true,
      }),
    );
    expect(listed).toContainEqual(
      expect.objectContaining({ id: unnamed, hasCustomTitle: false }),
    );

    expect(await run("title", named, "Pending review - blocked")).toEqual([
      expect.objectContaining({
        title: "Pending review - blocked",
        hasCustomTitle: true,
      }),
    ]);
    for (const wrong of [
      [],
      [" "],
      ["not", "quoted"],
      ["Both", "--clear"],
      ["--title", "As a flag"],
    ])
      expect(
        (
          await runCli(`http://127.0.0.1:${address.port}`, [
            "title",
            named,
            ...wrong,
          ])
        ).code,
      ).toBe(2);
    expect(metadata.getMetadata(named)?.customTitle).toBe(
      "Pending review - blocked",
    );
    expect(await run("title", named, "--clear")).toEqual([
      expect.objectContaining({ id: named, hasCustomTitle: false }),
    ]);
    expect(metadata.getMetadata(named)?.customTitle).toBeUndefined();
  } finally {
    server?.close();
    await instance?.disposeSessionReaders();
    closeTestDiscoveryDatabases();
    await rm(dataDir, { recursive: true, force: true });
  }
});
