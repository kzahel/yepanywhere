import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { toUrlProjectId } from "@yep-anywhere/shared";
import { afterEach, expect, it, vi } from "vitest";
import { SessionMetadataService } from "../../src/metadata/SessionMetadataService.js";
import { DiscoverySqliteService } from "../../src/storage/discovery-sqlite.js";

const FIXTURE_SCRIPT = resolve(
  import.meta.dirname,
  "../../../client/e2e/support/fixtures/creation-opencode.mjs",
);

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolveListen) =>
    server.listen(0, "127.0.0.1", resolveListen),
  );
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  return port;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

it.skipIf(process.platform === "win32").each([false, true])(
  "OpenCode creation retains saved input without false confirmation (fileless=%s)",
  async (fileless) => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), `ya-opencode-refusal-${fileless}-`)),
    );
    const xdg = join(root, "xdg");
    const project = join(root, "project");
    const bin = join(root, ".opencode", "bin");
    const dataDir = join(root, "ya-data");
    const requestsFile = join(root, "requests.jsonl");
    const gate = join(root, "release");
    await Promise.all(
      [xdg, project, bin, dataDir].map((dir) =>
        mkdir(dir, { recursive: true }),
      ),
    );
    const cli = join(bin, "opencode");
    await writeFile(
      cli,
      `#!${process.execPath}\n${await readFile(FIXTURE_SCRIPT, "utf8")}`,
      { mode: 0o755 },
    );
    vi.stubEnv("HOME", root);
    vi.stubEnv("XDG_DATA_HOME", xdg);
    vi.stubEnv("YEP_E2E_OPENCODE_REQUESTS", requestsFile);
    vi.stubEnv("YEP_E2E_OPENCODE_GATE", gate);
    vi.stubEnv("YEP_E2E_OPENCODE_FILELESS", fileless ? "1" : "0");
    vi.stubEnv("YEP_E2E_OPENCODE_REFUSE", fileless ? "0" : "1");
    vi.resetModules();

    const { createApp } = await import("../setup/create-app.js");
    const { OpenCodeProvider } = await import(
      "../../src/sdk/providers/opencode.js"
    );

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
      const provider = new OpenCodeProvider({
        opencodePath: cli,
        basePort: await freePort(),
      });
      app = createApp({
        provider,
        dataDir,
        sessionMetadataService: metadata,
        discoverySqlite: storage,
      });
      const projectId = toUrlProjectId(project);
      await app.scanner.getOrCreateProject(projectId);

      const body = {
        requestId: "owned-opencode-refused",
        provider: "opencode",
        model: "opencode/fixture",
        message: "OWNED_REFUSED_OPENCODE",
      };
      const endpoint = `/api/projects/${projectId}/session-creations`;
      const postCreation = () =>
        app!.app.request(endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Yep-Anywhere": "true",
          },
          body: JSON.stringify(body),
        });
      const response = await postCreation();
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

      const readRequests = async () =>
        (await readFile(requestsFile, "utf8").catch(() => ""))
          .split("\n")
          .filter(Boolean)
          .map(
            (line) => JSON.parse(line) as { method?: string; path?: string },
          );

      if (fileless) {
        await vi.waitFor(
          async () => {
            expect((await detail()).session.creation.state).toMatch(
              /failed|uncertain/,
            );
          },
          { timeout: 15_000 },
        );
      } else {
        await vi.waitFor(
          async () => {
            const requests = await readRequests();
            expect(
              requests.filter(
                (r) => r.method === "POST" && r.path?.endsWith("/message"),
              ),
            ).toHaveLength(1);
          },
          { timeout: 15_000 },
        );
        // Native allocation is proved; a rejected turn is not input proof.
        expect((await detail()).session.creation.state).toBe("bound");
      }

      const saved = (await detail()).session;
      expect(saved.initialPrompt).toBe(body.message);
      expect(saved.creation.delivery).not.toBe("consumed");
      expect(
        ((await (await postCreation()).json()) as { sessionId: string })
          .sessionId,
      ).toBe(receipt.sessionId);

      const requests = await readRequests();
      expect(
        requests.filter((r) => r.method === "POST" && r.path === "/session"),
      ).toHaveLength(fileless ? 0 : 1);
      expect(
        requests.filter(
          (r) => r.method === "POST" && r.path?.endsWith("/message"),
        ),
      ).toHaveLength(fileless ? 0 : 1);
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
