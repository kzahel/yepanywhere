import { expect, it, onTestFinished } from "vitest";
import {
  type ApiConversation,
  createConversationRead,
} from "../../src/core-api/conversation.js";
import { ConversationSubscriptions } from "../../src/experimental/conversation-subscriptions.js";
import { createProviderConversationSource } from "../../src/experimental/provider-conversation-source.js";
import { nativeFixture } from "./fixture.js";
import { findNativeFile, historyReader } from "./history.js";
import { nativeExecutable } from "./runtimes.js";
import { providers } from "./selection.js";

const steerId = "22222222-2222-4222-8222-222222222222";

/** Prose by row, so a reply shows under the prompt it follows. */
const prose = (view: ApiConversation) =>
  view.messages.map(
    ({ role, content }) =>
      `${role}: ${content.map((part) => (part.kind === "text" ? part.text : `[${part.kind}]`)).join(" ")}`,
  );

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
    const { CLAUDE_SESSIONS_DIR, CODEX_SESSIONS_DIR, PI_SESSIONS_DIR } =
      f.environment;
    const root = {
      claude: CLAUDE_SESSIONS_DIR!,
      codex: CODEX_SESSIONS_DIR!,
      pi: PI_SESSIONS_DIR!,
    }[provider];
    const { sessionId } = f.proc;
    const first = await f.model.next();
    first.partial("REPLY_IN_");
    await f.message((m) => JSON.stringify(m).includes("REPLY_IN_"));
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
    // Held open, so its rows cross from live to saved in memory.
    onTestFinished(
      subscriptions.subscribe(
        { sessionId, maxMessages: 20, anchorMessageId: null },
        "observer",
        { send() {}, close() {} },
      ),
    );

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
    expect(prose(await read(sessionId, {})).slice(-3)).toEqual(expected);
    await f.idle();
    expect(prose(await read(sessionId, {})).slice(-3)).toEqual(expected);
    await f.stop();
    stopped = true;
    expect(prose(await read(sessionId, {}))).toEqual([
      "user: INITIAL_NATIVE_INPUT",
      ...expected,
    ]);
    expect(f.model.failures).toEqual([]);
    expect(f.errors).toEqual([]);
  },
);
