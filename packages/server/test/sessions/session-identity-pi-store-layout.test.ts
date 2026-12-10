import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { toUrlProjectId } from "@yep-anywhere/shared";
import { afterEach, expect, it, vi } from "vitest";
import { SessionMetadataService } from "../../src/metadata/SessionMetadataService.js";
import { DiscoverySqliteService } from "../../src/storage/discovery-sqlite.js";

const FIXTURE_SCRIPT = resolve(
  import.meta.dirname,
  "../../../client/e2e/support/fixtures/creation-pi.mjs",
);

afterEach(() => {
  vi.unstubAllEnvs();
});

it.skipIf(process.platform === "win32").each(["outside", "root", "deep"])(
  "Pi native %s file refuses before prompt delivery",
  async (layout) => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), `ya-pi-layout-${layout}-`)),
    );
    const project = join(root, "project");
    const bin = join(root, "bin");
    const piDir = join(root, ".pi", "agent");
    const dataDir = join(root, "ya-data");
    const requestsFile = join(root, "requests.jsonl");
    const gate = join(root, "release");
    await Promise.all(
      [project, bin, piDir, dataDir].map((dir) =>
        mkdir(dir, { recursive: true }),
      ),
    );
    const piBin = join(bin, "pi");
    await writeFile(
      piBin,
      `#!${process.execPath}\n${await readFile(FIXTURE_SCRIPT, "utf8")}`,
      { mode: 0o755 },
    );
    vi.stubEnv("HOME", root);
    vi.stubEnv("PI_CODING_AGENT_DIR", piDir);
    vi.stubEnv("PI_EXECUTABLE", piBin);
    vi.stubEnv("YEP_E2E_PI_REQUESTS", requestsFile);
    vi.stubEnv("YEP_E2E_PI_GATE", gate);
    vi.stubEnv("YEP_E2E_PI_OUTSIDE_FILE", layout === "outside" ? "1" : "0");
    vi.stubEnv("YEP_E2E_PI_LAYOUT", layout);
    vi.resetModules();

    const { createApp } = await import("../setup/create-app.js");
    const { PiProvider } = await import("../../src/sdk/providers/pi.js");

    let storage: DiscoverySqliteService | undefined;
    let app: ReturnType<typeof createApp> | undefined;
    try {
      storage = new DiscoverySqliteService({
        dataDir,
        probeNetworkFilesystem: () => undefined,
      });
      const metadata = new SessionMetadataService({
        dataDir,
        database: storage.getDatabase(),
      });
      await metadata.initialize();
      const provider = new PiProvider({ piPath: piBin });
      app = createApp({
        provider,
        dataDir,
        sessionMetadataService: metadata,
        discoverySqlite: storage,
      });
      const projectId = toUrlProjectId(project);
      await app.scanner.getOrCreateProject(projectId);

      const body = {
        requestId: `owned-pi-${layout}`,
        provider: "pi",
        model: "owned/fixture",
        message: "OWNED_PI_OUTSIDE_INPUT",
      };
      const endpoint = `/api/projects/${projectId}/session-creations`;
      const response = await app.app.request(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Yep-Anywhere": "true",
        },
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(202);
      const receipt = (await response.json()) as { sessionId: string };

      const detail = async () =>
        (
          await app!.app.request(
            `/api/projects/${projectId}/sessions/${receipt.sessionId}`,
            { headers: { "X-Yep-Anywhere": "true" } },
          )
        ).json() as Promise<{
          session: {
            initialPrompt?: string;
            creation: { state: string; delivery: string };
          };
        }>;

      await vi.waitFor(
        async () => {
          expect((await detail()).session.creation.state).toMatch(
            /failed|uncertain/,
          );
        },
        { timeout: 15_000 },
      );

      const saved = (await detail()).session;
      expect(saved.initialPrompt).toBe(body.message);
      expect(saved.creation.delivery).not.toBe("consumed");
      const requests = (await readFile(requestsFile, "utf8").catch(() => ""))
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { type?: string });
      expect(requests.filter((r) => r.type === "prompt")).toHaveLength(0);
    } finally {
      if (app) {
        for (const proc of app.supervisor.getAllProcesses())
          await app.supervisor.abortProcess(proc.id);
        app.stopNotifications();
        await app.disposeSessionReaders();
      }
      storage?.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  25_000,
);
