import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toUrlProjectId } from "@yep-anywhere/shared";
import { afterEach, expect, it, vi } from "vitest";
import { createSessionsRoutes } from "../../src/routes/sessions.js";
import type { SessionsDeps } from "../../src/routes/sessions-deps.js";
import { stubProjectLookups } from "../routes/route-fixtures.js";
import { PiSessionReader } from "../../src/sessions/pi-reader.js";
import * as transcript from "../../src/sessions/pi-transcript.js";
import type { LoadedSession } from "../../src/sessions/types.js";
import {
  sliceAtCompactBoundaries,
  sliceAtUserTurnBoundary,
} from "../../src/sessions/pagination.js";
import type { Message, Project } from "../../src/supervisor/types.js";

vi.mock("node:fs/promises", { spy: true });

const at = "2026-12-21T16:59:44.155Z";
const sessionId = "01a2998b-789b-72f3-9b73-31180bbcdb51";
let root: string | undefined;
let reader: PiSessionReader | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  reader?.close();
  if (root) await fs.rm(root, { recursive: true, force: true });
});

async function fixture(
  compactions: number,
  shape?: "branch" | "retry" | "crossing-tool" | "route" | "summary",
  firstImageBytes = 0,
) {
  root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "pi-history-")));
  const cwd = join(root, "project");
  const sessionsDir = join(root, "sessions");
  const dir = join(sessionsDir, "--project--");
  const file = join(dir, `session_${sessionId}.jsonl`);
  await fs.mkdir(dir, { recursive: true });
  await fs.mkdir(cwd);
  const lines = [
    JSON.stringify({
      type: "session",
      id: sessionId,
      version: 3,
      cwd,
      timestamp: at,
    }),
  ];
  let leaf: string | null = null;
  const add = (id: string, type: string, fields: object) => {
    lines.push(
      JSON.stringify({ type, id, parentId: leaf, timestamp: at, ...fields }),
    );
    leaf = id;
  };
  const user = (id: string) =>
    add(id, "message", {
      message: {
        role: "user",
        yaMessageId: `ya-${id}`,
        yaInputMessageIds: [`steer-${id}`, `ya-${id}`],
        content:
          id === "u0" && firstImageBytes > 0
            ? [
                { type: "text", text: "Fix this screenshot" },
                {
                  type: "image",
                  data: "a".repeat(firstImageBytes),
                  mimeType: "image/png",
                },
              ]
            : id,
      },
    });
  const assistant = (id: string) =>
    add(id, "message", {
      message: {
        role: "assistant",
        yaMessageId: `ya-${id}`,
        ...(shape !== "summary" ? { provider: "local", model: "vision" } : {}),
        ...(shape === "summary" && id === `a${compactions}`
          ? { usage: { totalTokens: 1_300, output: 80, cacheRead: 300 } }
          : {}),
        content: [{ type: "text", text: "Visible reply" }],
      },
    });
  const call = (id: string) =>
    add(`call-${id}`, "message", {
      message: {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id,
            name: "edit",
            arguments: { path: "file.md", oldText: "before", newText: "after" },
          },
        ],
      },
    });
  const result = (id: string, large = false) =>
    add(`result-${id}`, "message", {
      message: {
        role: "toolResult",
        toolCallId: id,
        toolName: "edit",
        content: [
          { type: "text", text: large ? "x".repeat(58 * 1024) : "edited" },
        ],
        details: {
          patch: "--- a/file.md\n+++ b/file.md\n@@ -1 +1 @@\n-before\n+after",
        },
      },
    });
  add("model", "model_change", { provider: "local", modelId: "vision" });
  for (let i = 0; i <= compactions; i++) {
    user(`u${i}`);
    if (shape === "summary" && i === compactions - 2)
      add("switched", "model_change", {
        provider: "local",
        modelId: "vision-next",
      });
    if (shape === "route") {
      add(`meta-${i}`, "custom", {
        customType: "fixture-padding",
        data: "x".repeat(64 * 1024),
      });
    } else {
      for (let j = 0; j < 4; j++) {
        const id = `${i}-${j}`;
        call(id);
        result(id, true);
      }
    }
    assistant(`a${i}`);
    if (i === compactions) break;
    const cross = shape === "crossing-tool" && i === compactions - 1;
    if (cross) call("across-compaction");
    add(`compact-${i}`, "compaction", {
      summary: `Summary ${i}`,
      tokensBefore: 200_000,
    });
    if (cross) result("across-compaction");
  }
  if (shape === "branch" || shape === "retry") {
    const fork = leaf;
    user("abandoned");
    assistant("old");
    leaf = fork;
    if (shape === "retry")
      add("retry", "custom", {
        customType: "yep-anywhere.effort-retry",
        data: {
          refusedLevel: "high",
          retryLevel: "low",
          error: "unsupported effort",
        },
      });
    user("replacement");
    assistant("new");
  }
  if (shape === "summary") user("pending");
  await fs.writeFile(file, lines.join("\n") + "\n");
  reader = new PiSessionReader({ sessionsDir, projectPath: cwd });
  const projectId = toUrlProjectId(cwd);
  return { reader, projectId, file, cwd, sessionsDir };
}

function messages(loaded: LoadedSession | null): Message[] {
  if (loaded?.data.provider !== "pi") throw new Error("Expected Pi history");
  return loaded.data.session.messages as Message[];
}

it("keeps tail and chained older pages flat as unrelated Pi history grows", async () => {
  const counts: Array<{ bytes: number; records: number }> = [];
  const realFs = await vi.importActual<typeof fs>("node:fs/promises");
  for (const compactions of [16, 56]) {
    const fx = await fixture(compactions);
    const baseline = new PiSessionReader({ sessionsDir: fx.sessionsDir });
    const full = messages(await baseline.getSession(sessionId, fx.projectId));
    baseline.close();
    const size = (await fs.stat(fx.file)).size;
    let bytes = 0;
    const open = vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      const handle = await realFs.open(...args);
      if (args[0] === fx.file) {
        const read = handle.read.bind(handle);
        handle.read = (async (...readArgs: Parameters<typeof read>) => {
          const result = await read(...readArgs);
          bytes += result.bytesRead;
          return result;
        }) as typeof read;
      }
      return handle;
    });
    const whole = vi
      .spyOn(fs, "readFile")
      .mockImplementation((...args: Parameters<typeof fs.readFile>) =>
        realFs.readFile(...args),
      );
    whole.mockClear();
    const decode = vi.spyOn(transcript, "parsePiLine");
    try {
      let before: string | undefined;
      for (let page = 0; page < 4; page++) {
        bytes = 0;
        decode.mockClear();
        const loaded = await fx.reader.getSession(
          sessionId,
          fx.projectId,
          undefined,
          {
            tailCompactions: 2,
            beforeMessageId: before,
          },
        );
        const actual = messages(loaded);
        expect(actual).toEqual(
          sliceAtCompactBoundaries(full, 2, before).messages,
        );
        expect(loaded?.readWindow).toMatchObject({
          kind: "log-page",
          omittedPrefix: true,
          before: page > 0,
        });
        expect(bytes).toBeGreaterThan(0);
        expect(bytes).toBeLessThan(Math.min(size / 3, 1_100_000));
        expect(decode.mock.calls.length).toBeGreaterThan(0);
        expect(decode.mock.calls.length).toBeLessThan(50);
        counts.push({ bytes, records: decode.mock.calls.length });
        before = actual[0]!.uuid;
        expect(before).toBeDefined();
      }
      expect(whole.mock.calls.filter(([path]) => path === fx.file)).toEqual([]);
      bytes = 0;
      decode.mockClear();
      const excerpt = await fx.reader.getLastAgentExcerpt(sessionId);
      expect(excerpt).toBe("Visible reply");
      expect(bytes).toBe(64 * 1024);
      expect(decode.mock.calls.length).toBe(1);

      bytes = 0;
      const lastUser = `ya-u${compactions}`;
      const catchUp = await fx.reader.getSession(
        sessionId,
        fx.projectId,
        lastUser,
        { tailCompactions: 2 },
      );
      expect(messages(catchUp)).toEqual(
        full.slice(full.findIndex((message) => message.uuid === lastUser) + 1),
      );
      expect(catchUp?.afterAnchor).toBe("found");
      expect(bytes).toBeLessThan(600_000);

      // A page can start at a prompt, whose displayed ID is then the cursor.
      const turn = messages(
        await fx.reader.getSession(sessionId, fx.projectId, undefined, {
          tailTurns: 1,
        }),
      );
      expect(turn[0]?.uuid).toBe(lastUser);
      const beforeTurn = await fx.reader.getSession(
        sessionId,
        fx.projectId,
        undefined,
        { tailCompactions: 1, beforeMessageId: lastUser },
      );
      expect(messages(beforeTurn)).toEqual(
        sliceAtCompactBoundaries(full, 1, lastUser).messages,
      );
      expect(whole.mock.calls.filter(([path]) => path === fx.file)).toEqual([]);
    } finally {
      open.mockRestore();
      whole.mockRestore();
      decode.mockRestore();
      fx.reader.close();
      await fs.rm(root!, { recursive: true, force: true });
      root = undefined;
    }
  }
  expect(counts.slice(4)).toEqual(counts.slice(0, 4));
});

it.each(["branch", "retry", "crossing-tool"] as const)(
  "keeps exact active-branch rows and tool state for a %s",
  async (shape) => {
    const fx = await fixture(4, shape);
    const full = messages(await fx.reader.getSession(sessionId, fx.projectId));
    const tail = await fx.reader.getSession(
      sessionId,
      fx.projectId,
      undefined,
      { tailCompactions: 1 },
    );
    expect(messages(tail)).toEqual(sliceAtCompactBoundaries(full, 1).messages);
    expect(tail?.projectionTotals?.messages).toBe(full.length);
    const older = await fx.reader.getSession(
      sessionId,
      fx.projectId,
      undefined,
      {
        tailCompactions: 1,
        beforeMessageId: messages(tail)[0]!.uuid,
      },
    );
    expect(messages(older)).toEqual(
      sliceAtCompactBoundaries(full, 1, messages(tail)[0]!.uuid).messages,
    );
    expect(full.some((row) => row.uuid === "ya-abandoned")).toBe(false);
    if (shape === "retry") {
      const prompt = full.findIndex((row) => row.uuid === "ya-replacement");
      expect(full[prompt + 1]?.uuid).toBe("retry");
    }
  },
);

it("revalidates a saved older cursor after Pi switches branches", async () => {
  const fx = await fixture(4);
  const tail = await fx.reader.getSession(sessionId, fx.projectId, undefined, {
    tailCompactions: 1,
  });
  const beforeMessageId = messages(tail)[0]!.uuid;
  expect(beforeMessageId).toBe("compact-3");
  await fs.appendFile(
    fx.file,
    JSON.stringify({
      type: "message",
      id: "new-leaf",
      parentId: "a0",
      timestamp: at,
      message: { role: "user", content: "Resume before the first compaction" },
    }) + "\n",
  );
  const page = await fx.reader.getSession(sessionId, fx.projectId, undefined, {
    tailCompactions: 1,
    beforeMessageId,
  });
  expect(messages(page)).toEqual([]);
  expect(page?.readWindow).toMatchObject({
    kind: "log-page",
    before: true,
    omittedPrefix: false,
  });
});

it("does not quote an abandoned or oversized tail as active assistant prose", async () => {
  const fx = await fixture(4, "branch");
  await fs.appendFile(
    fx.file,
    JSON.stringify({
      type: "message",
      id: "giant-tool",
      parentId: "replacement",
      timestamp: at,
      message: { role: "toolResult", content: "x".repeat(5 * 1024 * 1024) },
    }),
  );
  expect(await fx.reader.getLastAgentExcerpt(sessionId)).toBeUndefined();
});

it("answers detail route pagination, turn narrowing and catch-up with Pi IDs", async () => {
  const fx = await fixture(4, "route");
  const project: Project = {
    id: fx.projectId,
    path: fx.cwd,
    name: "project",
    provider: "pi",
    sessionDir: fx.sessionsDir,
    sessionCount: 1,
    activeOwnedCount: 0,
    activeExternalCount: 0,
    lastActivity: at,
  };
  const lookup = async () => project;
  const app = createSessionsRoutes({
    scanner: stubProjectLookups({
      getProject: lookup,
      getOrCreateProject: lookup,
    }),
    piSessionsDir: fx.sessionsDir,
    readerFactory: () => fx.reader,
    piReaderFactory: () => fx.reader,
    supervisor: {
      getProcessForSession: () => undefined,
      wasEverOwned: () => false,
    } as unknown as SessionsDeps["supervisor"],
  });
  const url = `/projects/${fx.projectId}/sessions/${sessionId}`;
  async function route(query: string) {
    const response = await app.request(url + query);
    expect(response.status).toBe(200);
    return await response.json();
  }
  const ids = (rows: Message[]) => rows.map((row) => row.uuid);
  const full = await route("?fullHistory=1");
  const tail = await route("?tailCompactions=2");
  const cursor = tail.pagination.truncatedBeforeMessageId;
  expect(cursor).toBe("compact-2");
  const older = await route(`?tailCompactions=2&beforeMessageId=${cursor}`);
  expect(older.pagination.truncatedBeforeMessageId).toBe("compact-0");
  const first = await route("?tailCompactions=2&beforeMessageId=compact-0");
  expect(first.pagination.hasOlderMessages).toBe(false);
  expect([
    ...ids(first.messages),
    ...ids(older.messages),
    ...ids(tail.messages),
  ]).toEqual(ids(full.messages));
  const turns = await route("?tailCompactions=2&tailTurns=1");
  expect(ids(turns.messages)).toEqual(
    ids(sliceAtUserTurnBoundary(full.messages, 1).messages),
  );
  expect(turns.pagination.truncatedBeforeMessageId).toBe("ya-u4");
  expect(turns.pagination.truncatedBy).toBe("user_turn");
  const after = await route("?afterMessageId=ya-u4");
  expect(ids(after.messages)).toEqual(
    ids(full.messages).slice(ids(full.messages).indexOf("ya-u4") + 1),
  );
  // A steer joined to a prompt names the prompt's row in both directions.
  const afterSteer = await route("?afterMessageId=steer-u4");
  expect(ids(afterSteer.messages)).toEqual(ids(after.messages));
  const beforeSteer = await route(
    "?tailCompactions=2&beforeMessageId=steer-u4",
  );
  const beforePrompt = await route("?tailCompactions=2&beforeMessageId=ya-u4");
  expect(ids(beforeSteer.messages).length).toBeGreaterThan(0);
  expect(ids(beforeSteer.messages)).toEqual(ids(beforePrompt.messages));
  const fromSteer = await route("?tailCompactions=2&tailFrom=steer-u4");
  expect(ids(fromSteer.messages)[0]).toBe("ya-u4");
  const caughtUp = await fx.reader.getSession(
    sessionId,
    fx.projectId,
    "steer-u4",
    { tailCompactions: 2 },
  );
  expect(caughtUp?.afterAnchor).toBe("found");
  // Found by the bounded tail read, not by loading the whole transcript.
  expect(caughtUp?.projectionTotals?.messages).toBeLessThan(
    full.messages.length,
  );
  const stale = await route("?beforeMessageId=gone");
  expect(stale.messages).toEqual([]);
});

function summaryFields(session: LoadedSession | null) {
  return {
    model: session?.summary.model,
    title: session?.summary.title,
    contextUsage: session?.summary.contextUsage,
  };
}

it.each([0, 90 * 1024, 300 * 1024])(
  "keeps current summary fields on tail, catch-up and older pages with a %s-byte first image",
  async (firstImageBytes) => {
    const fx = await fixture(5, "summary", firstImageBytes);
    const baseline = new PiSessionReader({ sessionsDir: fx.sessionsDir });
    const full = await baseline.getSession(sessionId, fx.projectId);
    baseline.close();
    expect(summaryFields(full)).toMatchObject({
      model: "local/vision-next",
      title: firstImageBytes ? "Fix this screenshot" : "u0",
      contextUsage: {
        inputTokens: 1300,
        outputTokens: 80,
        cacheReadTokens: 300,
      },
    });
    const bounded = firstImageBytes <= 90 * 1024;
    const tail = await fx.reader.getSession(
      sessionId,
      fx.projectId,
      undefined,
      { tailTurns: 1 },
    );
    expect(messages(tail)).toEqual(messages(full).slice(-1));
    expect(summaryFields(tail)).toEqual(summaryFields(full));
    expect(tail?.projectionTotals?.messages === messages(full).length).toBe(
      !bounded,
    );
    const catchUp = await fx.reader.getSession(
      sessionId,
      fx.projectId,
      "ya-pending",
      { tailCompactions: 2 },
    );
    expect(messages(catchUp)).toEqual([]);
    expect(catchUp?.afterAnchor).toBe("found");
    expect(summaryFields(catchUp)).toEqual(summaryFields(full));
    const older = await fx.reader.getSession(
      sessionId,
      fx.projectId,
      undefined,
      {
        tailCompactions: 2,
        beforeMessageId: "ya-pending",
      },
    );
    expect(messages(older)).toEqual(
      sliceAtCompactBoundaries(messages(full), 2, "ya-pending").messages,
    );
    expect(summaryFields(older)).toEqual(summaryFields(full));

    await fs.appendFile(
      fx.file,
      [
        {
          type: "compaction",
          id: "reset",
          parentId: "pending",
          summary: "Context reset",
          tokensBefore: 1000,
          timestamp: at,
        },
        {
          type: "message",
          id: "post-reset",
          parentId: "reset",
          message: { role: "user", content: "New prompt" },
          timestamp: at,
        },
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n") + "\n",
    );
    const reset = await fx.reader.getSession(
      sessionId,
      fx.projectId,
      undefined,
      { tailTurns: 1 },
    );
    expect(summaryFields(reset)).toEqual({
      ...summaryFields(full),
      contextUsage: undefined,
    });
  },
);

it("uses complete branch evidence when the model lies beyond the bounded record scan", async () => {
  const fx = await fixture(5, "summary");
  const lines = (await fs.readFile(fx.file, "utf8")).trimEnd().split("\n");
  let parentId = "pending";
  for (let index = 0; index < 8192; index++) {
    const id = `metadata-${index}`;
    lines.push(
      JSON.stringify({
        type: "custom",
        id,
        parentId,
        customType: "fixture",
        timestamp: at,
      }),
    );
    parentId = id;
  }
  lines.push(
    JSON.stringify({
      type: "message",
      id: "penultimate",
      parentId,
      message: { role: "user", content: "One more turn" },
      timestamp: at,
    }),
    JSON.stringify({
      type: "message",
      id: "penultimate-reply",
      parentId: "penultimate",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Answer" }],
        usage: { totalTokens: 42 },
      },
      timestamp: at,
    }),
    JSON.stringify({
      type: "message",
      id: "late",
      parentId: "penultimate-reply",
      message: { role: "user", content: "Late prompt" },
      timestamp: at,
    }),
  );
  await fs.writeFile(fx.file, lines.join("\n") + "\n");
  const tail = await fx.reader.getSession(sessionId, fx.projectId, undefined, {
    tailTurns: 1,
  });
  expect(tail?.summary.model).toBe("local/vision-next");
  expect(tail?.summary.contextUsage?.inputTokens).toBe(42);
  expect(tail?.projectionTotals?.messages).toBeGreaterThan(1);
  expect(messages(tail).map((message) => message.uuid)).toEqual(["late"]);
});

it("uses the newest saved assistant model after an older explicit selection", async () => {
  const fx = await fixture(5, "summary");
  await fs.appendFile(
    fx.file,
    JSON.stringify({
      type: "message",
      id: "served",
      parentId: "pending",
      timestamp: at,
      message: {
        role: "assistant",
        provider: "local",
        model: "served-model",
        content: [{ type: "text", text: "Completed" }],
        usage: { totalTokens: 42 },
      },
    }) + "\n",
  );
  const tail = await fx.reader.getSession(sessionId, fx.projectId, undefined, {
    tailTurns: 1,
  });
  const full = await fx.reader.getSession(sessionId, fx.projectId);
  expect(tail?.summary.model).toBe("local/served-model");
  expect(summaryFields(tail)).toEqual(summaryFields(full));
  expect(messages(tail)).toEqual(messages(full).slice(-2));
});
