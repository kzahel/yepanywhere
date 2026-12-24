import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  readLinesBackward,
  TRANSCRIPT_TAIL_POINT_BYTE_BUDGET,
} from "../../sessions/transcript-tail.js";
import type { ProviderCommandResult, SDKMessage } from "../types.js";
import type { AntigravityRuntime } from "./antigravity-runtime.js";

async function readPosition(path: string, after?: number) {
  const end = await stat(path).then(
    (info) => info.size,
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return 0;
      throw error;
    },
  );
  if (!end) return { index: -1, checkpoint: false };
  let latest: number | undefined;
  for await (const batch of readLinesBackward(path, {
    endByte: end,
    maxBytes: TRANSCRIPT_TAIL_POINT_BYTE_BUDGET,
  })) {
    for (const line of batch.lines.reverse()) {
      let step: unknown;
      try {
        step = JSON.parse(line);
      } catch {
        continue;
      }
      if (!step || typeof step !== "object" || !("step_index" in step))
        continue;
      const index = step.step_index;
      if (typeof index !== "number" || !Number.isSafeInteger(index)) continue;
      latest ??= index;
      if (after === undefined || index <= after)
        return { index: latest, checkpoint: false };
      if (
        "type" in step &&
        step.type === "CHECKPOINT" &&
        "status" in step &&
        step.status === "DONE" &&
        "source" in step &&
        step.source === "SYSTEM"
      )
        return { index: latest, checkpoint: true };
    }
    if (batch.reachedStart && latest !== undefined)
      return { index: latest, checkpoint: false };
  }
  return undefined;
}

const NATIVE_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function transcriptPath(scope: string, id: string) {
  return join(
    dirname(scope),
    "brain",
    id,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
}

/**
 * Confirms a `/compact <instructions>` sent as an ordinary turn. `agy`
 * writes its CHECKPOINT, then answers the instructions in the same prompt,
 * for as long as the model works. The boundary is published, settled, once
 * the checkpoint is in the log, so the compaction completes there and the
 * rest is the turn it is. A turn that never checkpoints publishes nothing,
 * and a queued compaction then fails on the turn's result.
 */
export function watchCheckpoint(
  text: string,
  { storageScope }: { storageScope: string },
  id: string,
) {
  if (!/^\/compact\s+\S/.test(text) || !NATIVE_ID.test(id)) return undefined;
  const path = transcriptPath(storageScope, id);
  const start = readPosition(path).catch(() => undefined);
  let reading: Promise<void> | undefined;
  let confirmed = false;
  const check = (publish: (message: SDKMessage) => void) =>
    (reading ??= (async () => {
      const before = await start;
      const after =
        before && (await readPosition(path, before.index).catch(() => {}));
      if (!after?.checkpoint || confirmed) return;
      confirmed = true;
      publish({
        type: "system",
        subtype: "compact_boundary",
        compact_settled: true,
        uuid: randomUUID(),
        session_id: id,
      });
    })().finally(() => {
      reading = undefined;
    }));
  return {
    /** On each update of the turn, until the checkpoint is seen. */
    observe(publish: (message: SDKMessage) => void) {
      if (!confirmed && !reading) void check(publish);
    },
    /** Before the turn's result: a last look, after any read in flight. */
    async settle(publish: (message: SDKMessage) => void) {
      await reading;
      if (!confirmed) await check(publish);
    },
  };
}

/** A native prompt can end normally even when it did not compact. */
export async function compactAntigravity(
  runtime: AntigravityRuntime,
  scope: string,
  id: string,
  argument: string,
): Promise<ProviderCommandResult> {
  if (!NATIVE_ID.test(id))
    return {
      handled: true,
      error: "Antigravity has no valid native session ID",
    };
  const path = transcriptPath(scope, id);
  const before = await readPosition(path).catch(() => undefined);
  if (!before)
    return {
      handled: true,
      error: "Cannot confirm the native compaction starting point",
    };
  const text = argument ? `/compact ${argument}` : "/compact";
  try {
    const result = await runtime.call<{ stopReason?: string }>(
      "session/prompt",
      { sessionId: id, prompt: [{ type: "text", text }] },
      0,
    );
    if (result?.stopReason !== "end_turn")
      return { handled: true, error: "Antigravity did not finish compaction" };
    const after = await readPosition(path, before.index);
    if (after?.checkpoint) return { handled: true, completion: "completed" };
    if (after)
      return {
        handled: true,
        error: "Antigravity did not record a new compaction checkpoint",
      };
  } catch {
    // An interrupted transport can lose the reply after native compaction.
  }
  return {
    handled: true,
    uncertain: true,
    error: "Antigravity compaction outcome is unconfirmed",
  };
}
