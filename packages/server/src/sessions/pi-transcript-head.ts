import { open } from "node:fs/promises";
import type { PiSessionEntry } from "@yep-anywhere/shared/pi-schema";
import { piEntry, piModelFromPath, piPromptTitle } from "./pi-transcript.js";

export const PI_HEAD_BYTES = 64 * 1024;

export async function readPiTranscriptHead(
  filePath: string,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const file = await open(filePath, "r").catch(() => undefined);
  if (!file) return;
  try {
    const { size } = await file.stat();
    const buffer = Buffer.alloc(Math.min(size, PI_HEAD_BYTES));
    let filled = 0;
    while (filled < buffer.length) {
      signal?.throwIfAborted();
      const { bytesRead } = await file.read(
        buffer,
        filled,
        buffer.length - filled,
        filled,
      );
      if (!bytesRead) break;
      filled += bytesRead;
    }
    signal?.throwIfAborted();
    const complete = size <= filled;
    const end = complete ? filled : buffer.lastIndexOf(0x0a, filled - 1) + 1;
    const lines = buffer
      .toString("utf8", 0, end)
      .replace(/^\uFEFF/, "")
      .split("\n");
    let header: Extract<PiSessionEntry, { type: "session" }> | undefined;
    let title: string | null | undefined;
    const modelEntries: PiSessionEntry[] = [];
    for (const line of lines) {
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        continue;
      }
      const candidate = value as typeof header;
      if (candidate?.type === "session" && typeof candidate.cwd === "string")
        header ??= candidate;
      const entry = piEntry(value);
      if (!entry) continue;
      if (
        entry.type === "model_change" ||
        (entry.type === "message" && entry.message?.role === "assistant")
      )
        modelEntries.push(entry);
      if (
        title === undefined &&
        entry.type === "message" &&
        entry.message?.role === "user"
      )
        title = piPromptTitle(entry.message.content);
    }
    if (typeof header?.cwd !== "string" || !header.cwd) return;
    // EOF without a prompt settles an empty head, unless its last line was provisional.
    if (
      title === undefined &&
      complete &&
      (filled === 0 || buffer[filled - 1] === 0x0a)
    )
      title = null;
    return {
      cwd: header.cwd,
      createdAt: header.timestamp,
      model: piModelFromPath(modelEntries),
      title,
    };
  } finally {
    await file.close();
  }
}
