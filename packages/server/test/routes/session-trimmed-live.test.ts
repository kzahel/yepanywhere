import { toUrlProjectId } from "@yep-anywhere/shared";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { PRINCIPAL_VARIABLE } from "../../src/auth/principal.js";
import { BoundedAdmission } from "../../src/lib/boundedAdmission.js";
import {
  createSessionsRoutes,
  type SessionsDeps,
} from "../../src/routes/sessions.js";
import type {
  ISessionReader,
  LoadedSession,
} from "../../src/sessions/types.js";
import type { Message } from "../../src/supervisor/types.js";

const body = (tag: string) => `${`${tag} output line\n`.repeat(80)}`;

/** A turn as the provider streamed it, before it wrote any transcript. */
function liveHistory() {
  const row = (type: string, uuid: string | undefined, content: unknown) => ({
    type,
    ...(uuid ? { uuid } : {}),
    timestamp: "2026-12-01T00:00:00.000Z",
    message: { role: type, content },
  });
  const call = (id: string, uuid?: string) => [
    row("assistant", uuid && `${uuid}-use`, [
      {
        type: "tool_use",
        id,
        name: "Write",
        input: { file_path: `src/${id}.ts`, content: body(id) },
      },
    ]),
    row("user", uuid && `${uuid}-result`, [
      { type: "tool_result", tool_use_id: id, content: body(id) },
    ]),
  ];
  return [
    row("user", "prompt", "Go"),
    ...call("saved", "saved"),
    ...call("unnamed"),
    row("assistant", "task-use", [
      {
        type: "tool_use",
        id: "task",
        name: "TaskCreate",
        input: { subject: "First" },
      },
    ]),
    row("user", "task-result", [
      {
        type: "tool_result",
        tool_use_id: "task",
        content: "Task #1 created successfully: First",
      },
    ]),
    row("assistant", "reply", [{ type: "text", text: "**Done**" }]),
  ];
}

function routesFor(
  history: object[],
  getSession: ISessionReader["getSession"],
  deps: Partial<SessionsDeps> = {},
) {
  const process = {
    id: "proc-1",
    permissionMode: "default",
    appliedPermissionMode: "default",
    modeVersion: 0,
    startedAt: new Date(),
    state: { type: "in-turn" },
    provider: "claude",
    resolvedModel: "claude-opus-5-6",
    supportsDynamicCommands: false,
    getMessageHistory: () => history,
    getDeferredQueueSummary: () => [],
    getProviderRuntimeStatus: () => null,
  };
  return createSessionsRoutes({
    supervisor: {
      getProcessForSession: () => process,
      wasEverOwned: () => true,
    } as unknown as SessionsDeps["supervisor"],
    scanner: {
      getOrCreateProject: async (id: string) => ({
        id,
        path: "/tmp/ya-trimmed-live",
        name: "live",
        sessionDir: "/tmp/ya-trimmed-live/none",
        provider: "claude",
      }),
    } as unknown as SessionsDeps["scanner"],
    readerFactory: () => ({ getSession }) as unknown as ISessionReader,
    sessionMetadataService: {
      getMetadata: () => undefined,
      getProvider: () => "claude",
      getRecapMessages: () => [
        {
          type: "system",
          subtype: "away_summary",
          content: "Recap",
          timestamp: "2026-12-01T00:01:00.000Z",
          uuid: "recap",
          yaRecapSource: "ya-synthetic",
        },
      ],
    } as unknown as SessionsDeps["sessionMetadataService"],
    ...deps,
  });
}

it("trims and hydrates a process whose transcript does not exist yet", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: 1_796_083_200_000 });
  try {
    const history = liveHistory();
    const original = structuredClone(history);
    const routes = routesFor(history, async () => null);
    const url = `/projects/${toUrlProjectId("/tmp/ya-trimmed-live")}/sessions/sess-1`;
    const read = async (query = "") =>
      (await (await routes.request(url + query)).json()) as {
        view?: string;
        messages: Message[];
      };
    const full = await read();
    const trimmed = await read("?view=conversation");
    expect(await read()).toEqual(full);
    expect(history).toEqual(original);

    expect(full).not.toHaveProperty("view");
    expect(JSON.stringify(full)).not.toContain("_bodyTrimmed");
    expect(trimmed.view).toBe("conversation");
    const lost = trimmed.messages.filter((row) => row._bodyTrimmed);
    // Rows without a provider ID are renumbered on every read, so nothing
    // could ask for their bodies again.
    expect(lost.map((row) => row.uuid)).toEqual(["saved-use", "saved-result"]);
    expect(JSON.stringify(lost)).not.toContain("saved output line\nsaved");
    expect(trimmed.messages.filter((row) => !row._bodyTrimmed)).toEqual(
      full.messages.filter((row) => !String(row.uuid).startsWith("saved")),
    );
    expect(JSON.stringify(trimmed.messages)).toContain("_taskSnapshot");

    const named = full.messages.filter((row) => row.uuid);
    const response = await routes.request(`${url}/messages/hydrate`, {
      method: "POST",
      body: JSON.stringify({
        messageIds: [...named.map((row) => row.uuid), "gone"],
      }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      messages: named,
      missingIds: ["gone"],
    });
    expect(history).toEqual(original);
  } finally {
    vi.useRealTimers();
  }
});

it("hydrates live messages from the transcript once the provider saved it", async () => {
  const history = liveHistory();
  let saved: LoadedSession | null = null;
  const routes = routesFor(history, async () => saved);
  const url = `/projects/${toUrlProjectId("/tmp/ya-trimmed-live")}/sessions/sess-1`;
  const read = async (query = "") =>
    (await (await routes.request(url + query)).json()) as {
      messages: Message[];
    };
  const live = await read("?view=conversation");
  const lost = live.messages.flatMap((row) =>
    row._bodyTrimmed ? [String(row.uuid)] : [],
  );
  expect(lost).toEqual(["saved-use", "saved-result"]);

  // The saved rows keep the ID of the call but give its result a new one.
  const rows = history
    .filter((row) => row.uuid)
    .map((row, index, all) => ({
      ...row,
      uuid: row.uuid === "saved-result" ? "saved-result-durable" : row.uuid,
      parentUuid: index ? (all[index - 1]!.uuid ?? null) : null,
      sessionId: "sess-1",
    }))
    .map((row) =>
      row.parentUuid === "saved-result"
        ? { ...row, parentUuid: "saved-result-durable" }
        : row,
    );
  saved = {
    summary: {
      id: "sess-1",
      projectId: toUrlProjectId("/tmp/ya-trimmed-live"),
      provider: "claude",
      title: "Go",
      fullTitle: "Go",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
      messageCount: rows.length,
      ownership: { owner: "none" },
    },
    data: { provider: "claude", session: { messages: rows } },
  } as unknown as LoadedSession;
  const durable = (await read()).messages;
  const response = await routes.request(`${url}/messages/hydrate`, {
    method: "POST",
    body: JSON.stringify({ messageIds: lost }),
  });
  // The client loads the window again for the one that is gone.
  expect(await response.json()).toEqual({
    messages: durable.filter((row) => row.uuid === "saved-use"),
    missingIds: ["saved-result"],
  });
});

describe("hydration admission", () => {
  /** Routes whose provider reads wait, for viewers named by a header. */
  function held() {
    const gate = Promise.withResolvers<void>();
    const readers = new AbortController();
    const getSession = vi.fn(async () => {
      await gate.promise;
      return null;
    });
    // Resolving the session's project can itself read provider history.
    const resolve = vi.fn(async (id: string) => ({
      id,
      path: "/tmp/ya-trimmed-live",
      name: "live",
      sessionDir: "/tmp/ya-trimmed-live/none",
      provider: "claude",
    }));
    const app = new Hono<{ Variables: Record<string, unknown> }>();
    app.use("*", async (c, next) => {
      c.set(PRINCIPAL_VARIABLE, {
        kind: "limited",
        username: c.req.header("Viewer"),
      });
      await next();
    });
    app.route(
      "/",
      routesFor(liveHistory(), getSession, {
        signal: readers.signal,
        scanner: {
          getOrCreateProject: resolve,
        } as unknown as SessionsDeps["scanner"],
      }),
    );
    const ask = async (viewer: string, signal?: AbortSignal) =>
      (
        await app.request(
          `/projects/${toUrlProjectId("/tmp/ya-trimmed-live")}/sessions/sess-1/messages/hydrate`,
          {
            method: "POST",
            headers: { Viewer: viewer },
            body: JSON.stringify({ messageIds: ["saved-use"] }),
            signal,
          },
        )
      ).status;
    return { gate, readers, getSession, resolve, ask };
  }
  const nine = (ask: () => Promise<number>) =>
    Array.from({ length: 9 }, () => ask());

  it("keeps places for other viewers and refuses before reading anything", async () => {
    const { gate, getSession, resolve, ask } = held();
    const first = nine(() => ask("ann"));
    await vi.waitFor(() => expect(getSession).toHaveBeenCalledTimes(2));
    expect(await ask("ann")).toBe(429);
    const second = nine(() => ask("ben"));
    await new Promise(setImmediate);
    expect(await ask("cat")).toBe(429);
    // Only the two that hold a slot resolved a project.
    expect(resolve).toHaveBeenCalledTimes(2);
    gate.resolve();
    expect(new Set(await Promise.all([...first, ...second]))).toEqual(
      new Set([200]),
    );
    expect(await ask("ann")).toBe(200);
  });

  it("ends queued requests when the server closes its readers", async () => {
    const { gate, readers, getSession, resolve, ask } = held();
    const running = [ask("ann"), ask("ann")];
    await vi.waitFor(() => expect(getSession).toHaveBeenCalledTimes(2));
    const queued = [ask("ann"), ask("ben")];
    await new Promise(setImmediate);
    readers.abort();
    // Both the queued ones, now, and the running ones once their read ends.
    expect(await Promise.all(queued)).toEqual([503, 503]);
    gate.resolve();
    expect(await Promise.all(running)).toEqual([503, 503]);
    expect(await ask("ann")).toBe(503);
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it("does nothing for a client that leaves as its turn comes", async () => {
    const { gate, resolve, ask } = held();
    gate.resolve();
    const leaving = new AbortController();
    const acquire = BoundedAdmission.prototype.acquire;
    const handoff = vi
      .spyOn(BoundedAdmission.prototype, "acquire")
      .mockImplementationOnce(async function (this: BoundedAdmission, ...args) {
        const slot = await acquire.apply(this, args);
        leaving.abort();
        return slot;
      });
    try {
      expect(await ask("ann", leaving.signal)).toBe(499);
      expect(resolve).not.toHaveBeenCalled();
      // It gave its slot and its place back.
      expect(await Promise.all(nine(() => ask("ann")))).toEqual(
        Array.from({ length: 9 }, () => 200),
      );
    } finally {
      handoff.mockRestore();
    }
  });
});
