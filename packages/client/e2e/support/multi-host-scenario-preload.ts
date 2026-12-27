/**
 * Server preload for the multi-host workspace E2E (docs/tactical/203,
 * Slice 4). Loaded with `--import` into a `USE_MOCK_SDK=true` fixture server
 * after the TypeScript loader, it replaces the mock Claude provider's turn
 * loop with prompt-selected synthetic turns, so a real server, relay and
 * browser exercise live Inbox tiers without a model:
 *
 * - `[scenario:approval]` requests Bash approval through the server's real
 *   tool-approval path (`Needs Attention`), then completes once answered.
 * - `[scenario:stream]` emits a partial reply and holds the turn open
 *   (`Active`) until the session is aborted, publishing a `session-updated`
 *   event for it on the server's own event bus every
 *   {@link STREAM_CHUNK_INTERVAL_MS}. Clients receive those through their
 *   activity stream over the relay for as long as the turn runs. (Transcript
 *   appends would depend on the platform file watcher's coalescing, which on
 *   macOS delivers them seconds apart.)
 * - `[scenario:held]` replies and holds the turn open (`Active`), silently:
 *   only a further message makes it reply again, which makes it the most
 *   recently updated session.
 * - anything else replies once and ends the turn.
 *
 * Fixture-only: no production entry imports this module.
 */
import { randomUUID } from "node:crypto";
import { MockServerClaudeProvider } from "../../../server/src/sdk/mock.js";
import { MessageQueue } from "../../../server/src/sdk/messageQueue.js";
import type {
  AgentSession,
  StartSessionOptions,
} from "../../../server/src/sdk/providers/types.js";
import type { SDKMessage } from "../../../server/src/sdk/types.js";
import {
  EventBus,
  type SessionUpdatedEvent,
} from "../../../server/src/watcher/EventBus.js";
import {
  FLEET_LAUNCH_SCENARIO,
  MULTI_HOST_APPROVAL_DONE,
  MULTI_HOST_APPROVAL_SCENARIO,
  MULTI_HOST_HELD_SCENARIO,
  MULTI_HOST_REPLY,
  MULTI_HOST_STREAM_PARTIAL,
  MULTI_HOST_STREAM_SCENARIO,
} from "./multi-host-scenarios.js";

const STREAM_CHUNK_INTERVAL_MS = 120;
/** Bounds an abandoned turn's updates (about 72 s). */
const STREAM_CHUNK_LIMIT = 600;

/**
 * The server's activity bus: the instance that publishes process and status
 * changes (a provider watcher registry owns another, private one).
 */
let activityBus: EventBus | null = null;
const emit = EventBus.prototype.emit;
EventBus.prototype.emit = function captureActivityBus(event) {
  if (
    !activityBus &&
    (event.type === "process-state-changed" ||
      event.type === "session-status-changed")
  ) {
    activityBus = this;
  }
  emit.call(this, event);
};

/** Publishes paced live updates until `signal` aborts or the limit. */
async function streamLiveUpdates(
  sessionId: string,
  cwd: string,
  signal: AbortSignal,
): Promise<void> {
  const projectId = Buffer.from(cwd).toString(
    "base64url",
  ) as SessionUpdatedEvent["projectId"];
  for (let chunk = 1; chunk <= STREAM_CHUNK_LIMIT; chunk += 1) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, STREAM_CHUNK_INTERVAL_MS);
      signal.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
    });
    if (signal.aborted) return;
    const now = new Date().toISOString();
    activityBus?.emit({
      type: "session-updated",
      sessionId,
      projectId,
      updatedAt: now,
      lastAgentText: `${MULTI_HOST_STREAM_PARTIAL} (${chunk})`,
      timestamp: now,
    });
  }
}

function assistantText(sessionId: string, text: string): SDKMessage {
  return {
    type: "assistant",
    uuid: randomUUID(),
    session_id: sessionId,
    message: { role: "assistant", content: [{ type: "text", text }] },
  };
}

MockServerClaudeProvider.prototype.startSession = async function startSession(
  options: StartSessionOptions,
): Promise<AgentSession> {
  const queue = new MessageQueue();
  const input = queue[Symbol.asyncIterator]();
  const lifetime = new AbortController();
  const sessionId =
    options.resumeSessionId ??
    options.newSessionId ??
    `mock-session-${Date.now()}`;
  let turn = 0;

  async function* messages(): AsyncIterableIterator<SDKMessage> {
    yield { type: "system", subtype: "init", session_id: sessionId };
    if (options.initialMessage) queue.push(options.initialMessage);
    while (!lifetime.signal.aborted) {
      const next = await input.next();
      if (next.done || lifetime.signal.aborted) break;
      if (next.value.uuid)
        options.onNativeInputConsumed?.(sessionId, next.value.uuid);
      const prompt = JSON.stringify(next.value);
      turn += 1;

      if (prompt.includes(FLEET_LAUNCH_SCENARIO)) {
        const { launchFleetChildren } = await import("./fleet-inbox-launch.js");
        await launchFleetChildren(options, sessionId);
      }

      if (prompt.includes(MULTI_HOST_APPROVAL_SCENARIO)) {
        const toolUseId = `toolu_multi_host_${turn}`;
        const toolInput = {
          command: "echo multi-host-approved",
          description: "Synthetic multi-host approval",
        };
        yield {
          type: "assistant",
          uuid: randomUUID(),
          session_id: sessionId,
          message: {
            role: "assistant",
            content: [
              { type: "text", text: "This step needs your approval." },
              {
                type: "tool_use",
                id: toolUseId,
                name: "Bash",
                input: toolInput,
              },
            ],
          },
        };
        const decision = (await options.onToolApproval?.("Bash", toolInput, {
          signal: lifetime.signal,
        })) ?? { behavior: "allow" as const };
        if (lifetime.signal.aborted) break;
        const allowed = decision.behavior === "allow";
        yield {
          type: "user",
          uuid: randomUUID(),
          session_id: sessionId,
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: toolUseId,
                content: allowed ? "multi-host-approved" : "denied",
                is_error: !allowed,
              },
            ],
          },
        };
        yield assistantText(
          sessionId,
          allowed ? MULTI_HOST_APPROVAL_DONE : "Synthetic approval denied",
        );
        yield { type: "result", session_id: sessionId };
        continue;
      }

      if (prompt.includes(MULTI_HOST_STREAM_SCENARIO)) {
        yield assistantText(sessionId, `${MULTI_HOST_STREAM_PARTIAL}…`);
        void streamLiveUpdates(sessionId, options.cwd, lifetime.signal);
        // The turn stays in progress until the session is aborted.
        await new Promise<void>((resolve) => {
          if (lifetime.signal.aborted) resolve();
          lifetime.signal.addEventListener("abort", () => resolve(), {
            once: true,
          });
        });
        break;
      }

      if (prompt.includes(MULTI_HOST_HELD_SCENARIO)) {
        while (!lifetime.signal.aborted) {
          yield assistantText(sessionId, MULTI_HOST_REPLY);
          const more = await input.next();
          if (more.done) break;
          if (more.value.uuid)
            options.onNativeInputConsumed?.(sessionId, more.value.uuid);
        }
        break;
      }

      yield assistantText(sessionId, MULTI_HOST_REPLY);
      yield { type: "result", session_id: sessionId };
    }
  }

  return {
    iterator: messages(),
    queue,
    abort: async () => {
      lifetime.abort();
      await input.return?.();
    },
    isProcessAlive: () => !lifetime.signal.aborted,
  };
};
