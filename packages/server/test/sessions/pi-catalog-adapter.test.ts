import {
  appendFile,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toUrlProjectId } from "@yep-anywhere/shared";
import { Hono } from "hono";
import { afterEach, expect, it, vi } from "vitest";
import {
  PRINCIPAL_VARIABLE,
  SUPERUSER,
  type Principal,
} from "../../src/auth/principal.js";
import { CoreApi } from "../../src/core-api/service.js";
import { createV0Routes } from "../../src/routes/v0/index.js";
import { productionApiSources } from "../../src/core-api/production-sources.js";
import { createGlobalSessionsRoutes } from "../../src/routes/global-sessions.js";
import { RetainedSessionCollections } from "../../src/services/RetainedSessionCollections.js";
import { retainedSessionQuery } from "../../src/services/retained-session-query.js";
import { createCollectionCatalogAdapters } from "../../src/sessions/catalog-adapters/collection-catalog-adapters.js";
import * as piHead from "../../src/sessions/pi-transcript-head.js";
import { PiSessionCatalogAdapter } from "../../src/sessions/catalog-adapters/pi-catalog-adapter.js";
import { PI_HEAD_BYTES } from "../../src/sessions/pi-transcript-head.js";
import {
  closeTestDiscoveryDatabases,
  openTestDiscoveryDatabase,
} from "../utils/session-metadata-database.js";
import { stubProjectLookups } from "../routes/route-fixtures.js";

let root: string;
let collection: RetainedSessionCollections | undefined;
afterEach(async () => {
  await collection?.dispose();
  collection = undefined;
  closeTestDiscoveryDatabases();
  if (root) await rm(root, { recursive: true, force: true });
});

it("publishes a bounded Pi head through the retained catalog, sidebar and v0 session source", async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "pi-catalog-head-")));
  const cwd = join(root, "actual-project");
  const sessionsDir = join(root, "sessions");
  const directory = join(sessionsDir, "--lossy-name--");
  await mkdir(directory, { recursive: true });
  await mkdir(cwd);

  const timestamp = "2026-06-01T16:59:44.155Z";
  const title = "Inspect the Pi ✨ image";
  const user = {
    type: "message",
    id: "user",
    parentId: null,
    timestamp,
    message: {
      role: "user",
      content: [{ type: "text", text: `${title}\nMore detail` }],
    },
  };
  const image = {
    type: "message",
    id: "large-image",
    parentId: "user",
    timestamp,
    message: {
      role: "toolResult",
      content: [
        {
          type: "image",
          data: "a".repeat(PI_HEAD_BYTES * 4),
          mimeType: "image/png",
        },
      ],
    },
  };
  async function save(id: string, records: unknown[]) {
    const file = join(directory, `2026-06-22T00-00-00-000Z_${id}.jsonl`);
    await writeFile(
      file,
      [{ type: "session", version: 3, id, timestamp, cwd }, ...records]
        .map((r) => JSON.stringify(r))
        .join("\n") + "\n",
    );
    return file;
  }
  const file = await save("pi-head", [user, image]);
  const lateFile = await save("pi-late", [image, user]);
  // A syntactically complete JSON fragment at the budget boundary is not a
  // complete prefix record when more source bytes follow it.
  const header = JSON.stringify({
    type: "session",
    id: "pi-split",
    cwd,
    timestamp,
  });
  const userLine = JSON.stringify(user);
  await writeFile(
    join(directory, "test_pi-split.jsonl"),
    `${header}\n${" ".repeat(PI_HEAD_BYTES - Buffer.byteLength(header) - 1 - Buffer.byteLength(userLine))}${userLine} \n`,
  );

  const adapter = new PiSessionCatalogAdapter({ sessionsDir });
  const dataDir = join(root, "data");
  collection = new RetainedSessionCollections({
    dataDir,
    database: openTestDiscoveryDatabase(dataDir),
    adapters: async () => [adapter],
  });
  await collection.refresh();
  const catalog = await collection.read();
  expect(catalog.rows).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        sessionId: "pi-head",
        title,
        provider: "pi",
        createdAt: timestamp,
        projectPath: cwd,
        fidelity: "head",
        location: { kind: "file", path: file },
      }),
      expect.objectContaining({
        sessionId: "pi-late",
        provider: "pi",
        fidelity: "identity",
        location: { kind: "file", path: lateFile },
      }),
      expect.objectContaining({ sessionId: "pi-split", fidelity: "identity" }),
    ]),
  );
  expect(
    catalog.rows.find((row) => row.sessionId === "pi-late")?.title,
  ).toBeUndefined();
  expect(
    catalog.rows.find((row) => row.sessionId === "pi-split")?.title,
  ).toBeUndefined();

  const scanner = stubProjectLookups();
  const deps = {
    scanner,
    retainedCollections: collection,
    readerFactory: vi.fn(() => {
      throw new Error("Catalog must serve without a transcript reader");
    }),
  };
  const response = await createGlobalSessionsRoutes(deps).request("/sidebar");
  expect(response.status).toBe(200);
  expect((await response.json()).rows).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: "pi-head", title, provider: "pi" }),
    ]),
  );

  const sources = productionApiSources({
    scanner,
    sessions: collection,
    collection: () => retainedSessionQuery(deps.retainedCollections, {}),
    providers: () => [],
    hiddenProjects: async () => new Set<string>(),
  });
  const v0 = new Hono<{ Variables: { yaPrincipal: Principal } }>();
  v0.use("*", async (context, next) => {
    context.set(PRINCIPAL_VARIABLE, SUPERUSER);
    await next();
  });
  v0.route("/v0", createV0Routes(new CoreApi("self", sources)));
  const v0Response = await v0.request("/v0/servers/self/sessions?limit=10");
  expect(v0Response.status).toBe(200);
  expect((await v0Response.json()).items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: "pi-head",
        title,
        provider: "pi",
        projectId: toUrlProjectId(cwd),
      }),
    ]),
  );
  expect(deps.readerFactory).not.toHaveBeenCalled();
});

it("reconciles Pi append, arrival and deletion without opening other headers", async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "pi-catalog-point-")));
  const sessionsDir = join(root, "sessions");
  const directory = join(sessionsDir, "--flattened--");
  await mkdir(directory, { recursive: true });
  const timestamp = "2026-06-01T16:59:44.155Z";
  const file = (id: string) => join(directory, `clock_${id}.jsonl`);
  const prompt =
    JSON.stringify({
      type: "message",
      id: "prompt",
      parentId: null,
      timestamp,
      message: { role: "user", content: "Saved prompt" },
    }) + "\n";
  async function seed(id: string) {
    await writeFile(
      file(id),
      JSON.stringify({ type: "session", id, cwd: root, timestamp }) + "\n",
    );
  }
  await seed("changed");
  await seed("untouched");
  const dataDir = join(root, "data");
  const adapters = createCollectionCatalogAdapters({
    scanner: stubProjectLookups(),
    readerFactory: () => {
      throw new Error("Pi catalog must use native heads");
    },
    getCatalogFamilies: () => ["pi"],
    piSessionsDir: sessionsDir,
  });
  collection = new RetainedSessionCollections({
    dataDir,
    database: openTestDiscoveryDatabase(dataDir),
    adapters,
  });
  await collection.refresh();
  const readHead = vi.spyOn(piHead, "readPiTranscriptHead");
  try {
    await appendFile(file("changed"), prompt);
    collection.invalidate(file("changed"));
    await collection.refresh();
    expect(readHead.mock.calls.map(([path]) => path)).toEqual([
      file("changed"),
    ]);
    expect((await collection.read()).rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sessionId: "changed",
          title: "Saved prompt",
          fidelity: "head",
        }),
        expect.objectContaining({ sessionId: "untouched", title: null }),
      ]),
    );

    readHead.mockClear();
    await seed("arrived");
    await rm(file("changed"));
    collection.invalidate(file("arrived"));
    collection.invalidate(file("changed"));
    await collection.refresh();
    expect(readHead.mock.calls.map(([path]) => path)).toEqual([
      file("arrived"),
    ]);
    expect(
      (await collection.read()).rows
        .map((row) => row.sessionId)
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    ).toEqual(["arrived", "untouched"]);
  } finally {
    readHead.mockRestore();
  }
});
