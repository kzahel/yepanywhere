import { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";
import { SUPERUSER } from "../../src/auth/principal.js";
import {
  type ApiConversation,
  createConversationRead,
} from "../../src/core-api/conversation.js";
import { nativeSessionCommandOwner } from "../../src/core-api/native-session-commands.js";
import { ApiReceiptStore } from "../../src/core-api/receipt-store.js";
import { CoreApi } from "../../src/core-api/service.js";
import { SessionCommands } from "../../src/core-api/session-commands.js";
import { ConversationSubscriptions } from "../../src/experimental/conversation-subscriptions.js";
import { createProviderConversationSource } from "../../src/experimental/provider-conversation-source.js";
import { createV0Routes } from "../../src/routes/v0/index.js";
import { PiSessionCatalogAdapter } from "../../src/sessions/catalog-adapters/pi-catalog-adapter.js";
import { PiSessionReader } from "../../src/sessions/pi-reader.js";
import { migrateDiscoveryDatabase } from "../../src/storage/discovery-sqlite.js";
import { openSqliteOrThrow } from "../../src/storage/sqlite.js";
import { apiCommand } from "../support/api-command-request.js";
import { readOwnedFile } from "./actions.js";
import { nativeFixture } from "./fixture.js";
import { providers } from "./selection.js";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

describe.skipIf(!providers.includes("pi"))("native Pi through v0", () => {
  it("reads a working, compacted and stopped session over HTTP", {
    timeout: 20_000,
  }, async () => {
    const f = await nativeFixture("pi", "gentle", { piKeepRecentTokens: 0 });
    cleanup.push(() => f.close());
    const sessionsDir = f.environment.PI_SESSIONS_DIR!;
    const sessionId = f.proc.sessionId;
    const reader = new PiSessionReader({ sessionsDir, projectPath: f.project });
    let stopped = false;
    const incumbent = () => (stopped ? undefined : f.proc);
    const subscriptions = new ConversationSubscriptions(
      createProviderConversationSource({
        readerFactory: () => reader,
        getProcess: incumbent,
        async resolve(_id, signal) {
          const scan = await new PiSessionCatalogAdapter({ sessionsDir }).scan({
            catalogEpoch: "native",
            targetGeneration: 1,
            mode: { kind: "complete" },
            signal: signal ?? new AbortController().signal,
          });
          for await (const row of scan.rows)
            if (row.sessionId === f.nativeId())
              return { ...row, sessionId, nativeSessionId: f.nativeId() };
          return undefined;
        },
      }),
    );
    const database = openSqliteOrThrow(":memory:");
    migrateDiscoveryDatabase(database);
    const receipts = new ApiReceiptStore(database);
    const commands = new SessionCommands(
      "native-pi",
      receipts,
      nativeSessionCommandOwner({
        supervisor: {
          startSession: async () => {
            throw Error("Unexpected create");
          },
          getAllProcesses: () => [f.proc],
          getProcessForSession: incumbent,
        },
        globalInstructions: () => undefined,
      }),
      () => true,
    );
    cleanup.push(async () => {
      subscriptions.close();
      reader.close();
      commands.close();
      await commands.idle();
      receipts.close();
      database.close();
    });
    const app = new Hono<{ Variables: { yaPrincipal: typeof SUPERUSER } }>();
    app.use("*", async (c, next) => {
      c.set("yaPrincipal", SUPERUSER);
      await next();
    });
    app.route(
      "/v0",
      createV0Routes(
        new CoreApi("native-pi", {
          commands,
          conversation: createConversationRead(subscriptions),
          providers: async () => [],
          projects: async () => ({ items: [] }),
          sessions: async () => ({
            items: [
              {
                id: sessionId,
                projectId: "p",
                provider: "pi",
                title: null,
                state: f.proc.state.type,
                updatedAt: "",
              },
            ],
          }),
        }),
      ),
    );
    const base = `/v0/servers/self/sessions/${sessionId}`;
    async function conversation(query = ""): Promise<ApiConversation> {
      const response = await app.request(`${base}/conversation${query}`);
      expect(response.status, await response.clone().text()).toBe(200);
      return response.json();
    }
    async function input(requestId: string, body: object) {
      const response = await app.request(`${base}/inputs`, {
        method: "POST",
        ...apiCommand({ ...body, requestId }),
      });
      expect(response.status, await response.clone().text()).toBe(202);
      return ((await response.json()) as { id: string }).id;
    }
    const roles = (view: ApiConversation) =>
      view.messages.map((message) => message.role);
    const tools = {
      kind: "activity",
      summary: "1 tool call",
      toolCount: 1,
      failedToolCount: 0,
    };
    const markdown = (text: string) => ({
      kind: "text",
      format: "markdown",
      text,
    });

    readOwnedFile("pi", f.project, await f.model.next());
    const afterTool = await f.model.next();
    const working = await conversation();
    expect(working.activity).toBe("working");
    expect(roles(working)).toEqual(["user", "agent"]);
    expect(working.messages[1]).toMatchObject({
      state: "growing",
      content: [tools],
    });
    const answer = `PI_V0_ANSWER ${"Owned context. ".repeat(200)}`.trim();
    afterTool.finish(answer);
    await f.idle();
    const settled = await conversation();
    expect(settled.activity).toBe("idle");
    expect(settled.messages[0]).toMatchObject({
      id: "11111111-1111-4111-8111-111111111111",
      content: [{ kind: "text", text: "INITIAL_NATIVE_INPUT" }],
    });
    expect(settled.messages[1]?.content).toEqual([tools, markdown(answer)]);
    expect(settled.messages).toHaveLength(2);

    const compact = await input("pi-compact-0001", {
      type: "compact",
      instructions: "PI_V0_INSTRUCTIONS",
    });
    const summary = await f.model.next();
    expect(JSON.stringify(summary.body)).toContain("PI_V0_INSTRUCTIONS");
    summary.finish("PI_V0_SUMMARY");
    await expect
      .poll(() => receipts.get(compact)?.completion)
      .toBe("compacted");
    // The first turn is still in YA's replay, but belongs before the boundary.
    expect(roles(await conversation("?tailCompactions=1"))).toEqual([]);
    expect(roles(await conversation())).toEqual(["user", "agent"]);
    await input("pi-prompt-0001", { type: "prompt", text: "AFTER_COMPACT" });
    (await f.model.next()).finish("PI_V0_AFTER");
    await f.output("PI_V0_AFTER");
    await f.idle();

    const whole = await conversation();
    expect(roles(whole)).toEqual(["user", "agent", "user", "agent"]);
    expect(whole.messages.at(-1)?.content).toEqual([markdown("PI_V0_AFTER")]);
    expect(whole.coverage).toMatchObject({
      completeForRequest: true,
      earlierOutsideScope: "no",
    });
    const recent = await conversation("?tailCompactions=1");
    expect(roles(recent)).toEqual(["user", "agent"]);
    expect(recent.coverage).toMatchObject({
      earlierOutsideScope: "yes",
      limitedBy: ["compactionScope"],
    });
    expect(JSON.stringify(whole)).not.toContain("PI_V0_SUMMARY");

    await f.stop();
    stopped = true;
    const cold = await conversation();
    expect(cold.activity).toBe("unknown");
    expect(cold.messages).toEqual(whole.messages);
    expect(f.errors).toEqual([]);
    expect(f.model.failures).toEqual([]);
  });
});
