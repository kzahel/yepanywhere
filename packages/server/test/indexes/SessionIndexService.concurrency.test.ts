import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toUrlProjectId } from "@yep-anywhere/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionIndexService } from "../../src/indexes/SessionIndexService.js";
import { SqliteSessionSummaryIndex } from "../../src/indexes/SqliteSessionSummaryIndex.js";
import type { SessionIndexListOptions } from "../../src/indexes/types.js";
import { ClaudeSessionReader } from "../../src/sessions/reader.js";
import { EventBus } from "../../src/watcher/index.js";
import {
  closeTestDiscoveryDatabases,
  openTestDiscoveryDatabase,
} from "../utils/session-metadata-database.js";

describe("SessionIndexService concurrency", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    closeTestDiscoveryDatabases();
    await Promise.all(
      tempDirs
        .splice(0)
        .map((dir) => rm(dir, { recursive: true, force: true })),
    );
  });

  it("shares one cold index state across list and single-summary APIs", async () => {
    const testDir = join(tmpdir(), `session-index-load-${randomUUID()}`);
    tempDirs.push(testDir);
    const projectsDir = join(testDir, "projects");
    const sessionDir = join(projectsDir, "project");
    await mkdir(sessionDir, { recursive: true });
    for (const sessionId of ["session-a", "session-b"]) {
      await writeFile(
        join(sessionDir, `${sessionId}.jsonl`),
        `${JSON.stringify({
          type: "user",
          message: { content: sessionId },
          uuid: `message-${sessionId}`,
          timestamp: "2026-08-24T12:00:00.000Z",
        })}\n`,
      );
    }

    const service = new SessionIndexService({
      database: openTestDiscoveryDatabase(testDir),
      dataDir: join(testDir, "indexes"),
      projectsDir,
      fullValidationIntervalMs: 60_000,
    });
    await service.initialize();
    const reader = new ClaudeSessionReader({ sessionDir });
    const projectId = toUrlProjectId("/project");
    const read = vi.spyOn(SqliteSessionSummaryIndex.prototype, "read");

    const listRequest = service.getSessionsWithCache(
      sessionDir,
      projectId,
      reader,
    );
    const summaryRequest = service.getSessionSummaryWithCache(
      sessionDir,
      projectId,
      "session-a",
      reader,
    );
    expect(await listRequest).toHaveLength(2);
    expect((await summaryRequest)?.id).toBe("session-a");
    expect(
      (await service.getSessionsWithCache(sessionDir, projectId, reader))
        .map((session) => session.id)
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    ).toEqual(["session-a", "session-b"]);
    expect(read).toHaveBeenCalledTimes(1);
  });

  describe("background validation", () => {
    /** Stores whose next enumeration waits until the test releases it. */
    async function staleStores(names: string[]) {
      const testDir = join(tmpdir(), `session-index-swr-${randomUUID()}`);
      tempDirs.push(testDir);
      const projectsDir = join(testDir, "projects");
      let clock = Date.parse("2026-12-24T00:00:00.000Z");
      vi.spyOn(Date, "now").mockImplementation(() => clock);
      const updated: string[] = [];
      const eventBus = new EventBus();
      eventBus.subscribe((event) => {
        if (event.type === "session-updated") updated.push(event.sessionId);
      });
      const service = new SessionIndexService({
        database: openTestDiscoveryDatabase(testDir),
        dataDir: join(testDir, "indexes"),
        projectsDir,
        eventBus,
        fullValidationIntervalMs: 60_000,
      });
      await service.initialize();
      let holding = false;
      const running = new Set<string>();
      let mostRunning = 0;
      const stores = await Promise.all(
        names.map(async (name) => {
          const sessionDir = join(projectsDir, name);
          await mkdir(sessionDir, { recursive: true });
          const write = (content: string) =>
            writeFile(
              join(sessionDir, `${name}.jsonl`),
              `${JSON.stringify({
                type: "user",
                message: { content },
                uuid: `message-${name}`,
                timestamp: "2026-12-24T00:00:00.000Z",
              })}\n`,
            );
          await write("original");
          const reader = new ClaudeSessionReader({ sessionDir });
          const held: Array<() => void> = [];
          let enumerations = 0;
          Object.assign(reader, {
            listSessionFiles: async () => {
              enumerations++;
              if (holding) {
                running.add(name);
                mostRunning = Math.max(mostRunning, running.size);
                await new Promise<void>((resolve) => held.push(resolve));
                running.delete(name);
              }
              return [
                {
                  sessionId: name,
                  filePath: join(sessionDir, `${name}.jsonl`),
                },
              ];
            },
          });
          const list = (options?: SessionIndexListOptions) =>
            service.getSessionsWithCache(
              sessionDir,
              toUrlProjectId(sessionDir),
              reader,
              options,
            );
          await list();
          await write("changed while nobody watched");
          return {
            name,
            list,
            enumerations: () => enumerations,
            isHeld: () => held.length > 0,
            release: () => {
              for (const resume of held.splice(0)) resume();
            },
          };
        }),
      );
      holding = true;
      clock += 120_000;
      return {
        stores,
        updated,
        mostRunning: () => mostRunning,
        running: () => running.size,
      };
    }

    it("finishes one scope while another scope's validation is still held", async () => {
      const { stores, updated } = await staleStores(["slow", "healthy"]);
      const [slow, healthy] = stores as [
        (typeof stores)[0],
        (typeof stores)[0],
      ];
      expect((await slow.list())[0]?.title).toBe("original");
      await vi.waitFor(() => expect(slow.isHeld()).toBe(true));
      expect((await healthy.list())[0]?.title).toBe("original");
      await vi.waitFor(() => expect(healthy.isHeld()).toBe(true));
      healthy.release();
      await vi.waitFor(() => expect(updated).toEqual(["healthy"]));
      expect(slow.isHeld()).toBe(true);

      slow.release();
      await vi.waitFor(() => expect(updated).toEqual(["healthy", "slow"]));
    });

    it("never validates one scope twice at once, for the same or another view of it", async () => {
      const { stores } = await staleStores(["shared"]);
      const shared = stores[0]!;
      const recent = { activeAfterMs: Date.parse("2026-12-01T00:00:00.000Z") };
      const before = shared.enumerations();
      await Promise.all([shared.list(), shared.list(), shared.list(recent)]);
      await vi.waitFor(() => expect(shared.isHeld()).toBe(true));
      await shared.list();
      await shared.list(recent);
      expect(shared.enumerations()).toBe(before + 1);

      // The other view takes its turn once the first is done, and only once.
      shared.release();
      await vi.waitFor(() => {
        expect(shared.enumerations()).toBe(before + 2);
        expect(shared.isHeld()).toBe(true);
      });
      shared.release();
      await vi.waitFor(async () => {
        expect((await shared.list())[0]?.title).toBe(
          "changed while nobody watched",
        );
      });
      expect(shared.enumerations()).toBe(before + 2);
    });

    it("bounds how many scopes a burst of stale lists validates at once", async () => {
      const names = Array.from({ length: 10 }, (_, index) => `scope-${index}`);
      const { stores, updated, mostRunning, running } =
        await staleStores(names);
      await Promise.all(stores.map((store) => store.list()));
      await vi.waitFor(() => expect(running()).toBe(4));
      await vi.waitFor(() => {
        for (const store of stores) store.release();
        expect([...updated].sort()).toEqual(names);
      });
      expect(mostRunning()).toBe(4);
    });
  });
});
