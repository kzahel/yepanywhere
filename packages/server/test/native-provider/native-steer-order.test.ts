import { expect, it, onTestFinished } from "vitest";
import {
  type ApiConversation,
  createConversationRead,
} from "../../src/core-api/conversation.js";
import { ConversationSubscriptions } from "../../src/conversation/conversation-subscriptions.js";
import { createProviderConversationSource } from "../../src/conversation/provider-conversation-source.js";
import { readOwnedFile } from "./actions.js";
import { nativeFixture } from "./fixture.js";
import { findNativeFile, historyReader } from "./history.js";
import { nativeExecutable } from "./runtimes.js";
import { providers } from "./selection.js";

const steerId = "22222222-2222-4222-8222-222222222222";

/** Prose by row, so a reply shows under the prompt it follows. */
const prose = (view: ApiConversation) =>
  view.messages.map(
    ({ role, content }) =>
      `${role}: ${content
        .map((part) =>
          part.kind === "text"
            ? part.text
            : part.kind === "activity"
              ? `[${part.toolCount} tools]`
              : `[${part.kind}]`,
        )
        .join(" ")}`,
  );

type Name = "claude" | "codex" | "pi";

/** v0 reads of a native session, once the provider named it. */
async function conversation(
  provider: Name,
  f: Awaited<ReturnType<typeof nativeFixture>>,
) {
  const { CLAUDE_SESSIONS_DIR, CODEX_SESSIONS_DIR, PI_SESSIONS_DIR } =
    f.environment;
  const root = {
    claude: CLAUDE_SESSIONS_DIR!,
    codex: CODEX_SESSIONS_DIR!,
    pi: PI_SESSIONS_DIR!,
  }[provider];
  const { sessionId } = f.proc;
  const reader = await historyReader(
    provider,
    f.project,
    f.environment,
    f.nativeId(),
    nativeExecutable(provider),
  );
  let stopped = false;
  const subscriptions = new ConversationSubscriptions(
    createProviderConversationSource({
      readerFactory: () => reader,
      getProcess: () => (stopped ? undefined : f.proc),
      async resolve() {
        const path = await findNativeFile(root, (name) =>
          name.endsWith(`${f.nativeId()}.jsonl`),
        );
        return path
          ? {
              sessionId,
              nativeSessionId: f.nativeId(),
              nativeStorageScope: root,
              catalogFamily: provider,
              storeKey: root,
              projectId: f.proc.projectId,
              projectPath: f.project,
              projectIdentityKey: f.project,
              updatedAt: new Date().toISOString(),
              fidelity: "tail",
              sourceVersion: "native",
              location: { kind: "file", path },
            }
          : undefined;
      },
    }),
  );
  onTestFinished(() => subscriptions.close());
  const read = createConversationRead(subscriptions);
  return {
    /** Held open, so its rows cross from live to saved in memory. */
    observe: () => {
      const stop = subscriptions.subscribe(
        { sessionId, maxMessages: 20, anchorMessageId: null },
        "observer",
        { send() {}, close() {} },
      );
      onTestFinished(() => stop());
    },
    read: (tailCompactions = "2") => read(sessionId, { tailCompactions }),
    async stop() {
      await f.stop();
      stopped = true;
    },
  };
}

// The order depends on each executable reporting that a turn took the steer,
// which an update could stop doing without failing anything else.
it.each(
  (["claude", "codex", "pi"] as const).filter((name) =>
    providers.includes(name),
  ),
)(
  "%s: v0 shows a reply in flight before the steer it does not answer",
  { timeout: 20_000 },
  async (provider) => {
    const f = await nativeFixture(provider);
    onTestFinished(() => f.close());
    const first = await f.model.next();
    first.partial("REPLY_IN_");
    await f.message((m) => JSON.stringify(m).includes("REPLY_IN_"));
    const v0 = await conversation(provider, f);
    v0.observe();

    expect(
      f.proc.queueMessage({ text: "STEER_NATIVE_INPUT", uuid: steerId })
        .success,
    ).toBe(true);
    first.finish("FLIGHT");
    const second = await f.model.next();
    expect(JSON.stringify(second.body)).toContain("STEER_NATIVE_INPUT");
    second.finish("STEER_ANSWERED");
    await f.output("STEER_ANSWERED");
    const expected = [
      "agent: REPLY_IN_FLIGHT",
      "user: STEER_NATIVE_INPUT",
      "agent: STEER_ANSWERED",
    ];
    expect(prose(await v0.read()).slice(-3)).toEqual(expected);
    await f.idle();
    expect(prose(await v0.read()).slice(-3)).toEqual(expected);
    await v0.stop();
    expect(prose(await v0.read())).toEqual([
      "user: INITIAL_NATIVE_INPUT",
      ...expected,
    ]);
    expect(f.model.failures).toEqual([]);
    expect(f.errors).toEqual([]);
  },
);

// Codex streams both under IDs its saved rows do not use, and records them.
it.skipIf(!providers.includes("codex"))(
  "codex: v0 shows a code-mode command and a compaction once each",
  { timeout: 20_000 },
  async () => {
    const f = await nativeFixture("codex");
    onTestFinished(() => f.close());
    readOwnedFile("codex", f.project, await f.model.next());
    (await f.model.next()).finish("FIRST_ANSWER");
    await f.output("FIRST_ANSWER");
    const v0 = await conversation("codex", f);
    v0.observe();
    await f.idle();
    const first = [
      "user: INITIAL_NATIVE_INPUT",
      "agent: [1 tools] FIRST_ANSWER",
    ];
    expect(prose(await v0.read())).toEqual(first);

    f.proc.queueMessage({
      text: "/compact",
      tempId: "compact",
      queuedCompact: { command: "compact", argument: "" },
    });
    (await f.model.next()).finish("SUMMARY");
    await f.message((m) => m.subtype === "compact_boundary");
    await f.idle();
    f.proc.queueMessage({ text: "AFTER_COMPACT", uuid: steerId });
    readOwnedFile("codex", f.project, await f.model.next());
    const last = await f.model.next();
    const second = ["user: AFTER_COMPACT", "agent: [1 tools]"];
    expect(prose(await v0.read("1"))).toEqual(second);
    last.finish("SECOND_ANSWER");
    await f.output("SECOND_ANSWER");
    await f.idle();
    const settled = [second[0], "agent: [1 tools] SECOND_ANSWER"];
    expect(prose(await v0.read("1"))).toEqual(settled);
    await v0.stop();
    expect(prose(await v0.read("1"))).toEqual(settled);
    expect(f.errors).toEqual([]);
  },
);
