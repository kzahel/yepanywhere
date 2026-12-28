import {
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseNativeSessionId, toUrlProjectId } from "@yep-anywhere/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AntigravityLiveProjection,
  EMPTY_ANTIGRAVITY_LOG,
} from "../../src/sdk/providers/antigravity-live-projection.js";
import { ownAntigravitySession } from "../../src/sdk/providers/antigravity-owners.js";
import type { SDKMessage } from "../../src/sdk/types.js";
import {
  publishUnloggedAntigravityTurnErrors,
  readAntigravityDbErrorSteps,
  readAntigravityLatestStepError,
} from "../../src/sessions/antigravity-db-errors.js";
import { closeAntigravitySummaryReaders } from "../../src/sessions/antigravity-metadata.js";
import { readAntigravityLatestTerminalStatus } from "../../src/sessions/antigravity-runtime-status.js";
import { readAntigravityResumePoint } from "../../src/sessions/antigravity-log-window.js";
import { AntigravitySessionReader } from "../../src/sessions/antigravity-reader.js";
import { ProviderSqliteWorkerHost } from "../../src/storage/provider-sqlite-worker-host.js";
import { loadSqliteDriver } from "../../src/storage/sqlite.js";
import { transcriptMessages } from "./provider-session-fixtures.js";

const CONV_ID = "df6ee16a-b1e3-4ba4-877c-3e632d06eef1";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

function encodeVarint(value: number | bigint): Uint8Array {
  let v = typeof value === "bigint" ? value : BigInt(value);
  const out: number[] = [];
  do {
    let byte = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) byte |= 0x80;
    out.push(byte);
  } while (v > 0n);
  return Uint8Array.from(out);
}

function encodeFieldVarint(field: number, value: number | bigint): Uint8Array {
  return Buffer.concat([encodeVarint((field << 3) | 0), encodeVarint(value)]);
}

function encodeFieldBytes(
  field: number,
  bytes: Uint8Array | string,
): Uint8Array {
  const payload =
    typeof bytes === "string" ? Buffer.from(bytes, "utf8") : bytes;
  return Buffer.concat([
    encodeVarint((field << 3) | 2),
    encodeVarint(payload.byteLength),
    payload,
  ]);
}

function buildErrorStepPayload(opts: {
  stepType?: number;
  status?: number;
  seconds?: number;
  nanos?: number;
  shortMsg?: string;
  fullMsg?: string;
  rawJsonBody?: string;
  altMsg?: string;
  httpCode?: number;
  rpcDetails?: string[];
}): Uint8Array {
  const parts: Uint8Array[] = [];
  if (opts.stepType !== undefined) {
    parts.push(encodeFieldVarint(1, opts.stepType));
  }
  if (opts.status !== undefined) {
    parts.push(encodeFieldVarint(4, opts.status));
  }
  if (opts.seconds !== undefined) {
    const ts = Buffer.concat([
      encodeFieldVarint(1, opts.seconds),
      ...(opts.nanos !== undefined ? [encodeFieldVarint(2, opts.nanos)] : []),
    ]);
    parts.push(encodeFieldBytes(5, encodeFieldBytes(1, ts)));
  }
  const detailParts: Uint8Array[] = [];
  if (opts.shortMsg !== undefined) {
    detailParts.push(encodeFieldBytes(1, opts.shortMsg));
  }
  if (opts.fullMsg !== undefined) {
    detailParts.push(encodeFieldBytes(2, opts.fullMsg));
  }
  if (opts.rawJsonBody !== undefined) {
    detailParts.push(encodeFieldBytes(5, opts.rawJsonBody));
  }
  if (opts.httpCode !== undefined) {
    detailParts.push(encodeFieldVarint(7, opts.httpCode));
  }
  if (opts.altMsg !== undefined) {
    detailParts.push(encodeFieldBytes(9, opts.altMsg));
  }
  for (const rpcDetail of opts.rpcDetails ?? []) {
    detailParts.push(encodeFieldBytes(10, rpcDetail));
  }
  if (detailParts.length > 0) {
    parts.push(
      encodeFieldBytes(24, encodeFieldBytes(3, Buffer.concat(detailParts))),
    );
  }
  return Buffer.concat(parts);
}

async function createConversationFixture(options?: {
  stepCount?: number | null;
  walMode?: boolean;
  keepWal?: boolean;
}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ya-agy-dberr-")));
  const project = join(root, "project");
  const cliDir = join(root, "antigravity-cli");
  const conversationsDir = join(cliDir, "conversations");
  const brainDir = join(cliDir, "brain");
  await mkdir(project, { recursive: true });
  await mkdir(conversationsDir, { recursive: true });
  await mkdir(brainDir, { recursive: true });

  const summariesPath = join(cliDir, "conversation_summaries.db");
  const summariesDb = loadSqliteDriver()!.open(summariesPath);
  summariesDb.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      workspace_uris TEXT NOT NULL,
      agent_name TEXT NOT NULL DEFAULT '',
      parent_conversation_id TEXT NOT NULL DEFAULT '',
      nesting_depth INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'CASCADE_RUN_STATUS_IDLE',
      not_fully_idle NUMERIC NOT NULL DEFAULT 0,
      killed NUMERIC NOT NULL DEFAULT 0,
      last_modified_time DATETIME NOT NULL DEFAULT '2026-12-09 10:43:19+00:00',
      step_count INTEGER
    );
  `);
  const insertSummary = summariesDb.prepare(
    "INSERT INTO conversation_summaries (conversation_id, title, workspace_uris, step_count) VALUES (?, ?, ?, ?)",
  );
  insertSummary.run(
    CONV_ID,
    "Quota session",
    JSON.stringify([pathToFileURL(project).href]),
    options?.stepCount === undefined ? 30 : options.stepCount,
  );
  insertSummary.finalize();
  summariesDb.close();

  const convDbPath = join(conversationsDir, `${CONV_ID}.db`);
  const convDb = loadSqliteDriver()!.open(convDbPath);
  if (options?.walMode !== false) convDb.exec("PRAGMA journal_mode=WAL;");
  convDb.exec(`
    CREATE TABLE steps (
      idx INTEGER PRIMARY KEY,
      step_type INTEGER NOT NULL,
      status INTEGER NOT NULL,
      metadata BLOB,
      step_payload BLOB
    );
  `);

  const insertStep = (
    idx: number,
    stepType: number,
    status: number,
    payload: Uint8Array | null,
    metadata: Uint8Array | null = null,
  ) => {
    const stmt = convDb.prepare(
      "INSERT OR REPLACE INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)",
    );
    stmt.run(idx, stepType, status, metadata, payload);
    stmt.finalize();
  };

  let convClosed = false;
  const closeConvDb = () => {
    if (convClosed) return;
    convClosed = true;
    convDb.close();
  };

  const writeFullLog = async (records: object[]) => {
    const logsDir = join(brainDir, CONV_ID, ".system_generated", "logs");
    await mkdir(logsDir, { recursive: true });
    await writeFile(
      join(logsDir, "transcript_full.jsonl"),
      `${records.map((r) => JSON.stringify(r)).join("\n")}\n`,
    );
  };

  cleanup.push(async () => {
    closeConvDb();
    await closeAntigravitySummaryReaders(summariesPath);
    await rm(root, { recursive: true, force: true });
  });

  return {
    root,
    project,
    conversationsDir,
    convDbPath,
    insertStep,
    closeConvDb,
    writeFullLog,
  };
}

describe("Antigravity unlogged DB ERROR_MESSAGE recovery", () => {
  it("decodes real agy step_type=17 protobuf payloads and safely rejects malformed input", async () => {
    const f = await createConversationFixture();
    const decode = async (
      payload: Uint8Array | null,
      metadata?: Uint8Array,
    ) => {
      f.insertStep(0, 17, 3, payload, metadata);
      const [row] = await readAntigravityDbErrorSteps({
        scope: f.conversationsDir,
        conversationId: CONV_ID,
      });
      if (!row) return undefined;
      const { step: _step, ...decoded } = row;
      return decoded;
    };
    const quotaFull =
      "RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 92h12m47s.";
    const quotaShort =
      "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 92h12m47s.";
    const payload = buildErrorStepPayload({
      stepType: 17,
      status: 3,
      seconds: 1796812999,
      nanos: 635876000,
      shortMsg: quotaShort,
      fullMsg: quotaFull,
      altMsg: quotaFull,
      httpCode: 429,
      rawJsonBody: JSON.stringify({
        error: {
          code: 429,
          status: "RESOURCE_EXHAUSTED",
          message: quotaShort,
        },
      }),
      rpcDetails: [
        JSON.stringify({
          "@type": "type.googleapis.com/google.rpc.ErrorInfo",
          reason: "QUOTA_EXHAUSTED",
          metadata: {
            quotaResetDelay: "92h12m47s",
            quotaResetTimeStamp: "2026-12-13T06:56:06Z",
          },
        }),
      ],
    });
    expect(await decode(payload)).toEqual({
      error: quotaFull,
      shortMessage: quotaShort,
      httpStatus: 429,
      rpcStatus: "RESOURCE_EXHAUSTED",
      rpcReason: "QUOTA_EXHAUSTED",
      quotaResetAt: "2026-12-13T06:56:06Z",
      quotaResetDelay: "92h12m47s",
      timestamp: new Date(1796812999 * 1000 + 635).toISOString(),
    });

    // Falls back to f24.f3.f1 when f2 is absent, and metadata column for timestamp.
    const metaOnly = encodeFieldBytes(
      1,
      Buffer.concat([encodeFieldVarint(1, 1796813154)]),
    );
    const shortOnly = buildErrorStepPayload({
      stepType: 17,
      shortMsg: quotaShort,
    });
    expect(await decode(shortOnly, metaOnly)).toEqual({
      error: quotaShort,
      shortMessage: quotaShort,
      timestamp: new Date(1796813154 * 1000).toISOString(),
    });

    // Falls back to f24.f3.f9 when f1 and f2 are absent.
    const altOnly = buildErrorStepPayload({
      stepType: 17,
      altMsg: "QUOTA_EXHAUSTED",
    });
    expect(await decode(altOnly)).toEqual({
      error: "QUOTA_EXHAUSTED",
    });

    // Multi-byte UTF-8 string exceeding 8 KiB is cut cleanly on a UTF-8 boundary (no U+FFFD).
    const longUtf8 = `${"a".repeat(8191)}€€€`;
    const decodedLong = await decode(
      buildErrorStepPayload({ stepType: 17, fullMsg: longUtf8 }),
    );
    expect(decodedLong?.error).toBe("a".repeat(8191));
    expect(decodedLong?.error.includes("\uFFFD")).toBe(false);

    // Rejects wrong step_type, empty/null, and truncated garbage without throwing.
    expect(
      await decode(
        buildErrorStepPayload({ stepType: 15, fullMsg: "not an error step" }),
      ),
    ).toBeUndefined();
    expect(await decode(null)).toBeUndefined();
    expect(await decode(new Uint8Array())).toBeUndefined();
    expect(
      await decode(Uint8Array.from([0x08, 0x11, 0xc2, 0x01, 0xff, 0xff, 0x01])),
    ).toBeUndefined();
  });

  it("surfaces an unlogged trailing step_type=17 on cold reads without duplicating logged errors or creating SQLite sidecars", async () => {
    const f = await createConversationFixture({ stepCount: 4 });
    const quotaError =
      "RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 12h.";
    const loggedError = "API error (attempt 1): transient";

    // Step 2 is logged in transcript_full.jsonl; step 3 is ONLY in <id>.db.
    f.insertStep(
      2,
      17,
      3,
      buildErrorStepPayload({
        stepType: 17,
        status: 3,
        seconds: 1796812900,
        fullMsg: loggedError,
      }),
    );
    f.insertStep(
      3,
      17,
      3,
      buildErrorStepPayload({
        stepType: 17,
        status: 3,
        seconds: 1796812999,
        nanos: 500000000,
        fullMsg: quotaError,
      }),
    );
    // Closing the WAL DB removes -wal and -shm so we can verify zero sidecars on cold read.
    f.closeConvDb();
    expect(await readdir(f.conversationsDir)).toEqual([`${CONV_ID}.db`]);

    await f.writeFullLog([
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-09T10:40:00Z",
        content: "<USER_REQUEST>\nDo work\n</USER_REQUEST>",
      },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-09T10:41:00Z",
        content: "Working on it",
      },
      {
        step_index: 2,
        source: "SYSTEM",
        type: "ERROR_MESSAGE",
        status: "DONE",
        created_at: "2026-12-09T10:42:00Z",
        error: loggedError,
      },
    ]);

    const reader = new AntigravitySessionReader({
      projectPath: f.project,
      sessionsDir: f.conversationsDir,
    });
    try {
      const projectId = toUrlProjectId(f.project);
      const latest = await reader.getSession(CONV_ID, projectId, undefined, {
        tailCompactions: 2,
      });
      const messages = transcriptMessages(latest, "antigravity");
      expect(messages.map((m) => m.uuid)).toEqual([
        `${CONV_ID}:step-0`,
        `${CONV_ID}:step-1:text`,
        `${CONV_ID}:step-2`,
        `${CONV_ID}:step-3`,
      ]);
      expect(messages[3]).toEqual({
        type: "error",
        uuid: `${CONV_ID}:step-3`,
        session_id: CONV_ID,
        timestamp: new Date(1796812999 * 1000 + 500).toISOString(),
        error: quotaError,
      });

      // Cold read of a plain .db MUST NOT create -wal or -shm sidecars!
      expect(await readdir(f.conversationsDir)).toEqual([`${CONV_ID}.db`]);

      // Full history read (no tailCompactions) also includes step 3 without duplicating step 2.
      const complete = await reader.getSession(CONV_ID, projectId);
      expect(
        transcriptMessages(complete, "antigravity").map((m) => m.uuid),
      ).toEqual([
        `${CONV_ID}:step-0`,
        `${CONV_ID}:step-1:text`,
        `${CONV_ID}:step-2`,
        `${CONV_ID}:step-3`,
      ]);

      // `after` from step 1 includes step 2 and recovered step 3.
      const after1 = await reader.getSession(
        CONV_ID,
        projectId,
        `${CONV_ID}:step-1:text`,
        { tailCompactions: 2 },
      );
      expect(
        transcriptMessages(after1, "antigravity").map((m) => m.uuid),
      ).toEqual([
        `${CONV_ID}:step-1:text`,
        `${CONV_ID}:step-2`,
        `${CONV_ID}:step-3`,
      ]);

      // `after` from recovered step 3 itself finds the anchor (no miss/duplicate).
      const after3 = await reader.getSession(
        CONV_ID,
        projectId,
        `${CONV_ID}:step-3`,
        { tailCompactions: 2 },
      );
      expect(after3?.afterAnchor).toBeUndefined();
      expect(transcriptMessages(after3, "antigravity").at(-1)?.uuid).toBe(
        `${CONV_ID}:step-3`,
      );

      // `before` step 2 MUST NOT splice trailing step 3 into an older page.
      const before2 = await reader.getSession(CONV_ID, projectId, undefined, {
        tailCompactions: 2,
        beforeMessageId: `${CONV_ID}:step-2`,
      });
      expect(
        transcriptMessages(before2, "antigravity").map((m) => m.uuid),
      ).toEqual([`${CONV_ID}:step-0`, `${CONV_ID}:step-1:text`]);

      // `before` recovered step 3 returns the page ending right before step 3.
      const before3 = await reader.getSession(CONV_ID, projectId, undefined, {
        tailCompactions: 2,
        beforeMessageId: `${CONV_ID}:step-3`,
      });
      expect(
        transcriptMessages(before3, "antigravity").map((m) => m.uuid),
      ).toEqual([
        `${CONV_ID}:step-0`,
        `${CONV_ID}:step-1:text`,
        `${CONV_ID}:step-2`,
      ]);

      expect(await readdir(f.conversationsDir)).toEqual([`${CONV_ID}.db`]);
    } finally {
      await reader.close();
    }
  });

  it("rejects symlinked DBs outside the store and degrades gracefully on corrupt DBs", async () => {
    const f = await createConversationFixture({ stepCount: 2 });
    f.closeConvDb();

    // Corrupt DB file degrades to [] rather than throwing.
    await writeFile(f.convDbPath, "not a sqlite database");
    expect(
      await readAntigravityDbErrorSteps({
        scope: f.conversationsDir,
        conversationId: CONV_ID,
      }),
    ).toEqual([]);

    // Symlink escaping the store is refused.
    const outsidePath = join(f.root, "outside.db");
    await writeFile(outsidePath, "outside");
    await rm(f.convDbPath);
    await symlink(outsidePath, f.convDbPath);
    expect(
      await readAntigravityDbErrorSteps({
        scope: f.conversationsDir,
        conversationId: CONV_ID,
      }),
    ).toEqual([]);
  });

  it("publishes unlogged turn-end step_type=17 errors for live turns (including uncommitted WAL frames) without duplicates", async () => {
    const f = await createConversationFixture({ stepCount: 2, walMode: true });
    const quotaError =
      "RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 5h.";
    await f.writeFullLog([
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-09T10:40:00Z",
        content: "<USER_REQUEST>\nRun task\n</USER_REQUEST>",
      },
    ]);
    // Leave convDb open so WAL holds the freshly written step_type = 17 row.
    f.insertStep(
      1,
      17,
      3,
      buildErrorStepPayload({
        stepType: 17,
        status: 3,
        seconds: 1796813000,
        fullMsg: quotaError,
      }),
    );

    const live = new AntigravityLiveProjection(EMPTY_ANTIGRAVITY_LOG);
    const published: SDKMessage[] = [];
    const publish = (msg: SDKMessage) => {
      live.record(msg);
      published.push(msg);
    };

    await publishUnloggedAntigravityTurnErrors(
      f.conversationsDir,
      CONV_ID,
      [
        {
          afterStepExclusive: -1,
          promptOffset: 0,
          promptText: "Run task",
          verifiedUserStep: 0,
        },
      ],
      live,
      publish,
    );
    expect(published).toEqual([
      {
        type: "error",
        uuid: `${CONV_ID}:step-1`,
        session_id: CONV_ID,
        timestamp: new Date(1796813000 * 1000).toISOString(),
        error: quotaError,
      },
    ]);

    // Calling again does not re-publish an error already held in live projection.
    await publishUnloggedAntigravityTurnErrors(
      f.conversationsDir,
      CONV_ID,
      [
        {
          afterStepExclusive: -1,
          promptOffset: 0,
          promptText: "Run task",
          verifiedUserStep: 0,
        },
      ],
      live,
      publish,
    );
    expect(published).toHaveLength(1);

    // Pre-resume DB-only errors at or below `live.opened.step` are never re-published.
    const resumedLive = new AntigravityLiveProjection({ step: 1, end: 100 });
    const resumedPublished: SDKMessage[] = [];
    await publishUnloggedAntigravityTurnErrors(
      f.conversationsDir,
      CONV_ID,
      [{ afterStepExclusive: -1, promptOffset: 0, promptText: "Continue" }],
      resumedLive,
      (msg) => resumedPublished.push(msg),
    );
    expect(resumedPublished).toEqual([]);
  });

  it("persists mid-conversation unlogged step_type=17 errors across continuation turns, resumed boundaries, and planner error dedup", async () => {
    const f = await createConversationFixture({ stepCount: 6 });
    const quotaError =
      "RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 2h.";

    // Step 2 is an unlogged DB error sitting between step 1 (planner with
    // matching error text) and step 3 (later user continuation turn).
    f.insertStep(
      2,
      17,
      3,
      buildErrorStepPayload({
        stepType: 17,
        status: 3,
        seconds: 1796812950,
        fullMsg: quotaError,
      }),
    );
    f.closeConvDb();

    await f.writeFullLog([
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-09T10:40:00Z",
        content: "<USER_REQUEST>\nFirst turn\n</USER_REQUEST>",
      },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "ERROR",
        created_at: "2026-12-09T10:41:00Z",
        content: "Starting work",
        error: "Individual quota reached",
      },
      // Step 2 omitted from transcript_full.jsonl (DB-only ERROR_MESSAGE).
      {
        step_index: 3,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-09T12:45:00Z",
        content: "<USER_REQUEST>\nContinue\n</USER_REQUEST>",
      },
      {
        step_index: 4,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: "2026-12-09T12:45:01Z",
        content:
          "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\nReminder\n</SYSTEM_MESSAGE>",
      },
      {
        step_index: 5,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-09T12:46:00Z",
        content: "Finished after quota reset",
      },
    ]);

    const reader = new AntigravitySessionReader({
      projectPath: f.project,
      sessionsDir: f.conversationsDir,
    });
    try {
      const projectId = toUrlProjectId(f.project);

      // Cold read after continuation: step 2 stays spliced in order and
      // replaces the duplicate immediately preceding planner `:error` row.
      const cold = await reader.getSession(CONV_ID, projectId, undefined, {
        tailCompactions: 2,
      });
      const coldMessages = transcriptMessages(cold, "antigravity");
      expect(coldMessages.map((m) => m.uuid)).toEqual([
        `${CONV_ID}:step-0`,
        `${CONV_ID}:step-1:text`,
        `${CONV_ID}:step-2`,
        `${CONV_ID}:step-3`,
        `${CONV_ID}:step-5:text`,
      ]);
      expect(coldMessages[2]).toMatchObject({
        type: "error",
        uuid: `${CONV_ID}:step-2`,
        error: quotaError,
      });

      // `before` step 3 includes the mid-conversation DB error at step 2.
      const before3 = await reader.getSession(CONV_ID, projectId, undefined, {
        tailCompactions: 2,
        beforeMessageId: `${CONV_ID}:step-3`,
      });
      expect(
        transcriptMessages(before3, "antigravity").map((m) => m.uuid),
      ).toEqual([
        `${CONV_ID}:step-0`,
        `${CONV_ID}:step-1:text`,
        `${CONV_ID}:step-2`,
      ]);

      // `after` step 2 (interior DB-only ID) finds its anchor and returns steps after it.
      const after2 = await reader.getSession(
        CONV_ID,
        projectId,
        `${CONV_ID}:step-2`,
        { tailCompactions: 2 },
      );
      expect(after2?.afterAnchor).toBeUndefined();
      expect(
        transcriptMessages(after2, "antigravity").some(
          (m) => m.uuid === `${CONV_ID}:step-2`,
        ),
      ).toBe(true);

      // Resumed live owner with boundary at step 5 still surfaces pre-boundary step 2.
      const resumePoint = await readAntigravityResumePoint(
        f.conversationsDir,
        CONV_ID,
      );
      expect(resumePoint.status).toBe("known");
      const owner = ownAntigravitySession(f.conversationsDir, CONV_ID);
      try {
        const live = owner.open(
          resumePoint.status === "known"
            ? resumePoint.boundary
            : EMPTY_ANTIGRAVITY_LOG,
        );
        live.record({
          type: "user",
          uuid: "live-followup-uuid",
          session_id: CONV_ID,
          timestamp: "2026-12-09T12:50:00Z",
          message: { role: "user", content: "Next question" },
        });
        const resumed = await reader.getSession(CONV_ID, projectId, undefined, {
          tailCompactions: 2,
        });
        expect(
          transcriptMessages(resumed, "antigravity").map((m) => m.uuid),
        ).toEqual([
          `${CONV_ID}:step-0`,
          `${CONV_ID}:step-1:text`,
          `${CONV_ID}:step-2`,
          `${CONV_ID}:step-3`,
          `${CONV_ID}:step-5:text`,
          "live-followup-uuid",
        ]);
      } finally {
        owner.release();
      }
    } finally {
      await reader.close();
    }
  });

  it("does not create a -shm sidecar when a stray -wal file exists without -shm", async () => {
    const f = await createConversationFixture({ stepCount: 2 });
    f.insertStep(
      1,
      17,
      3,
      buildErrorStepPayload({
        stepType: 17,
        status: 3,
        seconds: 1796813000,
        fullMsg: "RESOURCE_EXHAUSTED (code 429): quota",
      }),
    );
    f.closeConvDb();

    // Place a stray -wal with NO -shm beside the cold .db.
    await writeFile(`${f.convDbPath}-wal`, Buffer.alloc(0));
    expect((await readdir(f.conversationsDir)).sort()).toEqual([
      `${CONV_ID}.db`,
      `${CONV_ID}.db-wal`,
    ]);

    const rows = await readAntigravityDbErrorSteps({
      scope: f.conversationsDir,
      conversationId: CONV_ID,
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.error).toBe("RESOURCE_EXHAUSTED (code 429): quota");
    expect((await readdir(f.conversationsDir)).sort()).toEqual([
      `${CONV_ID}.db`,
      `${CONV_ID}.db-wal`,
    ]);
  });

  it("recovers terminal status only when step_type=17 is the latest DB step and ignores recovered mid-turn errors", async () => {
    const f = await createConversationFixture({ stepCount: 2 });
    const quotaShort =
      "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 134h34m6s.";
    const quotaFull = `RESOURCE_EXHAUSTED (code 429): ${quotaShort}`;
    await f.writeFullLog([
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-10T16:38:00Z",
        content: "<USER_REQUEST>\nDo work\n</USER_REQUEST>",
      },
    ]);
    f.insertStep(
      1,
      17,
      3,
      buildErrorStepPayload({
        stepType: 17,
        status: 3,
        seconds: 1796920720,
        shortMsg: quotaShort,
        fullMsg: quotaFull,
        httpCode: 429,
        rpcDetails: [
          JSON.stringify({
            "@type": "type.googleapis.com/google.rpc.ErrorInfo",
            reason: "QUOTA_EXHAUSTED",
            metadata: {
              quotaResetDelay: "134h34m6s",
              quotaResetTimeStamp: "2026-12-16T07:12:47Z",
            },
          }),
        ],
      }),
    );
    f.closeConvDb();

    const native = {
      family: "antigravity" as const,
      id: parseNativeSessionId(CONV_ID),
      storageScope: f.conversationsDir,
    };
    const terminalStatus = await readAntigravityLatestTerminalStatus(native);
    expect(terminalStatus).toEqual({
      kind: "terminal",
      provider: "antigravity",
      reason: "rate_limit",
      message: quotaShort,
      details: `Quota resets at 2026-12-16T07:12:47Z\n${quotaFull}`,
      occurredAt: new Date(1796920720 * 1000).toISOString(),
      source: "antigravity.db.error_step",
    });
    // Immutable read must not create -wal or -shm sidecars on a cold DB.
    expect((await readdir(f.conversationsDir)).sort()).toEqual([
      `${CONV_ID}.db`,
    ]);

    // requireTerminalStep publishes when step_type=17 is the final step
    // (as when agy streams a `⚠ ...` assistant warning before settling).
    const live = new AntigravityLiveProjection(EMPTY_ANTIGRAVITY_LOG);
    const published: SDKMessage[] = [];
    await publishUnloggedAntigravityTurnErrors(
      f.conversationsDir,
      CONV_ID,
      [
        {
          afterStepExclusive: -1,
          promptOffset: 0,
          promptText: "Do work",
          verifiedUserStep: 0,
        },
      ],
      live,
      (msg) => {
        live.record(msg);
        published.push(msg);
      },
      { requireTerminalStep: true },
    );
    expect(published).toHaveLength(1);
    expect(published[0]).toMatchObject({
      type: "error",
      uuid: `${CONV_ID}:step-1`,
      antigravityHttpStatus: 429,
      antigravityRpcReason: "QUOTA_EXHAUSTED",
      antigravityQuotaResetAt: "2026-12-16T07:12:47Z",
    });

    // Once a subsequent step (e.g. a recovered PLANNER_RESPONSE or new USER_INPUT)
    // lands after step_type=17, neither cold recovery nor requireTerminalStep fires.
    const driver = loadSqliteDriver();
    const convDb = driver!.open(f.convDbPath);
    try {
      convDb
        .prepare(
          "INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, NULL, NULL)",
        )
        .run(2, 15, 3);
    } finally {
      convDb.close();
    }
    expect(await readAntigravityLatestTerminalStatus(native)).toBeNull();

    const recoveredLive = new AntigravityLiveProjection(EMPTY_ANTIGRAVITY_LOG);
    const recoveredPublished: SDKMessage[] = [];
    await publishUnloggedAntigravityTurnErrors(
      f.conversationsDir,
      CONV_ID,
      [
        {
          afterStepExclusive: -1,
          promptOffset: 0,
          promptText: "Do work",
          verifiedUserStep: 0,
        },
      ],
      recoveredLive,
      (msg) => recoveredPublished.push(msg),
      { requireTerminalStep: true },
    );
    expect(recoveredPublished).toEqual([]);

    // User-cancelled trailing step_type=17 rows must not surface as terminal runtime status.
    for (const cancelText of [
      "API error (attempt 1): context canceled by user",
      "The stream was interrupted.",
    ]) {
      const cancelFixture = await createConversationFixture({ stepCount: 2 });
      cancelFixture.insertStep(
        1,
        17,
        3,
        buildErrorStepPayload({
          stepType: 17,
          status: 3,
          seconds: 1796920800,
          fullMsg: cancelText,
        }),
      );
      cancelFixture.closeConvDb();
      expect(
        await readAntigravityLatestTerminalStatus({
          family: "antigravity",
          id: parseNativeSessionId(CONV_ID),
          storageScope: cancelFixture.conversationsDir,
        }),
      ).toBeNull();
    }
  });

  it("caches unchanged readAntigravityLatestStepError results per workerHost, invalidates on DB/WAL append, coalesces concurrent reads, and preserves cold zero-sidecar and symlink safety", async () => {
    const f = await createConversationFixture({ stepCount: 2, walMode: true });
    const quotaError =
      "RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 3h.";
    f.insertStep(
      1,
      17,
      3,
      buildErrorStepPayload({
        stepType: 17,
        status: 3,
        seconds: 1796920720,
        fullMsg: quotaError,
      }),
    );
    f.closeConvDb();
    expect(await readdir(f.conversationsDir)).toEqual([`${CONV_ID}.db`]);

    const host = new ProviderSqliteWorkerHost();
    const otherHost = new ProviderSqliteWorkerHost();
    cleanup.push(async () => {
      await host.close();
      await otherHost.close();
    });
    const runSpy = vi.spyOn(host, "run");
    const otherRunSpy = vi.spyOn(otherHost, "run");

    // 1) Concurrent cold reads coalesce to one worker call and preserve zero sidecars.
    const concurrent = await Promise.all(
      Array.from({ length: 6 }, () =>
        readAntigravityLatestStepError(f.conversationsDir, CONV_ID, host),
      ),
    );
    expect(runSpy).toHaveBeenCalledTimes(1);
    for (const item of concurrent) {
      expect(item).toMatchObject({ step: 1, error: quotaError });
    }
    expect(await readdir(f.conversationsDir)).toEqual([`${CONV_ID}.db`]);

    // Mutating a returned object must not corrupt the cached value.
    concurrent[0]!.error = "mutated";

    // 2) Subsequent reads on an unchanged cold DB hit the cache with 0 worker calls.
    const cachedHit = await readAntigravityLatestStepError(
      f.conversationsDir,
      CONV_ID,
      host,
    );
    expect(cachedHit).toMatchObject({ step: 1, error: quotaError });
    expect(runSpy).toHaveBeenCalledTimes(1);
    expect(await readdir(f.conversationsDir)).toEqual([`${CONV_ID}.db`]);

    // 3) Cache is scoped per workerHost via WeakMap (custom hosts never collide).
    const otherHit = await readAntigravityLatestStepError(
      f.conversationsDir,
      CONV_ID,
      otherHost,
    );
    expect(otherHit).toMatchObject({ step: 1, error: quotaError });
    expect(otherRunSpy).toHaveBeenCalledTimes(1);
    expect(runSpy).toHaveBeenCalledTimes(1);

    // 4) Appending a non-error step in live WAL mode invalidates the cache, and
    // the resulting `undefined` answer is also cached while WAL stays unchanged.
    const liveDb = loadSqliteDriver()!.open(f.convDbPath);
    try {
      liveDb.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;");
      const insert = liveDb.prepare(
        "INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, NULL, ?)",
      );
      try {
        insert.run(2, 15, 3, null);
        // Concurrent reads after invalidation coalesce to one worker call.
        const afterNonError = await Promise.all([
          readAntigravityLatestStepError(f.conversationsDir, CONV_ID, host),
          readAntigravityLatestStepError(f.conversationsDir, CONV_ID, host),
        ]);
        expect(afterNonError).toEqual([undefined, undefined]);
        expect(runSpy).toHaveBeenCalledTimes(2);

        // Repeat while WAL is unchanged -> 0 extra worker calls.
        expect(
          await readAntigravityLatestStepError(
            f.conversationsDir,
            CONV_ID,
            host,
          ),
        ).toBeUndefined();
        expect(runSpy).toHaveBeenCalledTimes(2);

        // Appending a new WAL-only error step invalidates the cached `undefined`.
        const nextError = "RESOURCE_EXHAUSTED (code 429): Second quota hit";
        insert.run(
          3,
          17,
          3,
          buildErrorStepPayload({
            stepType: 17,
            status: 3,
            seconds: 1796920900,
            fullMsg: nextError,
          }),
        );
        expect(
          await readAntigravityLatestStepError(
            f.conversationsDir,
            CONV_ID,
            host,
          ),
        ).toMatchObject({ step: 3, error: nextError });
        expect(runSpy).toHaveBeenCalledTimes(3);
      } finally {
        insert.finalize();
      }
    } finally {
      liveDb.close();
    }

    // 5) Symlinked/junctioned scope aliases are rejected without reading outside the store.
    const aliasScope = join(f.root, "alias-conversations");
    await symlink(
      f.conversationsDir,
      aliasScope,
      process.platform === "win32" ? "junction" : "dir",
    );
    expect(
      await readAntigravityLatestStepError(aliasScope, CONV_ID, host),
    ).toBeUndefined();

    // 6) Replacing a cached DB with an escaping file symlink (when host permits
    // file symlinks) or removing the DB invalidates the cache with 0 worker calls.
    const callsBeforeEscape = runSpy.mock.calls.length;
    const outsideDb = join(f.root, "outside-conv.db");
    await writeFile(outsideDb, "outside");
    await rm(f.convDbPath);
    let createdFileSymlink = false;
    try {
      await symlink(outsideDb, f.convDbPath);
      createdFileSymlink = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    }
    expect(
      await readAntigravityLatestStepError(f.conversationsDir, CONV_ID, host),
    ).toBeUndefined();
    expect(runSpy).toHaveBeenCalledTimes(callsBeforeEscape);
    if (createdFileSymlink) {
      expect(
        await readAntigravityLatestStepError(
          f.conversationsDir,
          CONV_ID,
          otherHost,
        ),
      ).toBeUndefined();
    }
  });
});
