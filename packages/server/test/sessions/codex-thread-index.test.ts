import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { EventEmitter } from "node:events";
import { mkdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CodexSessionMap } from "../../src/sessions/codex-shared-scan-cache.js";
import { createCodexThreadChangeHints } from "../../src/sessions/codex-thread-index.js";
import { ProviderSqliteWorkerHost } from "../../src/storage/provider-sqlite-worker-host.js";
import {
  CODEX_THREADS_SCHEMA as SCHEMA,
  codexStateDriver,
  createCodexHome,
} from "./codex-state-fixture.js";
import { EventBus, type FileChangeEvent } from "../../src/watcher/EventBus.js";
import { FileWatcher } from "../../src/watcher/FileWatcher.js";
import * as sharedDirectoryWatcher from "../../src/watcher/SharedDirectoryWatcher.js";

const driver = codexStateDriver;

async function rollout(sessionsDir: string, name: string): Promise<string> {
  const dir = join(sessionsDir, "2001", "11", "08");
  await mkdir(dir, { recursive: true });
  const path = join(dir, name);
  await writeFile(path, "{}\n");
  return path;
}

describe.skipIf(!driver)("Codex thread change hints", () => {
  const roots: string[] = [];
  const homes: { close(): void }[] = [];
  const home = (schema?: string) => {
    const root = join(tmpdir(), `codex-thread-index-${randomUUID()}`);
    roots.push(root);
    const created = createCodexHome(root, schema);
    homes.push(created);
    return created;
  };

  afterEach(async () => {
    for (const created of homes.splice(0)) created.close();
    await Promise.all(
      roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
    );
  });

  it("names rollouts whose rows changed since the previous read", async () => {
    const codex = home();
    const a = await rollout(codex.sessionsDir, "rollout-a.jsonl");
    const b = await rollout(codex.sessionsDir, "rollout-b.jsonl");
    const compressed = await rollout(codex.sessionsDir, "rollout-c.jsonl");
    await rename(compressed, `${compressed}.zst`);
    codex.write("a", a);
    const hints = createCodexThreadChangeHints(codex.sessionsDir);

    // A rollout in an old bucket can be written after the watcher baseline.
    expect(await hints.changedPaths()).toEqual([a]);
    expect(await hints.changedPaths()).toEqual([]);

    codex.write("b", b);
    codex.write("c", compressed);
    codex.write(
      "archived",
      join(codex.sessionsDir, "..", "archived_sessions", "rollout-a.jsonl"),
    );
    expect(new Set(await hints.changedPaths())).toEqual(
      new Set([b, `${compressed}.zst`]),
    );
    expect(await hints.changedPaths()).toEqual([]);

    // A row from a clock running ahead must not hide later ordinary rows.
    codex.write("a", a, Date.now() + 10 * 60_000);
    expect(await hints.changedPaths()).toEqual([a]);
    codex.write("b", b, Date.now() + 1_000);
    expect(await hints.changedPaths()).toEqual([b]);
  });

  it("maps canonical rollout paths back under an aliased root", async () => {
    const codex = home();
    await rollout(codex.sessionsDir, "rollout-real.jsonl");
    // Codex records canonical paths; the watcher was given an alias.
    const canonical = realpathSync(join(codex.sessionsDir, ".."));
    const alias = join(tmpdir(), `codex-thread-alias-${randomUUID()}`);
    roots.push(alias);
    await symlink(
      join(codex.sessionsDir, ".."),
      alias,
      process.platform === "win32" ? "junction" : "dir",
    );
    const hints = createCodexThreadChangeHints(
      join(alias, "sessions"),
      codex.databasePath,
    );
    expect(await hints.changedPaths()).toBeNull();

    codex.write(
      "real",
      join(canonical, "sessions", "2001", "11", "08", "rollout-real.jsonl"),
    );
    codex.write("archived", join(canonical, "archived_sessions", "r.jsonl"));
    expect(await hints.changedPaths()).toEqual([
      join(alias, "sessions", "2001", "11", "08", "rollout-real.jsonl"),
    ]);

    // An index describing some other tree cannot vouch for this one.
    codex.write("foreign", join(tmpdir(), "elsewhere", "rollout-x.jsonl"));
    expect(await hints.changedPaths()).toBeNull();

    // A foreign row alongside a valid rollout update must not drop the valid hint.
    codex.write(
      "real",
      join(canonical, "sessions", "2001", "11", "08", "rollout-real.jsonl"),
      Date.now() + 2_000,
    );
    codex.write(
      "foreign-2",
      join(tmpdir(), "elsewhere", "rollout-y.jsonl"),
      Date.now() + 2_000,
    );
    expect(await hints.changedPaths()).toEqual([
      join(alias, "sessions", "2001", "11", "08", "rollout-real.jsonl"),
    ]);
  });

  it("cannot vouch for a missing, replaced or unexpected database", async () => {
    const codex = home();
    const hints = createCodexThreadChangeHints(codex.sessionsDir);
    expect(await hints.changedPaths()).toBeNull();
    expect(await hints.changedPaths()).toEqual([]);

    codex.close();
    homes.splice(homes.indexOf(codex), 1);
    await rm(codex.databasePath);
    await rm(`${codex.databasePath}-wal`, { force: true });
    await rm(`${codex.databasePath}-shm`, { force: true });
    expect(await hints.changedPaths()).toBeNull();

    // A replacement database is a new history: baseline it, rescan once.
    const replacement = driver!.open(codex.databasePath);
    replacement.exec(SCHEMA);
    replacement.close();
    expect(await hints.changedPaths()).toBeNull();
    expect(await hints.changedPaths()).toEqual([]);

    const unindexed = home(
      `CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, updated_at INTEGER,
        updated_at_ms INTEGER);`,
    );
    const schemaDrift = createCodexThreadChangeHints(unindexed.sessionsDir);
    expect(await schemaDrift.changedPaths()).toBeNull();
    expect(await schemaDrift.changedPaths()).toBeNull();
  });

  it("hints older rollouts after the read cooldown without retrying on each WAL change", async () => {
    const codex = home();
    const a = await rollout(codex.sessionsDir, "rollout-a.jsonl");
    const b = await rollout(codex.sessionsDir, "rollout-b.jsonl");
    const quiet = await rollout(codex.sessionsDir, "rollout-quiet.jsonl");
    const host = new ProviderSqliteWorkerHost();
    const clock = vi.spyOn(performance, "now");
    const run = vi.spyOn(host, "run");
    try {
      const hints = createCodexThreadChangeHints(
        codex.sessionsDir,
        codex.databasePath,
        host,
      );
      const initialStamp = Date.now();
      codex.write("a", a, initialStamp);
      codex.write("quiet", quiet, initialStamp);
      expect(new Set(await hints.changedPaths())).toEqual(new Set([a, quiet]));
      clock.mockReturnValue(0);
      codex.write("a", a, initialStamp + 1);
      run.mockImplementationOnce(async () => {
        clock.mockReturnValue(15_000);
        throw new Error("Provider SQLite worker stalled");
      });
      expect(await hints.changedPaths()).toBeNull();
      expect(hints.readBackoffMs?.()).toBe(30_000);
      expect(run).toHaveBeenCalledTimes(2);

      clock.mockReturnValue(20_000);
      codex.write("b", b);
      expect(await hints.changedPaths()).toBeNull();
      expect(run).toHaveBeenCalledTimes(2);

      clock.mockReturnValue(45_000);
      expect(hints.readBackoffMs?.()).toBe(0);
      expect(new Set(await hints.changedPaths())).toEqual(new Set([a, b]));
      expect(await hints.changedPaths()).toEqual([]);
      expect(run).toHaveBeenCalledTimes(3);
    } finally {
      clock.mockRestore();
      await host.close();
    }
  });
});

describe("CodexSessionMap change log", () => {
  const session = (id: string) => ({
    id,
    filePath: `/s/rollout-${id}.jsonl`,
    cwd: "/p",
    timestamp: "",
    mtime: 0,
    size: 0,
    isSubagent: false,
  });

  it("replays only sessions written since a version, within its bound", () => {
    const map = new CodexSessionMap();
    map.set("a", session("a"));
    const seen = map.version;
    map.set("b", session("b"));
    map.set("b", session("b"));
    map.delete("a");
    expect(map.changesSince(seen)?.map((s) => s.id)).toEqual(["b"]);
    expect(map.changesSince(map.version)).toEqual([]);

    for (let i = 0; i < 1100; i++) map.set(`x${i}`, session(`x${i}`));
    expect(map.changesSince(seen)).toBeUndefined();
    map.clear();
    expect(map.changesSince(map.version - 1)).toBeUndefined();
  });
});

interface PeriodicCheckAccess {
  lastFullRescanAt: number;
  runPeriodicCheck(): Promise<void>;
  rescanAndEmit(reason: "fallback" | "periodic"): Promise<void>;
}

describe("FileWatcher generic periodic hints", () => {
  const roots: string[] = [];
  afterEach(async () => {
    await Promise.all(
      roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
    );
  });

  it("re-checks hinted paths instead of walking the tree", async () => {
    const watchDir = join(tmpdir(), `file-watcher-hints-${randomUUID()}`);
    roots.push(watchDir);
    const quiet = await rollout(watchDir, "rollout-quiet.jsonl");
    const hinted = await rollout(watchDir, "rollout-hinted.jsonl");
    let next: readonly string[] | null = [];
    const events: FileChangeEvent[] = [];
    const eventBus = new EventBus();
    eventBus.subscribe((event) => {
      if (event.type === "file-change") events.push(event);
    });
    const watcher = new FileWatcher({
      watchDir,
      provider: "claude",
      eventBus,
      debounceMs: 1,
      // The test drives ticks itself.
      periodicRescanMs: 3_600_000,
      periodicRescanHints: () => ({ changedPaths: async () => next }),
    });
    const access = watcher as unknown as PeriodicCheckAccess;
    const rescan = vi.spyOn(access, "rescanAndEmit");
    // Own native delivery so only the hint can report the hinted append.
    class NativeWatch extends EventEmitter {
      close() {}
    }
    vi.spyOn(sharedDirectoryWatcher, "watchSharedDirectory").mockReturnValue(
      new NativeWatch() as unknown as ReturnType<
        typeof sharedDirectoryWatcher.watchSharedDirectory
      >,
    );
    try {
      watcher.start();
      await watcher.waitForInitialBaseline();
      await writeFile(quiet, "{}\n{}\n");
      await writeFile(hinted, "{}\n{}\n");
      events.length = 0;

      next = [hinted, join(watchDir, "..", "elsewhere.jsonl")];
      await access.runPeriodicCheck();
      await vi.waitFor(() =>
        expect(events).toEqual([
          expect.objectContaining({ path: hinted, changeType: "modify" }),
        ]),
      );
      expect(rescan).not.toHaveBeenCalled();

      next = null;
      await access.runPeriodicCheck();
      expect(rescan).toHaveBeenCalledWith("periodic");

      // Hints cannot report removals, so a quiet hint still yields to a full
      // walk once the floor has passed.
      rescan.mockClear();
      next = [];
      await access.runPeriodicCheck();
      expect(rescan).not.toHaveBeenCalled();
      access.lastFullRescanAt = Date.now() - 10 * 60 * 1000;
      await access.runPeriodicCheck();
      expect(rescan).toHaveBeenCalledWith("periodic");
    } finally {
      watcher.stop();
      vi.restoreAllMocks();
    }
  });
});
