import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PiSessionEntrySchema } from "@yep-anywhere/shared/pi-schema";
import {
  getMessageIds,
  type Message,
} from "@yep-anywhere/shared/transcript/message";
import { isUserPromptMessage } from "@yep-anywhere/shared/transcript/messageProjection";
import { afterEach, expect, it } from "vitest";
import { createConversationRead } from "../../src/core-api/conversation.js";
import { ConversationSubscriptions } from "../../src/conversation/conversation-subscriptions.js";
import { createProviderConversationSource } from "../../src/conversation/provider-conversation-source.js";
import {
  extractLiveMedia,
  extractNativeMedia,
} from "../../src/media/media-index-extraction.js";
import { PiSessionCatalogAdapter } from "../../src/sessions/catalog-adapters/pi-catalog-adapter.js";
import { forkPiSessionFile } from "../../src/sessions/pi-fork.js";
import { PiSessionReader } from "../../src/sessions/pi-reader.js";
import { readOwnedFile } from "./actions.js";
import { nativeFixture } from "./fixture.js";
import { providers } from "./selection.js";

type Fixture = Awaited<ReturnType<typeof nativeFixture>>;

const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const REFUSAL =
  "Unexpected reasoning effort high. Supported types are xhigh (default), medium, and low.";

/** A recognizable UUID, so a leak into a model request is easy to see. */
const id = (n: number) => `5a5a5a5a-0000-4000-8000-00000000000${n}`;

let fixture: Fixture | undefined;
const closers: Array<() => void> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) close();
  await fixture?.close();
  fixture = undefined;
});

const send = (f: Fixture, n: number, text: string, steer = false) =>
  expect(
    f.proc.queueMessage({
      text,
      uuid: id(n),
      ...(steer ? { metadata: { deliveryIntent: "steer" } } : {}),
    }).success,
  ).toBe(true);

/** Queue a steer and wait until pi holds it. */
async function steer(f: Fixture, n: number, text: string) {
  const session = f.session;
  await expect(session.steer!({ text, uuid: id(n) })).resolves.toBe(true);
}

async function entries(f: Fixture) {
  const { filePath } = await f.source();
  const lines = (await readFile(filePath, "utf8")).trimEnd().split("\n");
  return {
    filePath,
    // The schema scripts/validate-jsonl.ts checks files against.
    nodes: lines.map((line) => PiSessionEntrySchema.parse(JSON.parse(line))),
  };
}

async function savedPrompts(f: Fixture) {
  const loaded = await f.history();
  if (loaded?.data.provider !== "pi") throw Error("Expected Pi history");
  return (loaded.data.session.messages as Message[]).filter(
    isUserPromptMessage,
  );
}

function expectNoIdentityInRequests(f: Fixture) {
  const bodies = JSON.stringify(f.model.requests.map(({ body }) => body));
  expect(bodies).not.toMatch(/5a5a5a5a|yaMessageId|yaInputMessageIds/);
  expect(bodies).not.toContain("yep-anywhere-user-turn");
}

it.skipIf(!providers.includes("pi"))(
  "saves every kind of Pi turn under the UUID YA showed it with",
  { timeout: 20_000 },
  async () => {
    const f = await nativeFixture("pi", "gentle", {
      launch: {
        effort: "high",
        initialMessage: {
          text: "Look at this",
          uuid: id(1),
          images: [`data:image/png;base64,${PNG}`],
        },
      },
    });
    fixture = f;

    // An effort refusal: pi saves the prompt twice, on two branches.
    (await f.model.next()).fail(400, REFUSAL);
    (await f.model.next()).finish("FIRST_DONE");
    await f.output("FIRST_DONE");
    await f.idle();

    // A follow-up with two steers, which pi delivers at two tool boundaries.
    send(f, 2, "same words");
    const working = await f.model.next();
    await steer(f, 3, "same words");
    await steer(f, 4, "second steer");
    readOwnedFile("pi", f.project, working);
    readOwnedFile("pi", f.project, await f.model.next());
    (await f.model.next()).finish("SECOND_DONE");
    await f.output("SECOND_DONE");
    await f.idle();

    // Of two steers, pi has delivered one when the turn is interrupted. The
    // other goes out joined to the next prompt.
    send(f, 5, "third prompt");
    const interrupted = await f.model.next();
    await steer(f, 6, "delivered steer");
    await steer(f, 7, "held steer");
    readOwnedFile("pi", f.project, interrupted);
    const cancelled = await f.model.next();
    expect(await f.proc.interrupt()).toBe(true);
    await cancelled.cancelled;
    await f.idle();
    send(f, 8, "carry on");
    const last = await f.model.next();

    const sessionsDir = f.environment.PI_SESSIONS_DIR!;
    const reader = new PiSessionReader({ sessionsDir, projectPath: f.project });
    let owned = true;
    const subscriptions = new ConversationSubscriptions(
      createProviderConversationSource({
        readerFactory: () => reader,
        getProcess: () => (owned ? f.proc : undefined),
        async resolve() {
          const scan = await new PiSessionCatalogAdapter({ sessionsDir }).scan({
            catalogEpoch: "native",
            targetGeneration: 1,
            mode: { kind: "complete" },
            signal: new AbortController().signal,
          });
          for await (const row of scan.rows)
            if (row.sessionId === f.nativeId())
              return {
                ...row,
                sessionId: f.proc.sessionId,
                nativeSessionId: f.nativeId(),
              };
          return undefined;
        },
      }),
    );
    closers.push(() => {
      subscriptions.close();
      reader.close();
    });
    const read = createConversationRead(subscriptions);
    const v0Prompts = async () =>
      (await read(f.proc.sessionId, {})).messages
        .filter((message) => message.role === "user")
        .map((message) => message.id);

    const expected = [1, 2, 3, 4, 5, 6, 8].map(id);
    expect(await v0Prompts()).toEqual(expected);
    last.finish("LAST_DONE");
    await f.output("LAST_DONE");
    await f.idle();
    expect(await v0Prompts()).toEqual(expected);

    const shown = f.events.filter((event) =>
      isUserPromptMessage(event as Message),
    );
    const { filePath, nodes } = await entries(f);
    await f.stop();
    owned = false;
    expect(await v0Prompts()).toEqual(expected);

    const saved = await savedPrompts(f);
    expect(saved.map((message) => message.uuid)).toEqual(expected);
    expect(saved.at(-1)?.message?.content).toBe("held steer\n\ncarry on");
    expect(
      getMessageIds(saved.at(-1)!).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    ).toEqual([id(7), id(8)]);
    // Everything YA showed live resolves to a saved row by ID alone.
    const resolvable = new Set(saved.flatMap(getMessageIds));
    for (const echo of shown) expect(resolvable).toContain(echo.uuid);
    expectNoIdentityInRequests(f);

    const prompts = nodes.flatMap((node) =>
      node.type === "message" && node.message.role === "user"
        ? [{ node, id: node.message.yaMessageId }]
        : [],
    );
    expect(prompts.map((prompt) => prompt.id)).toEqual([id(1), ...expected]);

    const found = await reader.readIssueTextBatch(f.nativeId(), {
      signal: new AbortController().signal,
      maxRecords: 128,
    });
    expect(
      found.messages.flatMap((row) => (row.role === "user" ? [row.id] : [])),
    ).toEqual([id(1), ...expected]);

    // A fork anchor is a displayed ID: a steer, a joined steer, and the resent
    // copy of the refused prompt rather than the abandoned one.
    for (const [anchor, lastPrompt] of [
      [id(3), id(3)],
      [id(7), id(8)],
      [id(1), id(1)],
    ]) {
      const fork = await forkPiSessionFile({
        sourcePath: filePath,
        cwd: f.project,
        upToMessageId: anchor,
      });
      const forked = (await readFile(fork.filePath, "utf8"))
        .trimEnd()
        .split("\n")
        .map((line) => PiSessionEntrySchema.parse(JSON.parse(line)));
      const leaf = forked.at(-1);
      expect(leaf).toMatchObject({ message: { yaMessageId: lastPrompt } });
      if (anchor === id(1))
        expect(leaf).toMatchObject({ id: prompts[1]!.node.id });
    }

    const session = {
      sessionId: f.proc.sessionId,
      projectId: f.proc.projectId,
      provider: "pi" as const,
    };
    const live = extractLiveMedia(shown[0], session, new Map());
    const stored = extractNativeMedia(
      prompts[1]!.node,
      session,
      { path: filePath, offset: 0, byteLength: 1 },
      Date.now(),
      new Map(),
    );
    expect(stored).toMatchObject([
      { messageId: id(1), sourceKind: "attachment" },
    ]);
    expect(live.map((item) => item.messageId)).toEqual(live.map(() => id(1)));
    expect(f.errors).toEqual([]);
    expect(f.model.failures).toEqual([]);
  },
);

it.skipIf(!providers.includes("pi"))(
  "keeps Pi turn identity beside templates and another extension's messages",
  { timeout: 20_000 },
  async () => {
    const f = await nativeFixture("pi");
    fixture = f;
    (await f.model.next()).finish("STARTED");
    await f.output("STARTED");
    await f.idle();
    const agentDir = f.environment.PI_CODING_AGENT_DIR!;
    await mkdir(join(agentDir, "prompts"), { recursive: true });
    await mkdir(join(agentDir, "extensions"), { recursive: true });
    await writeFile(
      join(agentDir, "prompts", "review.md"),
      "Review: $ARGUMENTS",
    );
    await writeFile(
      join(agentDir, "extensions", "other.js"),
      `export default function (pi) {
        pi.on("input", async (event) => {
          if (event.source === "extension") return;
          await new Promise((resolve) => setTimeout(resolve, 5));
          if (event.text === "swallow") {
            pi.sendUserMessage("FROM_EXTENSION", { deliverAs: "steer" });
            return { action: "handled" };
          }
        });
      }`,
    );
    await f.restart({
      resumeSessionId: f.nativeId(),
      initialMessage: { text: "/review the parser", uuid: id(1) },
    });
    const working = await f.model.next();
    expect(JSON.stringify(working.body)).toContain("Review: the parser");
    // Two at once: each name must stay with its own steer.
    await Promise.all([
      steer(f, 2, "swallow"),
      steer(f, 3, "kept steer"),
      steer(f, 4, "last steer"),
    ]);
    readOwnedFile("pi", f.project, working);
    readOwnedFile("pi", f.project, await f.model.next());
    readOwnedFile("pi", f.project, await f.model.next());
    (await f.model.next()).finish("ALL_DONE");
    await f.output("ALL_DONE");
    await f.idle();
    await f.stop();

    const nodeId = expect.stringMatching(/^[0-9a-f]{8}$/);
    expect(
      (await savedPrompts(f)).map((m) => [m.message?.content, m.uuid]),
    ).toEqual([
      ["INITIAL_NATIVE_INPUT", "11111111-1111-4111-8111-111111111111"],
      ["Review: the parser", id(1)],
      ["FROM_EXTENSION", nodeId],
      ["kept steer", id(3)],
      ["last steer", id(4)],
    ]);
    await entries(f);
    expectNoIdentityInRequests(f);
    expect(f.errors).toEqual([]);
    expect(f.model.failures).toEqual([]);
  },
);

it.skipIf(!providers.includes("pi"))(
  "keeps a steer's UUID when another extension's steer overtakes it in Pi's hooks",
  { timeout: 20_000 },
  async () => {
    const f = await nativeFixture("pi");
    fixture = f;
    (await f.model.next()).finish("STARTED");
    await f.output("STARTED");
    await f.idle();
    const extensions = join(f.environment.PI_CODING_AGENT_DIR!, "extensions");
    await mkdir(extensions, { recursive: true });
    await writeFile(
      join(extensions, "slow.js"),
      `export default function (pi) {
        pi.on("input", async (event) => {
          if (event.source === "extension" || event.text !== "slow steer") return;
          pi.sendUserMessage("OVERTAKING", { deliverAs: "steer" });
          await new Promise((resolve) => setTimeout(resolve, 50));
        });
      }`,
    );
    await f.restart({
      resumeSessionId: f.nativeId(),
      initialMessage: { text: "work", uuid: id(1) },
    });
    const working = await f.model.next();
    await steer(f, 2, "slow steer");
    readOwnedFile("pi", f.project, working);
    // Pi has delivered only the extension's message when the turn is stopped.
    const cancelled = await f.model.next();
    expect(JSON.stringify(cancelled.body)).toContain("OVERTAKING");
    expect(JSON.stringify(cancelled.body)).not.toContain("slow steer");
    expect(await f.proc.interrupt()).toBe(true);
    await cancelled.cancelled;
    await f.idle();
    send(f, 3, "carry on");
    (await f.model.next()).finish("ALL_DONE");
    await f.output("ALL_DONE");
    await f.idle();
    await f.stop();

    const saved = (await savedPrompts(f)).slice(-3);
    expect(saved.map((m) => [m.message?.content, m.uuid])).toEqual([
      ["work", id(1)],
      ["OVERTAKING", expect.stringMatching(/^[0-9a-f]{8}$/)],
      ["slow steer\n\ncarry on", id(3)],
    ]);
    expect(
      getMessageIds(saved[2]!).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    ).toEqual([id(2), id(3)]);
    expect(f.errors).toEqual([]);
    expect(f.model.failures).toEqual([]);
  },
);
