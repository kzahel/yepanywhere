import { toUrlProjectId } from "@yep-anywhere/shared";
import { expect, it, vi } from "vitest";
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
