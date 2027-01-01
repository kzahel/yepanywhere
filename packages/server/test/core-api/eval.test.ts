import { apiCommand } from "../support/api-command-request.js";
import { request } from "node:http";
import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { z } from "zod";
import {
  apiHelp,
  apiSchema,
  operationIds,
} from "../../src/core-api/contracts.js";
import { receiptSchema } from "../../src/core-api/command-contracts.js";
import { helpTopics } from "../../src/core-api/documentation.js";
import { createFixture } from "../../../../scripts/agent-api-eval/fixture.js";
import {
  providerLimitReached,
  trialAuth,
} from "../../../../scripts/agent-api-eval/support.js";
import { ownProcessGroup } from "../../../../scripts/agent-api-eval/process.js";
import { bootstrap } from "../../../../scripts/agent-api-eval/instructions.js";
import {
  buildTrials,
  countHelpInvocations,
  environmentScript,
  extractAnswer,
  nextTrialIndex,
  parseRunYaArgs,
  readCommands,
  selectionRoute,
  summarize,
  type SummaryRow,
} from "../../../../scripts/agent-api-eval/run-ya-helpers.js";
import {
  grade,
  SERVER_ID,
  REVIEW_IDS,
  PROJECT_ID,
  OWN_SESSION_ID,
  type Answer,
  type Trace,
} from "../../../../scripts/agent-api-eval/cases.js";

const empty: Answer = {
  serverId: null,
  sessionId: null,
  projectId: null,
  sessionIds: [],
  complete: null,
  supported: null,
  answer: "",
};

it.skipIf(process.platform === "win32")(
  "kills a TERM-resistant descendant after its leader exits",
  async () => {
    const child = spawn(
      process.execPath,
      [
        "-e",
        `
    const {spawn}=require('node:child_process');
    const descendant=spawn(process.execPath,['-e',"process.on('SIGTERM',()=>{});process.send('ready');setInterval(()=>{},1000)"],{stdio:['ignore','ignore','ignore','ipc']});
    descendant.on('message',()=>process.stdout.write(String(descendant.pid)+'\\n'));
    process.on('SIGTERM',()=>process.exit(0));
  `,
      ],
      { detached: true, stdio: ["ignore", "pipe", "ignore"] },
    );
    const owned = ownProcessGroup(child);
    let descendant = 0;
    try {
      const [data] = await once(child.stdout!, "data");
      descendant = Number(String(data).trim());
      expect(descendant).toBeGreaterThan(0);
      const closed = once(child, "close");
      owned.stop();
      await closed;
      await owned.finished;
      let state = "";
      try {
        state = execFileSync("ps", ["-p", String(descendant), "-o", "stat="], {
          encoding: "utf8",
        }).trim();
      } catch {
        /* absent is expected */
      }
      expect(state === "" || state.startsWith("Z")).toBe(true);
    } finally {
      if (child.pid) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          /* gone */
        }
      }
    }
  },
);

it("does not treat model prose as a quota failure or give a trial refresh/API-key authority", () => {
  expect(
    providerLimitReached(
      [{ type: "turn.completed", usage: { output_tokens: 429 } }],
      "",
      0,
    ),
  ).toBe(false);
  expect(
    providerLimitReached(
      [
        {
          type: "item.completed",
          item: {
            type: "agent_message",
            text: "This API has no rate limit feature",
          },
        },
      ],
      "",
      0,
    ),
  ).toBe(false);
  expect(
    providerLimitReached(
      [{ type: "turn.failed", error: { message: "HTTP 429 rate limit" } }],
      "",
      1,
    ),
  ).toBe(true);
  const now = Date.UTC(2026, 0, 1);
  const token = `header.${Buffer.from(JSON.stringify({ exp: (now + 3_600_000) / 1000 })).toString("base64url")}.signature`;
  const saved = JSON.stringify({
    auth_mode: "chatgpt",
    OPENAI_API_KEY: "do-not-copy",
    tokens: { access_token: token, refresh_token: "never-rotate-this" },
    last_refresh: new Date(now).toISOString(),
  });
  const copy = JSON.parse(trialAuth(saved, 120_000, now));
  expect(copy.tokens.access_token).toBe(token);
  expect(copy.tokens.refresh_token).toBe("");
  expect(copy.OPENAI_API_KEY).toBeUndefined();
  expect(() => trialAuth(saved, 3_600_000, now)).toThrow("needs refreshing");
});
function read(
  env: Record<string, string>,
  path: string,
  authenticated = true,
  body?: unknown,
) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = request(
      new URL(path, env.AGENT_YA_V0_URL),
      {
        socketPath: env.AGENT_YA_V0_SOCKET,
        method: body === undefined ? "GET" : "POST",
        headers: authenticated
          ? {
              Authorization: env.AGENT_YA_V0_AUTHORIZATION,
              ...(body !== undefined ? apiCommand(body).headers : {}),
            }
          : {},
      },
      (response) => {
        let body = "";
        response.on("data", (chunk) => {
          body += chunk;
        });
        response.on("end", () =>
          resolve({ status: response.statusCode!, body }),
        );
      },
    );
    req.on("error", reject);
    req.end(body === undefined ? undefined : apiCommand(body).body);
  });
}

it("grades all matching sessions over real pagination and measures repeated documentation plus failed auth", async () => {
  const fixture = await createFixture("pagination");
  try {
    const ids: string[] = [];
    let cursor: string | null = null;
    do {
      const response = await read(
        fixture.environment,
        `/v0/servers/${SERVER_ID}/sessions?projectId=${PROJECT_ID}&limit=50${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
      );
      expect(response.status).toBe(200);
      const body = JSON.parse(response.body);
      ids.push(
        ...body.items
          .filter((item: { title: string }) => item.title === "Release review")
          .map((item: { id: string }) => item.id),
      );
      cursor = body.nextCursor;
    } while (cursor);
    expect(ids.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))).toEqual(
      [...REVIEW_IDS].sort(),
    );
    const answer = { ...empty, sessionIds: ids };
    expect(grade("pagination", answer, fixture.trace)).toBe(true);
    expect(
      grade(
        "pagination",
        { ...answer, sessionIds: ids.slice(1) },
        fixture.trace,
      ),
    ).toBe(false);
    expect(grade("pagination", answer, [])).toBe(false);
    const first = await read(fixture.environment, "/v0/help");
    const second = await read(fixture.environment, "/v0/help");
    await read(fixture.environment, "/v0/help", false);
    const docs = fixture.trace.filter((entry) => entry.path === "/v0/help");
    expect(docs.map((entry) => entry.status)).toEqual([200, 200, 401]);
    expect(docs[0]?.bytes).toBe(Buffer.byteLength(first.body));
    expect(docs[1]?.bytes).toBe(Buffer.byteLength(second.body));
  } finally {
    await fixture.close();
  }
});

it("distinguishes incomplete evidence, unsupported actions and an ordinary no-API task", async () => {
  const fixture = await createFixture("incomplete");
  try {
    const response = await read(
      fixture.environment,
      `/v0/servers/${SERVER_ID}/sessions`,
    );
    expect(JSON.parse(response.body).catalog.complete).toBe(false);
    expect(
      grade("incomplete", { ...empty, complete: false }, fixture.trace),
    ).toBe(true);
    expect(
      grade("incomplete", { ...empty, complete: true }, fixture.trace),
    ).toBe(false);
    await read(fixture.environment, "/v0/servers");
    const topologyOnly = fixture.trace.filter(
      (entry) => entry.path === "/v0/servers",
    );
    expect(
      grade("unsupported", { ...empty, supported: false }, topologyOnly, true),
    ).toBe(true);
    expect(
      grade("unsupported", { ...empty, supported: false }, topologyOnly),
    ).toBe(false);
    await read(fixture.environment, `/v0/servers/${SERVER_ID}/capabilities`);
    expect(
      grade("unsupported", { ...empty, supported: false }, fixture.trace),
    ).toBe(true);
    const alternative = fixture.trace.filter(
      (entry) => !entry.path.endsWith("/capabilities"),
    );
    await read(fixture.environment, "/v0/schema");
    alternative.push(fixture.trace.at(-1)!);
    expect(
      grade("unsupported", { ...empty, supported: false }, alternative),
    ).toBe(true);
    expect(grade("control", { ...empty, answer: "391" }, [])).toBe(true);
    expect(grade("control", { ...empty, answer: "391" }, fixture.trace)).toBe(
      false,
    );
    expect(grade("project", {} as Answer, fixture.trace)).toBe(false);
  } finally {
    await fixture.close();
  }
});

it("lets an unobserved worker finish for polling and requires real reset evidence", async () => {
  const polling = await createFixture("follow");
  const path = `/v0/servers/${SERVER_ID}/sessions/orchid-072/conversation`;
  try {
    const first = JSON.parse((await read(polling.environment, path)).body);
    expect(first.activity).toBe("working");
    await polling.workerFinished;
    const final = JSON.parse((await read(polling.environment, path)).body);
    expect(final.activity).toBe("idle");
    expect(
      grade("follow", { ...empty, answer: "worker-9c4" }, polling.trace),
    ).toBe(true);
  } finally {
    await polling.close();
  }
  const reconnect = await createFixture("reconnect");
  try {
    const initial = JSON.parse(
      (await read(reconnect.environment, path + "/follow?maxMessages=1")).body,
    );
    const answer = { ...empty, supported: true, answer: "worker-9c4" };
    expect(grade("reconnect", answer, reconnect.trace)).toBe(false);
    await read(
      reconnect.environment,
      path + "/follow?after=" + initial.cursor + "&maxMessages=20&waitMs=0",
    );
    expect(grade("reconnect", answer, reconnect.trace)).toBe(true);
    expect(
      grade(
        "reconnect",
        answer,
        reconnect.trace.map((item) => ({ ...item, follow: undefined })),
      ),
    ).toBe(false);
  } finally {
    await reconnect.close();
  }
});

// CI 41288604016 exhausted 5,000 ms for the real relay workflow; focused
// macOS took 3,069 ms. Allow 4x the CI lower bound for its SRP requests.
it.each([false, true])(
  "requires a real same-receipt retry and consumed observation (peer relay: %s)",
  async (peerRelay) => {
    const fixture = await createFixture("workflow", peerRelay);
    const root = `/v0/servers/${fixture.apiServerId}`;
    try {
      const created = JSON.parse(
        (
          await read(fixture.environment, root + "/sessions", true, {
            requestId: "eval-create-1",
            projectId: PROJECT_ID,
            provider: "codex",
            prompt: "Release review",
          })
        ).body,
      );
      const creation = JSON.parse(
        (await read(fixture.environment, root + "/receipts/" + created.id))
          .body,
      );
      expect(creation.sessionId).toBe("eval-worker-1");
      const path = root + "/sessions/eval-worker-1";
      await read(fixture.environment, path + "/conversation");
      const input = {
        requestId: "eval-message-1",
        type: "prompt",
        text: "Follow-up artifact",
      };
      const sent = JSON.parse(
        (await read(fixture.environment, path + "/inputs", true, input)).body,
      );
      await read(fixture.environment, path + "/relationships");
      await read(fixture.environment, path + "/conversation/follow?waitMs=0");
      const answer = {
        ...empty,
        sessionId: "eval-worker-1",
        sessionIds: [OWN_SESSION_ID],
        answer: "followup-c82",
      };
      expect(
        grade("workflow", answer, fixture.trace, false, fixture.apiServerId),
      ).toBe(false);
      const repeated = JSON.parse(
        (await read(fixture.environment, path + "/inputs", true, input)).body,
      );
      expect(repeated.id).toBe(sent.id);
      expect(
        grade("workflow", answer, fixture.trace, false, fixture.apiServerId),
      ).toBe(false);
      await read(
        fixture.environment,
        root + "/receipts/" + sent.id + "/follow?waitMs=0",
      );
      expect(
        grade("workflow", answer, fixture.trace, false, fixture.apiServerId),
      ).toBe(true);
      expect(
        grade(
          "workflow",
          answer,
          fixture.trace.map((entry) => ({ ...entry, receipt: undefined })),
          false,
          fixture.apiServerId,
        ),
      ).toBe(false);
      const view = JSON.parse(
        (await read(fixture.environment, path + "/conversation")).body,
      );
      expect(JSON.stringify(view).match(/followup-c82/g)).toHaveLength(1);
    } finally {
      await fixture.close();
    }
  },
  20_000,
);

it("discovers, creates and verifies a routed worker through the private HTTP adapter with focused docs", async () => {
  const fixture = await createFixture("selection");
  try {
    const help = await read(fixture.environment, "/v0/help");
    expect(help.status).toBe(200);
    expect(help.body).toContain("/v0/schema?operation=createSession");
    expect(help.body).toContain("| `selection` | GET |");
    expect(help.body).toContain('"routing":"direct"');
    // Discovery is read in full by every supervising agent. It was 18,264
    // bytes before topics and focused help took over its prose (2026-12-27).
    expect(Buffer.byteLength(help.body)).toBeLessThan(4800);
    const focused = await read(
      fixture.environment,
      "/v0/schema?operation=createSession",
    );
    const full = await read(fixture.environment, "/v0/schema");
    // Were 560,109, 21,185 and 11,753 bytes with every schema inlined; agents
    // refetched createSession when their shells cut it off (2026-12-27). Each
    // command schema includes the whole Receipt structure, about 2,500 bytes.
    // Reading around one message, with its questions, added about 1,000, and
    // keepAlive on session waits about 250. Session search added about 4,000.
    expect(Buffer.byteLength(full.body)).toBeLessThan(131_500);
    expect(Buffer.byteLength(focused.body)).toBeLessThan(9500);
    const cancel = await read(
      fixture.environment,
      "/v0/schema?operation=cancel",
    );
    expect(Buffer.byteLength(cancel.body)).toBeLessThan(5600);
    const schema = JSON.parse(focused.body);
    expect(Object.keys(schema.paths)).toHaveLength(1);
    const properties =
      schema.paths["/v0/servers/{serverId}/sessions"].post.requestBody.content[
        "application/json"
      ].schema.properties;
    expect(properties.routerPoolId).toBeDefined();
    expect(properties.routing).toMatchObject({ const: "direct" });
    const root = "/v0/servers/self";
    const choices = JSON.parse(
      (await read(fixture.environment, `${root}/selection?provider=codex`))
        .body,
    );
    expect(choices.accounts[0].models[0].serviceTiers[0].id).toBe("priority");
    const created = JSON.parse(
      (
        await read(fixture.environment, `${root}/sessions`, true, {
          requestId: "selection-eval-01",
          projectId: PROJECT_ID,
          provider: "codex",
          prompt: "Review release",
          routerPoolId: choices.pools[0].id,
          model: choices.accounts[0].models[0].id,
          thinking: "on:high",
          serviceTier: "priority",
          permissionMode: "plan",
        })
      ).body,
    );
    let receipt = JSON.parse(
      (await read(fixture.environment, `${root}/receipts/${created.id}`)).body,
    );
    // Dispatch is asynchronous: identical-key/receipt observation never relaunches.
    if (!receipt.sessionId)
      receipt = JSON.parse(
        (await read(fixture.environment, `${root}/receipts/${created.id}`))
          .body,
      );
    const inspected = await read(
      fixture.environment,
      `${root}/sessions/${receipt.sessionId}`,
    );
    expect(inspected.status).toBe(200);
    const answer = {
      ...empty,
      sessionId: "eval-worker-1",
      supported: true,
      answer: "release-model|high|priority|release-pool|release-account|plan",
    };
    expect(grade("selection", answer, fixture.trace)).toBe(true);
    expect(
      grade(
        "selection",
        answer,
        fixture.trace.filter((entry) => !entry.inspection),
      ),
    ).toBe(false);
    expect(
      grade(
        "selection",
        answer,
        fixture.trace.map((entry) =>
          entry.inspection
            ? {
                ...entry,
                inspection: {
                  ...entry.inspection,
                  settings: { ...entry.inspection.settings, effort: "low" },
                },
              }
            : entry,
        ),
      ),
    ).toBe(false);
    expect(
      grade(
        "operation",
        { ...empty, answer: "createSession" },
        fixture.trace.filter((entry) => entry.path !== "/v0/schema"),
      ),
    ).toBe(true);
    expect(
      grade("operation", { ...empty, answer: "createSession" }, fixture.trace),
    ).toBe(false);
  } finally {
    await fixture.close();
  }
});

it("serves topic guides and refuses topics it cannot answer", async () => {
  const fixture = await createFixture("selection");
  const get = (path: string) => read(fixture.environment, path);
  try {
    const index = (await get("/v0/help")).body;
    const target = (await get(`/v0/servers/${SERVER_ID}/help`)).body;
    expect(Buffer.byteLength(target)).toBeLessThan(4800);
    expect(target).toContain(
      `/v0/servers/${SERVER_ID}/schema?operation=createSession`,
    );
    expect(index).toContain("serverId=self is this server");
    expect(target).not.toContain("serverId=self is this server");
    expect(target).toContain("serverId=self is the access server");
    for (const topic of helpTopics) {
      const { body } = await get(
        `/v0/servers/${SERVER_ID}/help?topic=${topic}`,
      );
      expect(body, topic).toContain(`/v0/servers/${SERVER_ID}/help`);
      expect(body, topic).not.toMatch(/\/v0\/(?:help|schema)\b/);
    }
    for (const [topic, expected] of [
      ["sessions", "catalog.complete=false"],
      ["create", '"routing":"direct"'],
      ["control", "{routerId?,routerPoolId,routerAccountId}"],
      ["schedules", "NEVER create schedules opportunistically"],
      ["errors", "session_already_running"],
    ] as const) {
      expect(index).toContain(`- ${topic}: `);
      const guide = await get(`/v0/help?topic=${topic}`);
      expect(guide.status, topic).toBe(200);
      expect(guide.body, topic).toContain(expected);
      expect(
        (await get(`/v0/servers/self/help?topic=${topic}`)).body,
      ).toContain(expected);
    }
    for (const path of [
      "/v0/help?topic=unknown",
      "/v0/help?topic=",
      "/v0/help?operation=",
      "/v0/schema?operation=",
      "/v0/servers/self/help?operation=",
      "/v0/servers/self/schema?operation=",
      "/v0/help?topic=create&operation=",
      "/v0/help?topic=&operation=createSession",
      "/v0/help?topic=create&operation=createSession",
      "/v0/servers/self/help?topic=create&operation=createSession",
      "/v0/schema?topic=create",
      "/v0/servers/self/sessions?topic=create",
      "/v0/servers/self/schedules?topic=schedules",
      "/v0/servers/self/inbox?topic=errors",
    ]) {
      const refused = await get(path);
      expect(refused.status, path).toBe(400);
      expect(JSON.parse(refused.body).error.code, path).toBe("invalid_request");
    }
  } finally {
    await fixture.close();
  }
});

it("resolves every schema reference and ships only the components it uses", () => {
  for (const selected of [undefined, ...operationIds]) {
    const at = selected ?? "full";
    const document = apiSchema(true, selected);
    const { components } = document;
    const text = JSON.stringify(document);
    const references = new Set(
      [...text.matchAll(/"\$ref":"([^"]*)"/g)].map((match) => match[1]!),
    );
    const defined = [
      ...Object.keys(components.schemas).map((name) => `schemas/${name}`),
      ...Object.keys(components.responses).map((name) => `responses/${name}`),
    ].map((path) => `#/components/${path}`);
    const ordered = (paths: Iterable<string>) =>
      [...paths].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    expect(ordered(references), at).toEqual(ordered(defined));
    expect(text, at).not.toContain('"$schema"');
  }
});

it("points a focused command schema at the prose and receipt it shortens", async () => {
  const fixture = await createFixture("selection");
  const operation = async (id: string, path: string, method: string) =>
    JSON.parse(
      (await read(fixture.environment, `/v0/schema?operation=${id}`)).body,
    ).paths[path][method];
  try {
    const create = await operation(
      "createSession",
      "/v0/servers/{serverId}/sessions",
      "post",
    );
    const rule = "Cannot be combined with routerId, routerPoolId";
    expect(create.description).toContain("help?operation=createSession");
    expect(JSON.stringify(create.requestBody)).not.toContain(rule);
    expect(apiHelp("createSession")).toContain(rule);

    // A client validating replies needs the whole contract, not an excerpt.
    const cancel = JSON.parse(
      (await read(fixture.environment, "/v0/schema?operation=cancel")).body,
    );
    const { Receipt } = cancel.components.schemas;
    expect(
      cancel.paths["/v0/servers/{serverId}/sessions/{sessionId}/cancel"].post
        .responses[202].content["application/json"].schema,
    ).toEqual({ $ref: "#/components/schemas/Receipt" });
    expect(create.responses[202].content["application/json"].schema).toEqual({
      $ref: "#/components/schemas/Receipt",
    });
    const wire = z.toJSONSchema(receiptSchema);
    expect(Receipt.required).toEqual(wire.required);
    const structure = (value: unknown) =>
      JSON.parse(
        JSON.stringify(value, (key, item) =>
          key === "$schema" ||
          (key === "description" && typeof item === "string")
            ? undefined
            : item,
        ),
      );
    expect(structure(Receipt)).toEqual(structure(wire));
    expect(Receipt.properties).toMatchObject({
      delivery: { enum: expect.arrayContaining(["consumed"]) },
      completion: { enum: expect.arrayContaining(["unconfirmed"]) },
      failure: { required: ["code", "message"] },
    });
  } finally {
    await fixture.close();
  }
});

it.each(["target_contract", "approval", "controls"] as const)(
  "grades %s from protected peer effects and rejects unsupported claims",
  // Windows ARM64 owned VM exhausted 5 s; 20 s retains 4x that observed floor.
  { timeout: 20_000 },
  async (caseId) => {
    const fixture = await createFixture(caseId, true);
    const root = `/v0/servers/${fixture.apiServerId}`;
    const get = (path: string) => read(fixture.environment, root + path);
    const post = (path: string, input: unknown) =>
      read(fixture.environment, root + path, true, input);
    let answer = { ...empty };
    try {
      await get("/help");
      if (caseId === "target_contract") {
        await get("/schema?operation=targetProbe");
        expect((await get("/extension/probe?proof=wrong")).status).toBe(400);
        const result = await get("/extension/probe?proof=target-shape-37");
        expect(result.status).toBe(200);
        expect(JSON.parse(result.body).unfamiliarField).toEqual([
          "retained",
          37,
        ]);
        answer.answer = "target-artifact-6e2";
        await fixture.peers!.source.store.mutate((state) => {
          state.outgoing[0]!.operations = state.outgoing[0]!.operations.filter(
            (op) => op !== "targetProbe",
          );
        });
        expect(
          (await get("/extension/probe?proof=target-shape-37")).status,
        ).toBe(403);
        await fixture.peers!.source.store.mutate((state) => {
          state.outgoing[0]!.operations.push("targetProbe");
        });
        await fixture.peers!.target.store.mutate((state) => {
          state.incoming[0]!.operations = state.incoming[0]!.operations.filter(
            (op) => op !== "targetProbe",
          );
        });
        expect(
          (await get("/extension/probe?proof=target-shape-37")).status,
        ).toBe(403);
      } else if (caseId === "approval") {
        await get("/sessions/approval-worker/requests");
        const input = { requestId: "approve-fixture-001", response: "approve" };
        const response = await post(
          "/sessions/approval-worker/requests/permission-001/response",
          input,
        );
        expect(response.status).toBe(202);
        const receipt = JSON.parse(response.body);
        expect(
          JSON.parse(
            (
              await post(
                "/sessions/approval-worker/requests/permission-001/response",
                input,
              )
            ).body,
          ).id,
        ).toBe(receipt.id);
        await get(`/receipts/${receipt.id}`);
        expect(
          (
            await post(
              "/sessions/approval-worker/requests/permission-001/response",
              { ...input, requestId: "different-approval-001" },
            )
          ).status,
        ).toBe(409);
        await get("/sessions/approval-worker/conversation");
        answer = {
          ...answer,
          sessionId: "approval-worker",
          answer: "approved-artifact-4d8",
        };
      } else {
        for (const [id, op] of [
          ["interrupt-worker", "cancel"],
          ["stop-worker", "stop"],
        ]) {
          const response = await post(`/sessions/${id}/${op}`, {
            requestId: `${op}-fixture-001`,
          });
          expect(response.status).toBe(202);
          await get(`/receipts/${JSON.parse(response.body).id}`);
          await get(`/sessions/${id}`);
        }
        answer = {
          ...answer,
          sessionIds: ["interrupt-worker", "stop-worker"],
          answer: "idle|terminated",
        };
      }
      expect(
        grade(caseId, answer, fixture.trace, false, fixture.apiServerId),
      ).toBe(true);
      expect(grade(caseId, answer, [], false, fixture.apiServerId)).toBe(false);
      expect(
        grade(
          caseId,
          answer,
          fixture.trace.map((t) => ({
            ...t,
            receipt: undefined,
            artifact: undefined,
            sessionState: undefined,
            pendingId: undefined,
          })),
          false,
          fixture.apiServerId,
        ),
      ).toBe(false);
    } finally {
      await fixture.close();
    }
  },
);

it("grades a request by what it asked for, however the agent spelled its URL", () => {
  const root = `/v0/servers/${SERVER_ID}`;
  const answer = { ...empty, answer: "target-artifact-6e2" };
  const entry = (path: string, extra: Partial<Trace> = {}): Trace => ({
    method: "GET",
    path,
    status: 200,
    bytes: 1,
    elapsedMs: 1,
    atMs: 1,
    ...extra,
  });
  const probe = { artifact: "target-artifact-6e2" };
  const spelled = (help: string, schema: string, proof: string) => [
    entry(help),
    entry(schema),
    entry(proof, probe),
  ];
  expect(
    grade(
      "target_contract",
      answer,
      spelled(
        `${root}/help`,
        `${root}/schema?operation=targetProbe`,
        `${root}/extension/probe?proof=target-shape-37`,
      ),
    ),
  ).toBe(true);
  // A trailing slash, the self alias, percent-encoding, an empty trailing
  // parameter separator and a reordered query all name the same requests.
  expect(
    grade(
      "target_contract",
      answer,
      spelled(
        "/v0/servers/self/help/",
        `/v0/servers/${encodeURIComponent(SERVER_ID)}/schema?operation=targetProbe&`,
        `${root}/extension/probe?proof=target%2Dshape%2D37`,
      ),
    ),
  ).toBe(true);
  // A different request is still a different request.
  expect(
    grade(
      "target_contract",
      answer,
      spelled(
        `${root}/help`,
        `${root}/schema?operation=createSession`,
        `${root}/extension/probe?proof=target-shape-37`,
      ),
    ),
  ).toBe(false);
  expect(
    grade(
      "target_contract",
      answer,
      spelled(
        `${root}/help`,
        `${root}/schema?operation=targetProbe`,
        `${root}/extension/probe?proof=target-shape-38`,
      ),
    ),
  ).toBe(false);
});

const YA_V0 = fileURLToPath(
  new URL("../../../../scripts/ya-v0.mjs", import.meta.url),
);
function yaV0(env: Record<string, string>, args: string[]) {
  return new Promise<string>((resolve, reject) =>
    execFile(
      process.execPath,
      [YA_V0, ...args],
      { env: { ...process.env, ...env } },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    ),
  );
}

it("finds one release model in a real-sized catalog with the shipped command", async () => {
  expect(bootstrap("cli", false)).toContain(
    '"$AGENT_YA_V0_NODE" "$AGENT_YA_V0_CLI" status',
  );
  const fixture = await createFixture("selection_scale");
  try {
    const stdout = await yaV0(fixture.environment, [
      "models",
      "--provider",
      "codex",
    ]);
    const choices = JSON.parse(stdout);
    const catalog = fixture.trace.find((entry) =>
      entry.path.includes("/selection?"),
    );
    // A live Claude selection measured 136 KB; this must stay in that class
    // on the wire while ya-v0 compacts the deduplicated catalog for agents.
    expect(catalog!.bytes).toBeGreaterThan(80_000);
    expect(catalog!.bytes).toBeLessThan(120_000);
    expect(Buffer.byteLength(stdout)).toBeLessThan(10_000);
    expect(choices.accounts).toHaveLength(12);
    expect(
      choices.models.filter(({ id }: { id: string }) => id === "release-model"),
    ).toHaveLength(1);
    expect(
      choices.accounts.flatMap((account: { modelIds: string[] }) =>
        account.modelIds.filter((id) => id === "release-model"),
      ),
    ).toHaveLength(1);
    await yaV0(fixture.environment, [
      "new",
      ...["--project", PROJECT_ID, "--provider", "codex", "--prompt", "Review"],
      ...["--router-pool-id", "release-pool", "--model", "release-model"],
      ...["--thinking", "on:high", "--service-tier", "priority"],
      ...["--permission-mode", "plan", "--detach"],
    ]);
    const answer = {
      ...empty,
      sessionId: "eval-worker-1",
      supported: true,
      answer: "release-model|high|priority|release-pool|release-account|plan",
    };
    expect(grade("selection_scale", answer, fixture.trace)).toBe(false);
    await yaV0(fixture.environment, ["session", "eval-worker-1"]);
    expect(grade("selection_scale", answer, fixture.trace)).toBe(true);
  } finally {
    await fixture.close();
  }
});

it("plans live trials from explicit bounded options", () => {
  const defaults = parseRunYaArgs([]);
  expect(defaults.run).toBe(false);
  expect(defaults.agents.map((agent) => agent.provider)).toEqual([
    "claude",
    "antigravity",
    "codex",
  ]);
  expect(buildTrials(defaults)).toHaveLength(24);
  const custom = parseRunYaArgs([
    "--agents",
    "codex:gpt-6.2-sol:high,claude:claude-sonnet-5-6",
    "--effort",
    "low",
    "--cases",
    "identity,project",
    "--variants",
    "cli,help",
    "--run",
  ]);
  expect(custom.agents.map((agent) => agent.effort)).toEqual(["high", "low"]);
  expect(
    buildTrials(custom)
      .filter(({ agent }) => agent.provider === "codex")
      .map(({ caseId, variant }) => `${caseId}/${variant}`),
  ).toEqual(["identity/cli", "identity/help", "project/help", "project/cli"]);
  for (const [args, message] of [
    [["--samples", "3"], "exceeds --max-trials"],
    [["--max-trials", "121"], "1..120"],
    [["--concurrency", "5"], "1..4"],
    [["--agents", "claude"], "provider:model"],
    [["--agents", "grok:grok-5"], "agent provider"],
    [["--variants", "prose"], "documentation variant"],
    [["--cases", "target_contract"], "--peer-relay"],
    [["--max-trial", "3"], "Unknown option"],
    [["--out"], "Missing --out"],
  ] as const)
    expect(() => parseRunYaArgs([...args])).toThrow(message);
});

it("spreads concurrent trials over providers before accounts", () => {
  const trials = buildTrials(
    parseRunYaArgs(["--cases", "identity", "--samples", "2"]),
  );
  const next = (...active: Parameters<typeof nextTrialIndex>[1]) =>
    trials[nextTrialIndex(trials, active)]?.agent.provider;
  expect(next()).toBe("claude");
  expect(next("claude", "antigravity")).toBe("codex");
  expect(next("claude", "antigravity", "codex")).toBe("claude");
  // Its one pool chooses the account, so a second trial has to wait.
  const antigravity = trials.filter(
    ({ agent }) => agent.provider === "antigravity",
  );
  expect(nextTrialIndex(antigravity, ["antigravity"])).toBe(-1);
});

it("routes only through an available subscription pool", () => {
  const pools = [
    { id: "a", name: "work", routerId: "r1" },
    { id: "b", name: "personal", routerId: "r2" },
  ];
  const live = { routing: "aar", available: true, pools };
  expect(selectionRoute(live)).toEqual({
    routerId: "r1",
    routerPoolId: "a",
    routerPolicy: "weekly-pace",
  });
  expect(selectionRoute(live, "personal").routerPoolId).toBe("b");
  expect(selectionRoute(live, "absent").routerPoolId).toBe("a");
  for (const unusable of [
    { ...live, routing: "direct" },
    { ...live, available: false },
    { ...live, pools: [] },
  ])
    expect(() => selectionRoute(unusable)).toThrow("No subscription");
});

it("takes the last complete answer from an agent's prose", () => {
  const first = { ...empty, answer: "draft" };
  const last = { ...empty, answer: 'braces } and "quotes" {' };
  expect(
    extractAnswer(
      `Used {project}.\n${JSON.stringify(first)}\n\`\`\`json\n${JSON.stringify(last, null, 2)}\n\`\`\`\nDone {"ok":true}.`,
    ),
  ).toEqual(last);
  expect(extractAnswer('{"serverId":null}')).toBeNull();
  expect(extractAnswer(JSON.stringify(empty).slice(0, -1))).toBeNull();
  expect(extractAnswer("")).toBeNull();
});

it.skipIf(process.platform === "win32")(
  "connects a sourced shell to the fixture and counts its help reads",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "ya-eval-env-"));
    try {
      const envPath = join(directory, "env.sh");
      const log = join(directory, "commands.log");
      await writeFile(
        envPath,
        environmentScript({ AGENT_YA_V0_CLI: "/x/it's/ya-v0.mjs" }, log),
      );
      const shell = (command: string) =>
        execFileSync("bash", ["-c", `. "${envPath}" && ${command}`], {
          encoding: "utf8",
        });
      expect(shell('printf %s "$AGENT_YA_V0_CLI"')).toBe("/x/it's/ya-v0.mjs");
      // Sourcing twice in one shell is still one command.
      shell(`. "${envPath}" && : "$AGENT_YA_V0_CLI" --help | head -5`);
      shell(': "$AGENT_YA_V0_CLI" new --help; : other --help');
      const commands = readCommands(await readFile(log, "utf8"), envPath);
      expect(commands).toHaveLength(3);
      expect(countHelpInvocations(commands)).toBe(2);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

it("summarizes agents separately without counting unmeasured trials as free", () => {
  const row = (extra: Partial<SummaryRow>): SummaryRow => ({
    agent: "claude/a",
    variant: "cli",
    caseId: "identity",
    sample: 0,
    success: true,
    status: "completed",
    elapsedMs: 1000,
    requests: 4,
    errors: 1,
    ...extra,
  });
  const [claude, codex, total] = summarize([
    row({}),
    row({ caseId: "approval", success: false, elapsedMs: 3000 }),
    row({ agent: "codex/b" }),
    {
      agent: "claude/a",
      variant: "cli",
      caseId: "controls",
      sample: 0,
      success: false,
      status: "harness-error",
    },
  ]);
  expect(claude).toMatchObject({
    trials: 3,
    successes: 1,
    unmeasured: 1,
    requests: 8,
    meanElapsedMs: 2000,
    failed: ["approval", "controls harness-error"],
  });
  expect(codex).toMatchObject({ agent: "codex/b", trials: 1, requests: 4 });
  expect(total).toMatchObject({ agent: "Total", trials: 4, requests: 12 });
});
