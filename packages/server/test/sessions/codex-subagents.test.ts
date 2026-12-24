import { randomUUID } from "node:crypto";
import nodeFs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import {
  appendFile,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  nativeSessionRef,
  parseNativeSessionId,
  type UrlProjectId,
} from "@yep-anywhere/shared";
import {
  assert,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { encodeProjectId } from "../../src/projects/paths.js";
import { CodexSessionScanner } from "../../src/projects/codex-scanner.js";
import { CodexSessionReader } from "../../src/sessions/codex-reader.js";
import { observeCodexRolloutTree } from "../../src/sessions/codex-shared-scan-cache.js";
import { MergedSessionReader } from "../../src/sessions/merged-reader.js";
import { EventBus } from "../../src/watcher/EventBus.js";
import { ProviderChildRelationshipService } from "../../src/sessions/ProviderChildRelationshipService.js";
import { DiscoverySqliteService } from "../../src/storage/discovery-sqlite.js";

const PROJECT_PATH = "/test/project";

function line(type: string, payload: unknown, timestamp: string): string {
  return JSON.stringify({ type, timestamp, payload });
}

function sessionMeta(
  id: string,
  timestamp: string,
  extra: Record<string, unknown> = {},
): string {
  return line(
    "session_meta",
    {
      id,
      cwd: PROJECT_PATH,
      timestamp,
      model_provider: "openai",
      ...extra,
    },
    timestamp,
  );
}

async function writeRollout(
  sessionsDir: string,
  id: string,
  lines: string[],
): Promise<string> {
  const dateDir = join(sessionsDir, "2026", "06", "25");
  await mkdir(dateDir, { recursive: true });
  const filePath = join(dateDir, `rollout-${id}.jsonl`);
  await writeFile(filePath, `${lines.join("\n")}\n`);
  return filePath;
}

describe("Codex subagent sessions", () => {
  let sessionsDir: string;

  beforeEach(async () => {
    sessionsDir = join(tmpdir(), `codex-subagents-${randomUUID()}`);
    await mkdir(sessionsDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(sessionsDir, { recursive: true, force: true });
  });

  it("fences structural snapshots even when another reader consumes the native invalidation", async () => {
    const now = "2026-11-04T00:00:00.000Z";
    const events = new EventBus();
    using _observation = {
      [Symbol.dispose]: observeCodexRolloutTree({
        sessionsDir,
        eventBus: events,
        epoch: () => 1,
      }),
    };
    await writeRollout(sessionsDir, "source-parent", [
      sessionMeta("source-parent", now),
    ]);
    await writeRollout(sessionsDir, "other-parent", [
      sessionMeta("other-parent", now),
    ]);
    const childPath = await writeRollout(sessionsDir, "source-child", [
      sessionMeta("source-child", now, {
        parent_thread_id: "source-parent",
        source: {
          subagent: { thread_spawn: { parent_thread_id: "source-parent" } },
        },
      }),
    ]);
    const reader = new CodexSessionReader({
      sessionsDir,
      projectPath: PROJECT_PATH,
    });
    const another = new CodexSessionReader({
      sessionsDir,
      projectPath: PROJECT_PATH,
    });
    try {
      const scope = await realpath(sessionsDir);
      const source = reader.getProviderChildSource(
        nativeSessionRef("codex", scope, parseNativeSessionId("source-parent")),
      )!;
      const first = await source.observe(new AbortController().signal);
      expect(first.state).toBe("complete");
      expect(first.children.map((c) => c.native.id)).toEqual(["source-child"]);
      expect(await source.isCurrent(first.version)).toBe(true);
      // A restored/backdated file must supersede the current native proof, even
      // though the reader's separate historical best-file cache retains it.
      await writeFile(
        childPath,
        sessionMeta("source-child", now, {
          parent_thread_id: "other-parent",
          source: {
            subagent: { thread_spawn: { parent_thread_id: "other-parent" } },
          },
        }) + "\n",
      );
      await utimes(childPath, new Date("2020-01-01"), new Date("2020-01-01"));
      events.emit({
        type: "file-change",
        provider: "codex",
        path: childPath,
        relativePath: childPath,
        changeType: "modify",
        timestamp: now,
        fileType: "session",
      });
      await another.listSessions(encodeProjectId(PROJECT_PATH));
      expect(await source.isCurrent(first.version)).toBe(false);
      const current = await source.observe(new AbortController().signal);
      expect(current.children).toEqual([]);
      const moved = another.getProviderChildSource(
        nativeSessionRef("codex", scope, parseNativeSessionId("other-parent")),
      )!;
      expect(
        (await moved.observe(new AbortController().signal)).children.map(
          (c) => c.native.id,
        ),
      ).toEqual(["source-child"]);
    } finally {
      await reader.close();
      await another.close();
    }
  });

  it("retains partial catalog evidence across shared cache hits instead of publishing false empty", async () => {
    const now = "2026-11-04T00:00:00.000Z";
    await writeRollout(sessionsDir, "partial-parent", [
      sessionMeta("partial-parent", now),
    ]);
    const failedPath = await writeRollout(sessionsDir, "unreadable-child", [
      "{incomplete native header",
    ]);
    const reader = new CodexSessionReader({
      sessionsDir,
      projectPath: PROJECT_PATH,
    });
    const events = new EventBus();
    using _observation = {
      [Symbol.dispose]: observeCodexRolloutTree({
        sessionsDir,
        eventBus: events,
        epoch: () => 1,
      }),
    };
    try {
      const native = nativeSessionRef(
        "codex",
        await realpath(sessionsDir),
        parseNativeSessionId("partial-parent"),
      );
      const source = reader.getProviderChildSource(native)!;
      for (let i = 0; i < 2; i++) {
        const observation = await source.observe(new AbortController().signal);
        expect(observation.state).toBe("partial");
        expect(observation.children).toEqual([]);
      }
      await writeFile(failedPath, sessionMeta("unreadable-child", now) + "\n");
      events.emit({
        type: "file-change",
        provider: "codex",
        path: failedPath,
        relativePath: failedPath,
        changeType: "modify",
        timestamp: now,
        fileType: "session",
      });
      expect((await source.observe(new AbortController().signal)).state).toBe(
        "complete",
      );
    } finally {
      await reader.close();
    }
  });

  it("filters native output prefixes without losing escaped ids or unfamiliar legacy envelopes", async () => {
    const now = "2026-11-05T00:00:00.000Z",
      parent = "prefix-mappings";
    const calls = ['call"one\\😀', "call-legacy"];
    const records = [
      sessionMeta(parent, now),
      ...calls.map((call) =>
        line(
          "response_item",
          {
            type: "function_call",
            name: "spawn_agent",
            call_id: call,
            arguments: "{}",
          },
          now,
        ),
      ),
      line(
        "response_item",
        {
          type: "function_call_output",
          call_id: "unrelated",
          output: JSON.stringify({
            agent_id: "not-a-child",
            ignored: "x".repeat(12000),
          }),
        },
        now,
      ),
      line(
        "response_item",
        {
          type: "function_call_output",
          call_id: calls[0],
          output: JSON.stringify({ agent_id: "child-escaped" }),
        },
        now,
      ),
      JSON.stringify({
        provider_extension: {
          payload: { type: "function_call_output", call_id: "unrelated" },
        },
        type: "response_item",
        timestamp: now,
        payload: {
          output: JSON.stringify({ agent_id: "child-legacy" }),
          context: "x".repeat(5000),
          call_id: calls[1],
          type: "function_call_output",
        },
      }),
    ];
    await writeRollout(sessionsDir, parent, records);
    const reader = new CodexSessionReader({
      sessionsDir,
      projectPath: PROJECT_PATH,
    });
    try {
      expect(await reader.getAgentMappings(parent)).toEqual([
        { toolUseId: calls[0], agentId: "child-escaped" },
        { toolUseId: calls[1], agentId: "child-legacy" },
      ]);
    } finally {
      await reader.close();
    }
  });

  it("returns terminated launch anchors when an active parent appends during the lazy read", async () => {
    const now = "2026-11-05T00:00:00.000Z",
      parent = "growing-mappings";
    const path = await writeRollout(sessionsDir, parent, [
      sessionMeta(parent, now),
      line(
        "response_item",
        {
          type: "function_call",
          name: "spawn_agent",
          call_id: "call-grow",
          arguments: "{}",
        },
        now,
      ),
      line(
        "response_item",
        {
          type: "function_call_output",
          call_id: "call-grow",
          output: JSON.stringify({ agent_id: "child-grow" }),
        },
        now,
      ),
      line(
        "event_msg",
        { type: "agent_message", message: "x".repeat(70000) },
        now,
      ),
    ]);
    const read = nodeFs.createReadStream;
    let appended = false;
    const streams = vi
      .spyOn(nodeFs, "createReadStream")
      .mockImplementation((...args) => {
        const stream = read(...args);
        if (String(args[0]) === path) {
          const iterate = stream[Symbol.asyncIterator].bind(stream);
          stream[Symbol.asyncIterator] = async function* () {
            for await (const chunk of iterate()) {
              yield chunk;
              if (!appended) {
                appended = true;
                await appendFile(
                  path,
                  line(
                    "event_msg",
                    { type: "agent_message", message: "concurrent append" },
                    now,
                  ) + "\n",
                );
              }
            }
          };
        }
        return stream;
      });
    syncBuiltinESMExports();
    const reader = new CodexSessionReader({
      sessionsDir,
      projectPath: PROJECT_PATH,
    });
    try {
      expect(await reader.getAgentMappings(parent)).toEqual([
        { toolUseId: "call-grow", agentId: "child-grow" },
      ]);
      expect(appended).toBe(true);
      expect(reader.getAgentMappingCacheStats().sessions).toBe(0);
    } finally {
      streams.mockRestore();
      syncBuiltinESMExports();
      await reader.close();
    }
  });

  it("publishes windowed native v2 launch anchors, keeps appends write-free and survives source loss", async () => {
    const now = "2026-11-05T00:00:00.000Z",
      parentId = "anchor-parent";
    const childMeta = (id: string, parent: string) =>
      sessionMeta(id, now, {
        parent_thread_id: parent,
        source: { subagent: { thread_spawn: { parent_thread_id: parent } } },
      });
    const spawn = (call: string) =>
      line(
        "response_item",
        {
          type: "function_call",
          name: "spawn_agent",
          call_id: call,
          arguments: JSON.stringify({
            task_name: "owned",
            message: "DO_NOT_STORE_DELEGATED_PROMPT",
          }),
        },
        now,
      );
    const started = (call: string, child: string, kind = "started") =>
      line(
        "event_msg",
        {
          type: "item_completed",
          item: {
            type: "SubAgentActivity",
            id: call,
            kind,
            agent_thread_id: child,
            agent_path: "/owned",
            model: null,
            reasoning_effort: null,
          },
        },
        now,
      );
    const parentPath = await writeRollout(sessionsDir, parentId, [
      sessionMeta(parentId, now),
      line(
        "response_item",
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Observe child metadata" }],
        },
        now,
      ),
      line(
        "world_state",
        { full: true, state: { filler: "x".repeat(5 * 1024 * 1024) } },
        now,
      ),
      ...[1, 2, 3].map((i) =>
        line("compacted", { message: `compact ${i}` }, now),
      ),
      spawn("call-one"),
      line(
        "response_item",
        {
          type: "function_call_output",
          call_id: "call-one",
          output: JSON.stringify({ task_name: "owned" }),
        },
        now,
      ),
      started("call-one", "child-one"),
      spawn("copied-call"),
      started("copied-call", "foreign-child"),
      spawn("not-a-start"),
      started("not-a-start", "child-two", "interacted"),
    ]);
    await writeRollout(sessionsDir, "child-one", [
      childMeta("child-one", parentId),
    ]);
    await writeRollout(sessionsDir, "child-two", [
      childMeta("child-two", parentId),
    ]);
    await writeRollout(sessionsDir, "foreign-child", [
      childMeta("foreign-child", "other-parent"),
    ]);
    const dataDir = await mkdtemp(join(tmpdir(), "codex-anchor-sql-"));
    const reader = new CodexSessionReader({
      sessionsDir,
      projectPath: PROJECT_PATH,
    });
    const otherRoot = join(dataDir, "other-native");
    await writeRollout(otherRoot, parentId, [
      sessionMeta(parentId, now),
      spawn("wrong-root-call"),
      started("wrong-root-call", "child-one"),
    ]);
    const otherReader = new CodexSessionReader({
      sessionsDir: otherRoot,
      projectPath: PROJECT_PATH,
    });
    const merged = new MergedSessionReader([
      otherReader,
      new MergedSessionReader([reader]),
    ]);
    let restartedReader: CodexSessionReader | undefined;
    let db = new DiscoverySqliteService({
      dataDir,
      probeNetworkFilesystem: () => undefined,
    });
    const errors: unknown[] = [];
    let commits = 0,
      committed: () => void = () => {};
    let service = new ProviderChildRelationshipService(
      db.getDatabase(),
      "local",
      () => {
        commits++;
        committed();
      },
      (e) => errors.push(e),
    );
    try {
      const parent = nativeSessionRef(
        "codex",
        await realpath(sessionsDir),
        parseNativeSessionId(parentId),
      );
      assert(merged.getProviderChildSource);
      const source = merged.getProviderChildSource(parent);
      assert(source?.onMetadataAvailable);
      let notices = 0;
      const handover = source.onMetadataAvailable;
      source.onMetadataAvailable = (listener) =>
        handover(() => {
          notices++;
          listener();
        });
      let validated: (() => void) | undefined;
      const current = source.isCurrent;
      source.isCurrent = async (version) => {
        const result = await current(version);
        const done = validated;
        validated = undefined;
        // This scenario has one synchronous SQL batch after validation. Join
        // the next event-loop turn rather than relying on a fixed sleep.
        if (done) setImmediate(done);
        return result;
      };
      const initial = new Promise<void>((r) => {
        committed = r;
      });
      service.demand(parent, { sessionId: "public-parent" }, source);
      await initial;
      expect(service.accepted(parent, "public-parent")).toHaveLength(2);
      expect(
        service.accepted(parent, "public-parent")!.every((c) => !c.toolUseId),
      ).toBe(true);
      expect(reader.getAgentMappingCacheStats().sessions).toBe(0);
      await otherReader.getAgentMappings(parentId);
      expect(notices).toBe(0);
      // A bounded detail window supplies positive launch metadata without
      // certifying whole-file absence or requiring another explicit demand.
      const summary = await reader.getSessionSummary(
        parentId,
        encodeProjectId(PROJECT_PATH),
      );
      expect(summary).not.toBeNull();
      const enriched = new Promise<void>((r) => {
        committed = r;
      });
      const window = await reader.getSession(
        parentId,
        encodeProjectId(PROJECT_PATH),
        undefined,
        { tailCompactions: 2, summaryHint: summary! },
      );
      expect(window?.readWindow).toBeDefined();
      await enriched;
      expect(service.accepted(parent, "public-parent")).toContainEqual(
        expect.objectContaining({ id: "child-one", toolUseId: "call-one" }),
      );
      expect(
        service
          .accepted(parent, "public-parent")!
          .some((c) => c.id === "foreign-child"),
      ).toBe(false);
      const beforeActivity = commits,
        beforeNotices = notices;
      const revisions = () => {
        const q = db
          .getDatabase()
          .prepare(
            "SELECT source_key, revision FROM session_relationship_checkpoints WHERE producer = ? ORDER BY source_key",
          );
        try {
          return new Map(
            q
              .all<{ source_key: string; revision: number }>(
                "provider-child/codex",
              )
              .map((r) => [
                JSON.parse(r.source_key).at(-1) as string,
                r.revision,
              ]),
          );
        } finally {
          q.finalize();
        }
      };
      const beforeRevisions = revisions();
      await appendFile(
        parentPath,
        line(
          "event_msg",
          { type: "agent_message", message: "ordinary activity" },
          now,
        ) + "\n",
      );
      await reader.getAgentMappings(parentId);
      expect(notices).toBe(beforeNotices);
      expect(commits).toBe(beforeActivity);
      // A syntactically valid but unterminated start record is not accepted yet.
      await appendFile(
        parentPath,
        spawn("call-two") + "\n" + started("call-two", "child-two"),
      );
      expect(await reader.getAgentMappings(parentId)).not.toContainEqual(
        expect.objectContaining({ toolUseId: "call-two" }),
      );
      expect(notices).toBe(beforeNotices);
      expect(commits).toBe(beforeActivity);
      const complete = new Promise<void>((r) => {
        validated = r;
      });
      await appendFile(parentPath, "\n");
      await reader.getAgentMappings(parentId);
      await complete;
      expect(service.accepted(parent, "public-parent")).toContainEqual(
        expect.objectContaining({ id: "child-two", toolUseId: "call-two" }),
      );
      expect(commits).toBe(beforeActivity + 1);
      expect(revisions().get("child-one")).toBe(
        beforeRevisions.get("child-one"),
      );
      expect(revisions().get("child-two")).toBe(
        beforeRevisions.get("child-two")! + 1,
      );
      const query = db
        .getDatabase()
        .prepare("SELECT metadata FROM session_relationship_evidence");
      try {
        expect(JSON.stringify(query.all())).not.toContain(
          "DO_NOT_STORE_DELEGATED_PROMPT",
        );
      } finally {
        query.finalize();
      }
      await service.close();
      await merged.close();
      restartedReader = new CodexSessionReader({
        sessionsDir,
        projectPath: PROJECT_PATH,
      });
      service = new ProviderChildRelationshipService(
        db.getDatabase(),
        "local",
        () => {
          commits++;
        },
        (e) => errors.push(e),
      );
      const restarted = restartedReader.getProviderChildSource(parent)!;
      let historicalReads = 0;
      const observeRestarted = restarted.observe;
      restarted.observe = (signal, previous) =>
        observeRestarted(
          signal,
          previous
            ? (child) => {
                historicalReads++;
                return previous(child);
              }
            : undefined,
        );
      const valid = restarted.isCurrent;
      const joined = new Promise<void>((resolve) => {
        restarted.isCurrent = async (version) => {
          const result = await valid(version);
          setImmediate(resolve);
          return result;
        };
      });
      const changes = db.getDatabase().prepare("SELECT total_changes() AS n");
      const beforeRestart = changes.get<{ n: number }>()!.n;
      service.demand(parent, { sessionId: "public-parent" }, restarted);
      await joined;
      expect(historicalReads).toBe(2);
      expect(changes.get<{ n: number }>()!.n).toBe(beforeRestart);
      const revalidated = new Promise<void>((resolve) => {
        restarted.isCurrent = async (version) => {
          const result = await valid(version);
          setImmediate(resolve);
          return result;
        };
      });
      restartedReader.invalidateCache();
      service.invalidate(parent);
      await revalidated;
      expect(historicalReads).toBe(2);
      expect(changes.get<{ n: number }>()!.n).toBe(beforeRestart);
      changes.finalize();
      expect(commits).toBe(beforeActivity + 1);
      await service.close();
      await restartedReader.close();
      db.close();
      await rm(sessionsDir, { recursive: true });
      db = new DiscoverySqliteService({
        dataDir,
        probeNetworkFilesystem: () => undefined,
      });
      service = new ProviderChildRelationshipService(
        db.getDatabase(),
        "local",
        () => {},
      );
      expect(
        service
          .accepted(parent, "public-parent")!
          .map((c) => [c.id, c.toolUseId])
          .sort(),
      ).toEqual([
        ["child-one", "call-one"],
        ["child-two", "call-two"],
      ]);
      expect(await reader.getAgentMappings(parentId)).toEqual([]);
      expect(errors).toEqual([]);
    } finally {
      await service.close();
      await merged.close();
      await restartedReader?.close();
      db.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("overlays native activity without SQL commits/events for unchanged child structure", async () => {
    const now = "2026-11-04T00:00:00.000Z";
    await writeRollout(sessionsDir, "bd97b7b1-7d0e-41aa-9c70-340a581dcdb1", [
      sessionMeta("bd97b7b1-7d0e-41aa-9c70-340a581dcdb1", now),
    ]);
    const path = await writeRollout(
      sessionsDir,
      "823e2da4-5fc7-405b-a5be-ddd3eea35ab3",
      [
        sessionMeta("823e2da4-5fc7-405b-a5be-ddd3eea35ab3", now, {
          parent_thread_id: "bd97b7b1-7d0e-41aa-9c70-340a581dcdb1",
          agent_type: "legacy-reviewer",
          source: {
            subagent: {
              thread_spawn: {
                parent_thread_id: "bd97b7b1-7d0e-41aa-9c70-340a581dcdb1",
              },
            },
          },
        }),
      ],
    );
    const reader = new CodexSessionReader({
      sessionsDir,
      projectPath: PROJECT_PATH,
    });
    const db = new DiscoverySqliteService({
      dataDir: join(sessionsDir, "ya"),
      probeNetworkFilesystem: () => undefined,
    });
    let committed!: () => void;
    const firstCommit = new Promise<void>((resolve) => {
      committed = resolve;
    });
    let commits = 0;
    const service = new ProviderChildRelationshipService(
      db.getDatabase(),
      "local",
      () => {
        commits++;
        committed();
      },
    );
    const events = new EventBus();
    using _observation = {
      [Symbol.dispose]: observeCodexRolloutTree({
        sessionsDir,
        eventBus: events,
        epoch: () => 1,
      }),
    };
    const unsubscribe = events.subscribe((event) => {
      if (event.type === "file-change") service.notifyNativeFileChange(event);
    });
    try {
      const parent = nativeSessionRef(
        "codex",
        await realpath(sessionsDir),
        parseNativeSessionId("bd97b7b1-7d0e-41aa-9c70-340a581dcdb1"),
      );
      const source = reader.getProviderChildSource(parent)!;
      let observed!: () => void;
      const observe = source.observe;
      source.observe = async (signal) => {
        const value = await observe(signal);
        observed?.();
        return value;
      };
      service.demand(parent, { sessionId: "public-parent" }, source);
      await firstCommit;
      const original = service.accepted(parent, "public-parent")!;
      expect(original[0]?.agentType).toBe("legacy-reviewer");
      for (let i = 1; i <= 3; i++) {
        const next = new Promise<void>((resolve) => {
          observed = resolve;
        });
        await appendFile(
          path,
          line(
            "event_msg",
            { type: "agent_message", message: "Ordinary child activity" },
            now,
          ) + "\n",
        );
        await utimes(path, new Date(), new Date(Date.now() + i * 1000));
        events.emit({
          type: "file-change",
          provider: "codex",
          path,
          relativePath: path,
          changeType: "modify",
          timestamp: now,
          fileType: "session",
        });
        await next;
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      expect(commits).toBe(1);
      expect(service.accepted(parent, "public-parent")).toEqual(
        source.overlayActivity!(original),
      );
      expect(source.overlayActivity!(original)[0]!.updatedAt).not.toBe(
        original[0]!.updatedAt,
      );
      await reader.close();
      expect(service.hasSource(parent)).toBe(false);
      expect(service.accepted(parent, "public-parent")).toEqual(original);
    } finally {
      unsubscribe();
      await service.close();
      db.close();
      await reader.close();
    }
  });

  it("replaces a stored nickname title once the native task name is read", async () => {
    const now = "2026-12-23T00:00:00.000Z";
    await writeRollout(sessionsDir, "named-parent", [
      sessionMeta("named-parent", now),
    ]);
    await writeRollout(sessionsDir, "named-child", [
      sessionMeta("named-child", now, {
        source: {
          subagent: {
            thread_spawn: {
              parent_thread_id: "named-parent",
              agent_path: "/root/probe_silent",
              agent_nickname: "Parfit",
            },
          },
        },
      }),
    ]);
    const db = new DiscoverySqliteService({
      dataDir: join(sessionsDir, "ya"),
      probeNetworkFilesystem: () => undefined,
    });
    const parent = nativeSessionRef(
      "codex",
      await realpath(sessionsDir),
      parseNativeSessionId("named-parent"),
    );
    const storedTitle = async (title: string, before = false) => {
      const reader = new CodexSessionReader({
        sessionsDir,
        projectPath: PROJECT_PATH,
      });
      const source = reader.getProviderChildSource(parent)!;
      if (before) {
        // What a YA that titled children by nickname stored: the title is
        // part of both versions.
        const { observe } = source;
        source.isCurrent = async () => true;
        source.observe = async (signal) => {
          const observation = await observe(signal);
          return {
            ...observation,
            version: "before-task-names",
            children: observation.children.map((child) => ({
              ...child,
              version: "before-task-names",
              summary: { ...child.summary, title: "Parfit" },
            })),
          };
        };
      }
      const service = new ProviderChildRelationshipService(
        db.getDatabase(),
        "local",
        () => {},
      );
      try {
        service.demand(parent, { sessionId: "public-parent" }, source);
        await vi.waitFor(
          () =>
            expect(service.accepted(parent, "public-parent")).toMatchObject([
              { id: "named-child", title },
            ]),
          { interval: 5 },
        );
      } finally {
        await service.close();
        await reader.close();
      }
    };
    try {
      await storedTitle("Parfit", true);
      await storedTitle("probe_silent");
    } finally {
      db.close();
    }
  });

  it("keeps review/internal delegates outside the qualified thread-spawn navigation source", async () => {
    const now = "2026-11-04T00:00:00.000Z";
    await writeRollout(sessionsDir, "delegate-parent", [
      sessionMeta("delegate-parent", now),
    ]);
    await writeRollout(sessionsDir, "review-delegate", [
      sessionMeta("review-delegate", now, {
        parent_thread_id: "delegate-parent",
        source: { subagent: "review" },
      }),
    ]);
    await writeRollout(sessionsDir, "guardian-delegate", [
      sessionMeta("guardian-delegate", now, {
        parent_thread_id: "delegate-parent",
        source: { internal: "guardian" },
      }),
    ]);
    await writeRollout(sessionsDir, "spawn-delegate", [
      sessionMeta("spawn-delegate", now, {
        parent_thread_id: "delegate-parent",
        source: {
          subagent: {
            thread_spawn: {
              parent_thread_id: "delegate-parent",
              agent_type: "legacy-spawn-role",
            },
          },
        },
      }),
    ]);
    const reader = new CodexSessionReader({
      sessionsDir,
      projectPath: PROJECT_PATH,
    });
    try {
      const parent = nativeSessionRef(
        "codex",
        await realpath(sessionsDir),
        parseNativeSessionId("delegate-parent"),
      );
      const observation = await reader
        .getProviderChildSource(parent)!
        .observe(new AbortController().signal);
      expect(observation.children.map((child) => child.summary)).toMatchObject([
        { id: "spawn-delegate", agentType: "legacy-spawn-role" },
      ]);
    } finally {
      await reader.close();
    }
  });

  it("maps spawn_agent calls to child rollout sessions", async () => {
    const now = "2026-06-25T12:00:00.000Z";
    const parentId = "parent-thread";
    const childId = "child-thread";
    const callId = "call-spawn-1";

    await writeRollout(sessionsDir, parentId, [
      sessionMeta(parentId, now),
      line(
        "response_item",
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Use a subagent" }],
        },
        now,
      ),
      line(
        "response_item",
        {
          type: "function_call",
          name: "spawn_agent",
          call_id: callId,
          arguments: JSON.stringify({
            role: "reviewer",
            prompt: "Inspect the implementation",
          }),
        },
        now,
      ),
      line(
        "response_item",
        {
          type: "function_call_output",
          call_id: callId,
          output: JSON.stringify({ agent_id: childId, nickname: "Parfit" }),
        },
        now,
      ),
    ]);

    await writeRollout(sessionsDir, childId, [
      sessionMeta(childId, now, {
        parent_thread_id: parentId,
        session_id: parentId,
        source: {
          subagent: {
            thread_spawn: {
              parent_thread_id: parentId,
              agent_role: "reviewer",
            },
          },
        },
        agent_nickname: "Parfit",
        agent_role: "reviewer",
        multi_agent_version: "v2",
      }),
      line(
        "event_msg",
        {
          type: "task_started",
          turn_id: "turn-child",
          model_context_window: 200000,
          collaboration_mode_kind: "subagent",
        },
        now,
      ),
      line(
        "response_item",
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Child result" }],
        },
        now,
      ),
      line(
        "event_msg",
        {
          type: "task_complete",
          turn_id: "turn-child",
          last_agent_message: "Child result",
        },
        now,
      ),
    ]);

    const projectId = encodeProjectId(PROJECT_PATH) as UrlProjectId;
    const reader = new CodexSessionReader({
      sessionsDir,
      projectPath: PROJECT_PATH,
    });

    const summaries = await reader.listSessions(projectId);
    expect(summaries.map((summary) => summary.id)).toEqual([parentId]);

    expect(reader.getAgentMappingCacheStats()).toEqual({
      sessions: 0,
      mappings: 0,
    });
    await expect(
      reader.getSession(parentId, projectId),
    ).resolves.not.toBeNull();
    expect(reader.getAgentMappingCacheStats()).toEqual({
      sessions: 1,
      mappings: 1,
    });

    await expect(reader.getAgentMappings(parentId)).resolves.toEqual([
      { toolUseId: callId, agentId: childId },
    ]);
    const coldReader = new CodexSessionReader({
      sessionsDir,
      projectPath: PROJECT_PATH,
    });
    await expect(coldReader.getAgentMappings(parentId)).resolves.toEqual([
      { toolUseId: callId, agentId: childId },
    ]);
    expect(coldReader.getAgentMappingCacheStats()).toEqual({
      sessions: 1,
      mappings: 1,
    });
    await expect(
      reader.listProviderChildSessions(parentId),
    ).resolves.toMatchObject([
      {
        id: childId,
        parentSessionId: parentId,
        title: "Parfit",
        agentType: "reviewer",
        toolUseId: callId,
      },
    ]);

    const agentSession = await reader.getAgentSession(childId);
    expect(agentSession?.status).toBe("completed");
    expect(agentSession?.messages).toHaveLength(2);
    expect(agentSession?.messages[0]).toMatchObject({
      type: "assistant",
      isSubagent: true,
    });
    expect(agentSession?.messages[0]?.message?.content).toEqual([
      { type: "text", text: "Child result" },
    ]);
    expect(agentSession?.messages[1]).toMatchObject({
      type: "system",
      subtype: "turn_complete",
      codexTurnId: "turn-child",
      isSubagent: true,
    });
  });

  it("opens a child only through a session it descends from", async () => {
    const now = "2026-12-23T12:00:00.000Z";
    const spawned = (parent: string, extra = {}) => ({
      parent_thread_id: parent,
      source: { subagent: { thread_spawn: { parent_thread_id: parent } } },
      ...extra,
    });
    const launch = (id: string) =>
      [
        { type: "function_call", name: "spawn_agent", arguments: "{}" },
        {
          type: "function_call_output",
          output: JSON.stringify({ agent_id: id }),
        },
      ]
        .map((item) =>
          line("response_item", { ...item, call_id: `call-${id}` }, now),
        )
        .join("\n");
    const foreign = { cwd: "/test/foreign" };
    for (const [id, extra, lines] of [
      ["parent", {}, [launch("child"), launch("foreign-child")]],
      ["child", spawned("parent"), []],
      ["grandchild", spawned("child"), []],
      // A fork's copied history launched the original parent's child.
      ["fork", { forked_from_id: "parent" }, [launch("child")]],
      ["unrelated", {}, []],
      ["foreign-parent", foreign, []],
      ["foreign-child", spawned("foreign-parent", foreign), []],
      ["stray", spawned("parent", foreign), []],
      // Moved to another project, where a later turn started its child.
      ["moved", {}, [line("turn_context", foreign, now)]],
      ["moved-child", spawned("moved", foreign), []],
      // An unmarked copy of the moved session's turns, which ran elsewhere.
      [
        "copy",
        { forked_from_id: "moved" },
        [line("turn_context", foreign, now), launch("moved-child")],
      ],
    ] as const) {
      await writeRollout(sessionsDir, id, [
        sessionMeta(id, now, extra),
        ...lines,
      ]);
    }
    const reader = new CodexSessionReader({
      sessionsDir,
      projectPath: PROJECT_PATH,
    });
    try {
      for (const [child, parent] of [
        ["child", "parent"],
        ["grandchild", "parent"],
        ["grandchild", "child"],
        ["child", "fork"],
        ["moved-child", "moved"],
      ] as const) {
        expect(
          await reader.getAgentSession(child, parent),
          `${child} of ${parent}`,
        ).not.toBeNull();
      }
      for (const [child, parent] of [
        ["child", "unrelated"],
        ["parent", "child"],
        ["unrelated", "parent"],
        ["foreign-parent", "parent"],
        // Named by the parent's transcript, but another project's.
        ["foreign-child", "parent"],
        // Its header names the parent, but it ran in another project.
        ["stray", "parent"],
        ["moved-child", "copy"],
        ["child", "missing"],
      ] as const) {
        expect(
          await reader.getAgentSession(child, parent),
          `${child} of ${parent}`,
        ).toBeNull();
      }
    } finally {
      await reader.close();
    }
  });

  it("shows a forked child under its task name without its parent's history", async () => {
    const now = "2026-12-23T12:00:00.000Z";
    const parentId = "019b4b00-0001-7000-8000-000000000000";
    const parentTurn = "019b4b00-0002-7000-8000-000000000000";
    const childId = "019b4b00-0003-7000-8000-000000000000";
    const childTurn = "019b4b00-0004-7000-8000-000000000000";
    const text = (value: string) => ({
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: value }],
    });
    const inherited: Array<[string, object]> = [
      ["event_msg", { type: "task_started", turn_id: parentTurn }],
      ["response_item", text("Parent text")],
      [
        "event_msg",
        { type: "turn_aborted", turn_id: parentTurn, reason: "interrupted" },
      ],
    ];
    const spawn = {
      parent_thread_id: parentId,
      depth: 1,
      agent_path: "/root/probe_silent",
      agent_nickname: "Parfit",
      agent_role: "reviewer",
    };
    const header = (id: string, extra: object = {}) =>
      JSON.parse(sessionMeta(id, now, { ...extra })) as { payload: object };
    const numbered = (records: Array<[string, object]>) =>
      records.map(([type, payload], ordinal) =>
        JSON.stringify({ type, timestamp: now, ordinal, payload }),
      );
    await writeRollout(
      sessionsDir,
      parentId,
      numbered([["session_meta", header(parentId).payload], ...inherited]),
    );
    const beginning: Array<[string, object]> = [
      [
        "session_meta",
        header(childId, {
          parent_thread_id: parentId,
          forked_from_id: parentId,
          source: { subagent: { thread_spawn: spawn } },
          subagent_history_start_ordinal: 5,
        }).payload,
      ],
      ["session_meta", header(parentId).payload],
      ...inherited,
      ["event_msg", { type: "task_started", turn_id: childTurn }],
      ["response_item", text("Child text")],
    ];
    const file = await writeRollout(sessionsDir, childId, numbered(beginning));
    const reader = new CodexSessionReader({
      sessionsDir,
      projectPath: PROJECT_PATH,
    });
    try {
      expect(await reader.listProviderChildSessions(parentId)).toMatchObject([
        { id: childId, title: "probe_silent", agentType: "reviewer" },
      ]);
      const running = await reader.getAgentSession(childId);
      expect(running).toMatchObject({
        status: "running",
        description: "probe_silent",
        agentType: "reviewer",
        spawnDepth: 1,
      });
      expect(JSON.stringify(running)).toContain("Child text");
      expect(JSON.stringify(running)).not.toContain("Parent text");

      await appendFile(
        file,
        `${JSON.stringify({
          type: "event_msg",
          timestamp: now,
          ordinal: beginning.length,
          payload: { type: "task_complete", turn_id: childTurn },
        })}\n`,
      );
      expect((await reader.getAgentSession(childId))?.status).toBe("completed");
    } finally {
      await reader.close();
    }
  });

  it.each(["item_completed", "sub_agent_activity"] as const)(
    "accepts only correlated %s v2 starts across a partial append",
    async (envelope) => {
      const now = "2026-11-04T12:00:00.000Z";
      const parentId = "parent-v2",
        callId = "spawn-v2",
        childId = "child-v2";
      for (const id of [childId, "not-created", "not-correlated"])
        await writeRollout(sessionsDir, id, [
          sessionMeta(id, now, { parent_thread_id: parentId }),
        ]);
      const file = await writeRollout(sessionsDir, parentId, [
        sessionMeta(parentId, now),
        line(
          "response_item",
          {
            type: "function_call",
            name: "spawn_agent",
            namespace: "collaboration",
            call_id: callId,
            arguments: JSON.stringify({
              task_name: "child",
              message: "Inspect v2 work",
            }),
          },
          now,
        ),
        line(
          "response_item",
          {
            type: "function_call_output",
            call_id: callId,
            output: '{"task_name":"/root/child"}',
          },
          now,
        ),
      ]);
      const activity = (
        kind: string,
        id: string,
        child: string,
        format = envelope,
      ) =>
        line(
          "event_msg",
          format === "item_completed"
            ? {
                type: format,
                item: {
                  type: "SubAgentActivity",
                  kind,
                  id,
                  agent_thread_id: child,
                },
              }
            : {
                type: format,
                kind,
                event_id: id,
                agent_thread_id: child,
                agent_path: "/root/child",
              },
          now,
        );
      const reader = new CodexSessionReader({
        sessionsDir,
        projectPath: PROJECT_PATH,
      });
      try {
        expect(await reader.getAgentMappings(parentId)).toEqual([]);
        await appendFile(
          file,
          activity("interacted", callId, "not-created") +
            "\n" +
            activity("started", "unrelated-call", "not-correlated") +
            "\n",
        );
        const started = activity("started", callId, childId);
        const split = Math.floor(started.length / 2);
        await appendFile(file, started.slice(0, split));
        expect(await reader.getAgentMappings(parentId)).toEqual([]);
        await appendFile(file, started.slice(split) + "\n");
        expect(await reader.getAgentMappings(parentId)).toEqual([
          { agentId: childId, toolUseId: callId },
        ]);
        expect(
          (await reader.listProviderChildSessions(parentId)).find(
            (c) => c.id === childId,
          ),
        ).toMatchObject({
          id: childId,
          parentSessionId: parentId,
          toolUseId: callId,
        });
        await appendFile(
          file,
          activity(
            "started",
            callId,
            childId,
            envelope === "item_completed"
              ? "sub_agent_activity"
              : "item_completed",
          ) +
            "\n" +
            JSON.stringify({ type: "event_msg", marker: "SubAgentActivity" }) +
            "\n",
        );
        expect(await reader.getAgentMappings(parentId)).toHaveLength(1);
      } finally {
        await reader.close();
      }
    },
  );

  it.each(["v1", "v2"])(
    "does not attribute fork-copied %s launches to the fork",
    async (version) => {
      const now = "2026-11-04T12:00:00.000Z";
      const parent = "original",
        fork = "copied-fork",
        child = "original-child",
        ownChild = "fork-child",
        nested = "native-fork",
        grandchild = "native-grandchild";
      const spawn = (id: string, call: string) => [
        line(
          "response_item",
          {
            type: "function_call",
            name: "spawn_agent",
            call_id: call,
            arguments: '{"message":"Inspect work"}',
          },
          now,
        ),
        version === "v1"
          ? line(
              "response_item",
              {
                type: "function_call_output",
                call_id: call,
                output: JSON.stringify({ agent_id: id }),
              },
              now,
            )
          : line(
              "event_msg",
              {
                type: "sub_agent_activity",
                event_id: call,
                kind: "started",
                agent_thread_id: id,
                agent_path: "/root/child",
              },
              now,
            ),
      ];
      await writeRollout(sessionsDir, child, [
        sessionMeta(child, now, { parent_thread_id: parent }),
      ]);
      await writeRollout(sessionsDir, ownChild, [
        sessionMeta(ownChild, now, {
          source: { subagent: { thread_spawn: { parent_thread_id: fork } } },
        }),
      ]);
      await writeRollout(sessionsDir, parent, [
        sessionMeta(parent, now),
        ...spawn(child, "inherited"),
      ]);
      await writeRollout(sessionsDir, fork, [
        sessionMeta(fork, now, {
          forked_from_id: parent,
          history_mode: "legacy",
        }),
        ...spawn(child, "inherited"),
        ...spawn(ownChild, "own"),
      ]);
      await writeRollout(sessionsDir, grandchild, [
        sessionMeta(grandchild, now, { parent_thread_id: nested }),
      ]);
      await writeRollout(sessionsDir, nested, [
        sessionMeta(nested, now, {
          parent_thread_id: parent,
          forked_from_id: parent,
          history_mode: "legacy",
        }),
        ...spawn(child, "inherited"),
        ...spawn(grandchild, "nested-own"),
      ]);
      const reader = new CodexSessionReader({
        sessionsDir,
        projectPath: PROJECT_PATH,
      });
      try {
        expect(
          (await reader.listProviderChildSessions(nested)).map((c) => c.id),
        ).toEqual([grandchild]);
        expect(
          (await reader.listProviderChildSessions(parent))
            .map((c) => c.id)
            .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
        ).toEqual([child, nested].sort());
        expect(
          (await reader.listProviderChildSessions(fork)).map((c) => c.id),
        ).toEqual([ownChild]);
      } finally {
        await reader.close();
      }
    },
  );

  it("keeps a proven raw child view when unrelated streaming invalidates both fresh attempts", async () => {
    const now = "2026-11-05T00:00:00Z";
    const events = new EventBus();
    using _observation = {
      [Symbol.dispose]: observeCodexRolloutTree({
        sessionsDir,
        eventBus: events,
        epoch: () => 1,
      }),
    };
    await writeRollout(sessionsDir, "parent-churn", [
      sessionMeta("parent-churn", now),
    ]);
    await writeRollout(sessionsDir, "proven-child", [
      sessionMeta("proven-child", now, { parent_thread_id: "parent-churn" }),
    ]);
    const unrelated = await writeRollout(sessionsDir, "unrelated", [
      sessionMeta("unrelated", now),
    ]);
    const reader = new CodexSessionReader({
      sessionsDir,
      projectPath: PROJECT_PATH,
    });
    const sourceFactory = reader.getProviderChildSource.bind(reader);
    let invalidations = 0;
    vi.spyOn(reader, "getProviderChildSource").mockImplementation((parent) => {
      const source = sourceFactory(parent)!;
      const validate = source.isCurrent;
      source.isCurrent = async (version) => {
        invalidations++;
        events.emit({
          type: "file-change",
          provider: "codex",
          path: unrelated,
          relativePath: unrelated,
          nativeStorageScope: sessionsDir,
          changeType: "modify",
          timestamp: now,
          fileType: "session",
        });
        return validate(version);
      };
      return source;
    });
    try {
      expect(
        await reader.listProviderChildSessions("parent-churn"),
      ).toMatchObject([{ id: "proven-child" }]);
      expect(invalidations).toBe(2);
      expect(
        reader.listAcceptedProviderChildSessions("parent-churn"),
      ).toBeUndefined();
      vi.restoreAllMocks();
      vi.spyOn(reader, "getProviderChildSource").mockImplementation(
        (parent) => {
          const source = sourceFactory(parent)!;
          source.observe = async () => {
            throw new Error("Native source disappeared");
          };
          return source;
        },
      );
      expect(
        await reader.listProviderChildSessions("parent-churn"),
      ).toMatchObject([{ id: "proven-child" }]);
      await reader.close();
      expect(await reader.listProviderChildSessions("parent-churn")).toEqual(
        [],
      );
    } finally {
      vi.restoreAllMocks();
      await reader.close();
    }
  });

  it("shares header discovery across readers without opening parent bodies and preserves children after parent rewrites", async () => {
    const events = new EventBus();
    using _observation = {
      [Symbol.dispose]: observeCodexRolloutTree({
        sessionsDir,
        eventBus: events,
        epoch: () => 1,
      }),
    };
    const now = "2026-11-05T00:00:00.000Z";
    const parentId = "metadata-parent";
    const parentPath = await writeRollout(sessionsDir, parentId, [
      sessionMeta(parentId, now),
      "x".repeat(8 * 1024 * 1024),
    ]);
    await writeRollout(sessionsDir, "child-1", [
      sessionMeta("child-1", now, { parent_thread_id: parentId }),
    ]);
    const streams = vi.spyOn(nodeFs, "createReadStream");
    syncBuiltinESMExports();
    const readers = Array.from(
      { length: 20 },
      () => new CodexSessionReader({ sessionsDir, projectPath: PROJECT_PATH }),
    );
    try {
      const children = await Promise.all(
        readers.map((r) => r.listProviderChildSessions(parentId)),
      );
      expect(
        children.every((c) => c.length === 1 && c[0]!.id === "child-1"),
      ).toBe(true);
      expect(streams).not.toHaveBeenCalled();
      for (const r of readers) {
        expect(r.getEntryCacheStats().sessions).toBe(0);
        expect(r.getAgentMappingCacheStats().sessions).toBe(0);
      }
      const reader = readers[0]!;
      const late = await writeRollout(sessionsDir, "child-2", [
        sessionMeta("child-2", now, { parent_thread_id: parentId }),
      ]);
      events.emit({
        type: "file-change",
        provider: "codex",
        path: late,
        relativePath: late,
        nativeStorageScope: sessionsDir,
        changeType: "create",
        timestamp: now,
        fileType: "session",
      });
      expect(
        (await reader.listProviderChildSessions(parentId))
          .map((c) => c.id)
          .sort(),
      ).toEqual(["child-1", "child-2"]);
      await writeFile(parentPath, sessionMeta(parentId, now) + "\n");
      events.emit({
        type: "file-change",
        provider: "codex",
        path: parentPath,
        relativePath: parentPath,
        nativeStorageScope: sessionsDir,
        changeType: "modify",
        timestamp: now,
        fileType: "session",
      });
      expect(
        (await reader.listProviderChildSessions(parentId))
          .map((c) => c.id)
          .sort(),
      ).toEqual(["child-1", "child-2"]);
      expect(streams).not.toHaveBeenCalled();
      const foreign = new CodexSessionReader({
        sessionsDir,
        projectPath: "/other/project",
      });
      readers.push(foreign);
      expect(await foreign.listProviderChildSessions(parentId)).toEqual([]);
      expect(
        foreign.listAcceptedProviderChildSessions(parentId),
      ).toBeUndefined();
      // A bound identity remains authoritative through a working-directory
      // change; the reader's raw discovery filter is not a grant decision.
      const bound = nativeSessionRef(
        "codex",
        await realpath(sessionsDir),
        parseNativeSessionId(parentId),
      );
      const boundSource = foreign.getProviderChildSource(bound)!;
      try {
        const observed = await boundSource.observe(
          new AbortController().signal,
        );
        expect(observed.children.map((c) => c.native.id).sort()).toEqual([
          "child-1",
          "child-2",
        ]);
        expect(await boundSource.isCurrent(observed.version)).toBe(true);
      } finally {
        boundSource.releaseObservation?.();
      }
    } finally {
      streams.mockRestore();
      syncBuiltinESMExports();
      await Promise.all(readers.map((r) => r.close()));
    }
  });

  it("reads accepted headers without starting work and requires explicit freshness after expiry", async () => {
    const now = "2026-06-25T12:00:00.000Z";
    const parentId = "accepted-parent";
    const childId = "accepted-child";
    const callId = "call-accepted";
    await writeRollout(sessionsDir, parentId, [
      sessionMeta(parentId, now),
      line(
        "response_item",
        {
          type: "function_call",
          name: "spawn_agent",
          call_id: callId,
          arguments: JSON.stringify({ prompt: "Inspect accepted state" }),
        },
        now,
      ),
      line(
        "response_item",
        {
          type: "function_call_output",
          call_id: callId,
          output: JSON.stringify({ agent_id: childId }),
        },
        now,
      ),
    ]);
    await writeRollout(sessionsDir, childId, [
      sessionMeta(childId, now, {
        parent_thread_id: parentId,
        source: { subagent: { thread_spawn: { parent_thread_id: parentId } } },
      }),
    ]);
    const reader = new CodexSessionReader({
      sessionsDir,
      projectPath: PROJECT_PATH,
    });

    const currentTime = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(currentTime);
    try {
      expect(
        reader.listAcceptedProviderChildSessions(parentId),
      ).toBeUndefined();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(reader.getLastScanMetrics()).toBeNull();
      await expect(
        reader.listProviderChildSessions(parentId),
      ).resolves.toHaveLength(1);
      expect(reader.listAcceptedProviderChildSessions(parentId)).toEqual([
        expect.objectContaining({ id: childId, parentSessionId: parentId }),
      ]);
      clock.mockReturnValue(currentTime + 5_001);
      expect(
        reader.listAcceptedProviderChildSessions(parentId),
      ).toBeUndefined();
    } finally {
      clock.mockRestore();
      await reader.close();
    }
    expect(reader.listAcceptedProviderChildSessions(parentId)).toBeUndefined();
  });

  it("keeps unpublished cold misses distinct from a published empty projection", async () => {
    const now = "2026-06-25T12:00:00.000Z";
    const parentId = "published-empty-parent";
    await writeRollout(sessionsDir, parentId, [sessionMeta(parentId, now)]);
    const reader = new CodexSessionReader({
      sessionsDir,
      projectPath: PROJECT_PATH,
    });

    expect(reader.listAcceptedProviderChildSessions(parentId)).toBeUndefined();
    await expect(reader.listProviderChildSessions(parentId)).resolves.toEqual(
      [],
    );
    expect(reader.listAcceptedProviderChildSessions(parentId)).toEqual([]);
  });

  it("does not expose child rollouts as standalone Codex projects", async () => {
    const now = "2026-06-25T12:00:00.000Z";
    const parentId = "project-parent-thread";
    const childId = "project-child-thread";

    await writeRollout(sessionsDir, parentId, [
      sessionMeta(parentId, now),
      line(
        "response_item",
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Parent session" }],
        },
        now,
      ),
    ]);
    await writeRollout(sessionsDir, childId, [
      sessionMeta(childId, now, {
        parent_thread_id: parentId,
        source: {
          subagent: {
            thread_spawn: {
              parent_thread_id: parentId,
            },
          },
        },
      }),
      line(
        "response_item",
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Child session" }],
        },
        now,
      ),
    ]);

    const scanner = new CodexSessionScanner({ sessionsDir });
    const projects = await scanner.listProjects();

    expect(projects).toHaveLength(1);
    expect(projects[0]).toMatchObject({
      path: PROJECT_PATH,
      sessionCount: 1,
    });
  });
});
