import {
  mkdtemp,
  mkdir,
  writeFile,
  appendFile,
  rm,
  stat,
} from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir, hostname } from "node:os";
import { join } from "node:path";
import {
  parseYaSessionId,
  toUrlProjectId,
  type SessionContentSearchBatch,
} from "@yep-anywhere/shared";
import { afterEach, expect, it } from "vitest";
import { Hono } from "hono";
import { RetainedSessionCollections } from "../../src/services/RetainedSessionCollections.js";
import {
  closeTestDiscoveryDatabases,
  createTestSessionMetadataService,
  openTestDiscoveryDatabase,
} from "../utils/session-metadata-database.js";
import { ProjectScanner } from "../../src/projects/scanner.js";
import { PiSessionReader } from "../../src/sessions/pi-reader.js";
import { PiSessionCatalogAdapter } from "../../src/sessions/catalog-adapters/pi-catalog-adapter.js";
import { projectForPath, stubProjectLookups } from "./route-fixtures.js";
import { ClaudeSessionReader } from "../../src/sessions/reader.js";
import { createGlobalSessionsRoutes } from "../../src/routes/global-sessions.js";
import { nativeCatalogSessionRef } from "../../src/sessions/catalog-identity.js";
import type { SessionCatalogRow } from "../../src/sessions/catalog-types.js";

let directory: string;
let collections: RetainedSessionCollections;
afterEach(async () => {
  await collections?.dispose();
  closeTestDiscoveryDatabases();
  if (directory) await rm(directory, { recursive: true });
});

it("answers availability from the resolved reader, not the advertised provider list", async () => {
  directory = await mkdtemp(join(tmpdir(), "session-content-reader-"));
  const cwd = join(directory, "project");
  await mkdir(cwd);
  const projectsDir = join(directory, "projects");
  const sessionDir = join(projectsDir, hostname(), cwd.replace(/[/\\]/g, "-"));
  await mkdir(sessionDir, { recursive: true });
  const sessionId = "reader-capability";
  const timestamp = "2026-09-14T12:00:00.000Z";
  const file = join(sessionDir, `${sessionId}.jsonl`);
  await writeFile(
    file,
    `${JSON.stringify({
      type: "user",
      uuid: "turn-0",
      cwd,
      sessionId,
      timestamp,
      message: { role: "user", content: "Find the needle here" },
    })}\n`,
  );
  const row: SessionCatalogRow = {
    catalogFamily: "claude",
    storeKey: projectsDir,
    sessionId,
    projectId: toUrlProjectId(cwd),
    projectPath: cwd,
    projectIdentityKey: cwd,
    updatedAt: timestamp,
    createdAt: timestamp,
    title: "Opening title",
    // Not on the advertised bounded-turn-search list, yet this fixture resolves
    // a reader that can read bounded turns.
    provider: "opencode",
    fidelity: "head",
    sourceVersion: "fixture-1",
    location: { kind: "file", path: file },
  };
  collections = new RetainedSessionCollections({
    dataDir: join(directory, "data"),
    database: openTestDiscoveryDatabase(join(directory, "data")),
    adapters: async () => [
      {
        catalogFamily: "claude",
        storeKey: projectsDir,
        scan: async () => ({ sourceVersion: "fixture-1", rows: [row] }),
      },
    ],
  });
  await collections.refresh();
  const app = new Hono().route(
    "/api/sessions",
    createGlobalSessionsRoutes({
      retainedCollections: collections,
      scanner: new ProjectScanner({
        projectsDir,
        enableCodex: false,
        enableGemini: false,
      }),
      readerFactory: () => new ClaudeSessionReader({ sessionDir }),
    }),
  );
  const response = await app.request("/api/sessions/content-search", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sessionId, query: "needle", roles: ["user"] }),
  });
  expect(response.status).toBe(200);
  const batch = (await response.json()) as SessionContentSearchBatch;
  expect(batch.unavailable).toBeUndefined();
  expect(batch.matches.map((match) => match.id)).toEqual(["turn-0"]);
});

it("searches cold turns in bounded batches through the mounted route, with role/time filtering and sealed continuations", async () => {
  directory = await mkdtemp(join(tmpdir(), "session-content-search-"));
  const cwd = join(directory, "project");
  await mkdir(cwd);
  const projectsDir = join(directory, "projects");
  const sessionDir = join(projectsDir, hostname(), cwd.replace(/[/\\]/g, "-"));
  await mkdir(sessionDir, { recursive: true });
  const sessionId = "bounded-search";
  const timestamp = "2026-09-14T12:00:00.000Z";
  const entries = Array.from({ length: 260 }, (_, index) => ({
    type: index % 2 ? "assistant" : "user",
    uuid: `turn-${index}`,
    cwd,
    sessionId,
    timestamp,
    message: {
      role: index % 2 ? "assistant" : "user",
      content: `Find the needle ${index} escaped\\nline ${"x".repeat(1000)}`,
    },
  }));
  const file = join(sessionDir, `${sessionId}.jsonl`);
  await writeFile(
    file,
    `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
  );
  const row: SessionCatalogRow = {
    catalogFamily: "claude",
    storeKey: projectsDir,
    sessionId,
    projectId: toUrlProjectId(cwd),
    projectPath: cwd,
    projectIdentityKey: cwd,
    updatedAt: timestamp,
    createdAt: timestamp,
    title: "Opening title",
    provider: "claude",
    fidelity: "head",
    sourceVersion: "fixture-1",
    location: { kind: "file", path: file },
  };
  collections = new RetainedSessionCollections({
    dataDir: join(directory, "data"),
    database: openTestDiscoveryDatabase(join(directory, "data")),
    adapters: async () => [
      {
        catalogFamily: "claude",
        storeKey: projectsDir,
        scan: async () => ({ sourceVersion: "fixture-1", rows: [row] }),
      },
    ],
  });
  await collections.refresh();
  const app = new Hono().route(
    "/api/sessions",
    createGlobalSessionsRoutes({
      retainedCollections: collections,
      scanner: new ProjectScanner({
        projectsDir,
        enableCodex: false,
        enableGemini: false,
      }),
      readerFactory: () => new ClaudeSessionReader({ sessionDir }),
    }),
  );
  const request = {
    sessionId,
    query: "needle",
    roles: ["assistant"],
    after: Date.parse(timestamp),
    before: Date.parse(timestamp),
  };
  const post = (body: unknown) =>
    app.request("/api/sessions/content-search", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const firstResponse = await post(request);
  expect(firstResponse.status).toBe(200);
  const first = (await firstResponse.json()) as SessionContentSearchBatch;
  expect(first.done).toBe(false);
  expect(first.matches).toHaveLength(64);
  expect(first.matches.every((m) => m.role === "assistant")).toBe(true);
  expect(first.matches.every((m) => m.preview.length < 180)).toBe(true);
  const fullRequest = {
    ...request,
    includeSearchText: true,
    allowRestart: true,
  };
  const fullFirst = (await (
    await post(fullRequest)
  ).json()) as SessionContentSearchBatch;
  expect(fullFirst.includesSearchText).toBe(true);
  expect(fullFirst.matches[0]?.searchText).toBe(entries[1]?.message.content);
  const escapedLine = (await (
    await post({ ...request, query: "escaped line" })
  ).json()) as SessionContentSearchBatch;
  expect(escapedLine.matches).toHaveLength(64);
  expect(escapedLine.matches.every((m) => m.preview.length < 180)).toBe(true);
  expect(first.bytesRead).toBeLessThanOrEqual(8 * 1024 * 1024);
  expect(
    (await post({ ...request, query: "different", cursor: first.cursor }))
      .status,
  ).toBe(400);
  expect(
    (await post({ ...request, cursor: `${first.cursor}bad` })).status,
  ).toBe(400);
  let batch = first;
  const matches = [...first.matches];
  while (!batch.done) {
    const response = await post({ ...request, cursor: batch.cursor });
    expect(response.status).toBe(200);
    batch = (await response.json()) as SessionContentSearchBatch;
    matches.push(...batch.matches);
  }
  expect(matches).toHaveLength(130);
  expect(matches.at(-1)?.id).toBe("turn-259");
  expect(new Set(matches.map((m) => m.id)).size).toBe(130);
  const excluded = (await (
    await post({
      ...request,
      after: Date.parse(timestamp) + 1,
      before: undefined,
    })
  ).json()) as SessionContentSearchBatch;
  expect(excluded.matches).toEqual([]);
  expect((await post({ ...request, sessionId: "missing" })).status).toBe(404);
  expect((await post({ ...request, after: 2, before: 1 })).status).toBe(400);
  const users = (await (
    await post({ ...request, roles: ["user"] })
  ).json()) as SessionContentSearchBatch;
  expect(users.matches).toHaveLength(64);
  expect(users.matches[0]?.id).toBe("turn-0");
  row.sourceVersion = "fixture-2";
  await collections.refresh();
  expect((await post({ ...request, cursor: first.cursor })).status).toBe(409);
  const changedContinuation = await post({
    ...fullRequest,
    cursor: fullFirst.cursor,
  });
  expect(changedContinuation.status).toBe(200);
  expect(
    ((await changedContinuation.json()) as SessionContentSearchBatch).reset,
  ).toBeUndefined();
  expect(batch.resumeCursor).toEqual(expect.any(String));
  await appendFile(
    file,
    `${JSON.stringify({ ...entries[1], uuid: "appended", message: { role: "assistant", content: "new needle" } })}\n`,
  );
  row.sourceVersion = "fixture-3";
  await collections.refresh();
  const appendedResponse = await post({
    ...request,
    cursor: batch.resumeCursor,
  });
  expect(appendedResponse.status).toBe(200);
  const appended = (await appendedResponse.json()) as SessionContentSearchBatch;
  expect(appended.matches.map((match) => match.id)).toEqual(["appended"]);
  // The appended record and the four 1 KiB probes that check and renew the
  // cursor, not the transcript before it.
  expect(appended.bytesRead).toBeLessThan(5000);
  expect(appended.bytesRead).toBeLessThan((await stat(file)).size / 4);
  expect(appended.done).toBe(true);
  await writeFile(file, `${JSON.stringify(entries[0])}\n`);
  row.sourceVersion = "fixture-4";
  await collections.refresh();
  expect(
    (await post({ ...request, cursor: appended.resumeCursor })).status,
  ).toBe(409);
  const resetResponse = await post({
    ...fullRequest,
    cursor: fullFirst.cursor,
  });
  expect(resetResponse.status).toBe(200);
  const reset = (await resetResponse.json()) as SessionContentSearchBatch;
  expect(reset.reset).toBe(true);
  expect(reset.partial).toBe(false);
  expect(reset.resumeCursor).toEqual(expect.any(String));
});

it.each([
  [4, false],
  [260, false],
  [260, true],
])(
  "searches Pi visible turns in bounded cursor batches (%s records, YA identity %s)",
  async (count, identified) => {
    directory = await mkdtemp(join(tmpdir(), "pi-content-search-"));
    const cwd = join(directory, "project");
    const sessionsDir = join(directory, "pi");
    const sessionDir = join(sessionsDir, "--project--");
    await mkdir(cwd);
    await mkdir(sessionDir, { recursive: true });
    const sessionId = "pi-searchable";
    const timestamp = "2026-12-21T12:00:00.000Z";
    const nodes = Array.from({ length: count }, (_, index) => ({
      type: "message",
      id: `node-${index}`,
      parentId: index ? `node-${index - 1}` : null,
      timestamp,
      message:
        index % 4 === 0
          ? {
              role: "user",
              // Prompts typed in pi's own TUI carry no YA identity.
              ...(index % 8 === 0 ? { yaMessageId: `user-${index}` } : {}),
              content: [{ type: "text", text: "Prompt with needle" }],
            }
          : index % 4 === 1
            ? {
                role: "assistant",
                yaMessageId: `assistant-${index}`,
                content: [
                  { type: "thinking", thinking: "private needle" },
                  { type: "text", text: "Reply with needle" },
                ],
              }
            : index % 4 === 2
              ? {
                  role: "toolResult",
                  content: [{ type: "text", text: "tool needle" }],
                }
              : {
                  role: "assistant",
                  content: [{ type: "thinking", thinking: "private needle" }],
                },
    }));
    const file = join(
      sessionDir,
      `2026-12-21T12-00-00-000Z_${sessionId}.jsonl`,
    );
    await writeFile(
      file,
      [{ type: "session", version: 3, id: sessionId, cwd, timestamp }, ...nodes]
        .map((row) => JSON.stringify(row))
        .join("\n") + "\n",
    );
    const dataDir = join(directory, "data");
    collections = new RetainedSessionCollections({
      dataDir,
      database: openTestDiscoveryDatabase(dataDir),
      adapters: async () => [new PiSessionCatalogAdapter({ sessionsDir })],
    });
    await collections.refresh();
    const metadata = createTestSessionMetadataService(dataDir);
    await metadata.initialize();
    let publicId = sessionId;
    if (identified) {
      const [row] = (await collections.read()).rows;
      const yaId = parseYaSessionId(randomUUID());
      publicId = yaId;
      metadata.identities.allocateWithinTransaction({
        sessionId: yaId,
        provider: "pi",
        projectId: row!.projectId,
        createdAt: timestamp,
      });
      metadata.identities.bindWithinTransaction(
        yaId,
        nativeCatalogSessionRef(row!)!,
      );
    }
    const reader = new PiSessionReader({ sessionsDir, projectPath: cwd });
    try {
      const app = new Hono().route(
        "/api/sessions",
        createGlobalSessionsRoutes({
          retainedCollections: collections,
          scanner: stubProjectLookups({
            getProject: async () => ({
              ...projectForPath(cwd),
              provider: "pi",
            }),
          }),
          readerFactory: () => reader,
          piReaderFactory: () => reader,
          piSessionsDir: sessionsDir,
          sessionMetadataService: metadata,
        }),
      );
      const matches = [];
      let pages = 0;
      let cursor: string | undefined;
      do {
        const response = await app.request("/api/sessions/content-search", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            sessionId: publicId,
            query: "needle",
            roles: ["user", "assistant"],
            includeSearchText: true,
            cursor,
          }),
        });
        expect(response.status).toBe(200);
        const batch = (await response.json()) as SessionContentSearchBatch;
        expect(batch.unavailable).toBeUndefined();
        expect(batch.partial).toBe(false);
        expect(batch.matches.length).toBeLessThanOrEqual(64);
        matches.push(...batch.matches);
        expect(++pages).toBeLessThan(5);
        if (batch.done) {
          expect(batch.resumeCursor).toBeTruthy();
          break;
        }
        expect(batch.cursor).toBeTruthy();
        cursor = batch.cursor;
      } while (cursor);
      expect(pages).toBe(count === 4 ? 1 : 3);
      expect(
        matches.map(({ id, ordinal, searchText }) => [id, ordinal, searchText]),
      ).toEqual(
        nodes
          .filter((_, index) => index % 4 < 2)
          .map(({ id, message }, index) =>
            message.role === "user"
              ? [message.yaMessageId ?? id, index + 1, "Prompt with needle"]
              : [message.yaMessageId, index + 1, "Reply with needle"],
          ),
      );
    } finally {
      reader.close();
    }
  },
);

it("keeps a hit on either copy of an effort-retried Pi prompt across batches", async () => {
  directory = await mkdtemp(join(tmpdir(), "pi-retried-search-"));
  const cwd = join(directory, "project");
  const sessionsDir = join(directory, "pi");
  const sessionDir = join(sessionsDir, "--project--");
  await mkdir(cwd);
  await mkdir(sessionDir, { recursive: true });
  const sessionId = "pi-retried";
  const at = (seconds: number) =>
    new Date(Date.UTC(2026, 11, 22, 12, 0, seconds)).toISOString();
  const prompt = (id: string, parentId: string, seconds: number) => ({
    type: "message",
    id,
    parentId,
    timestamp: at(seconds),
    message: {
      role: "user",
      yaMessageId: "retried",
      content: [{ type: "text", text: "Prompt with needle" }],
    },
  });
  // One batch holds 128 records, so the copies are read in different ones.
  const padding = Array.from({ length: 130 }, (_, index) => ({
    type: "custom",
    id: `pad-${index}`,
    parentId: index ? `pad-${index - 1}` : "refused",
    timestamp: at(10),
    customType: "fixture-padding",
    data: {},
  }));
  await writeFile(
    join(sessionDir, `2026-12-22T12-00-00-000Z_${sessionId}.jsonl`),
    [
      { type: "session", version: 3, id: sessionId, cwd, timestamp: at(0) },
      { type: "custom", id: "root", parentId: null, timestamp: at(0) },
      prompt("refused", "root", 1),
      ...padding,
      prompt("resent", "root", 20),
    ]
      .map((row) => JSON.stringify(row))
      .join("\n") + "\n",
  );
  const dataDir = join(directory, "data");
  collections = new RetainedSessionCollections({
    dataDir,
    database: openTestDiscoveryDatabase(dataDir),
    adapters: async () => [new PiSessionCatalogAdapter({ sessionsDir })],
  });
  await collections.refresh();
  const reader = new PiSessionReader({ sessionsDir, projectPath: cwd });
  try {
    const app = new Hono().route(
      "/api/sessions",
      createGlobalSessionsRoutes({
        retainedCollections: collections,
        scanner: stubProjectLookups({
          getProject: async () => ({ ...projectForPath(cwd), provider: "pi" }),
        }),
        readerFactory: () => reader,
        piReaderFactory: () => reader,
        piSessionsDir: sessionsDir,
      }),
    );
    /** The hits a client holds after applying every batch in order. */
    const search = async (range: { after?: number; before?: number }) => {
      const hits = new Map<string, string | undefined>();
      let cursor: string | undefined;
      let batches = 0;
      do {
        const response = await app.request("/api/sessions/content-search", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            sessionId,
            query: "needle",
            roles: ["user"],
            cursor,
            ...range,
          }),
        });
        expect(response.status).toBe(200);
        const batch = (await response.json()) as SessionContentSearchBatch;
        for (const id of batch.replacedIds ?? []) hits.delete(id);
        for (const match of batch.matches) hits.set(match.id, match.timestamp);
        cursor = batch.cursor;
        batches++;
      } while (cursor);
      expect(batches).toBe(2);
      return [...hits];
    };
    const between = Date.parse(at(10));
    expect(await search({ before: between })).toEqual([["retried", at(1)]]);
    expect(await search({ after: between })).toEqual([["retried", at(20)]]);
    expect(await search({})).toEqual([["retried", at(20)]]);
  } finally {
    reader.close();
  }
});
