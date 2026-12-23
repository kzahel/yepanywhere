import {
  mkdtemp,
  readFile,
  readdir,
  mkdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { toUrlProjectId } from "@yep-anywhere/shared";
import { z } from "zod";
import { ClaudeProvider } from "../../src/sdk/providers/claude.js";
import {
  convertNotificationToSDKMessages,
  createLiveEventState,
} from "../../src/sdk/providers/codex-live-event-conversion.js";
import {
  createPiStreamState,
  mapPiEvent,
} from "../../src/sdk/providers/pi-event-mapping.js";
import { ClaudeSessionReader } from "../../src/sessions/reader.js";
import { CodexSessionReader } from "../../src/sessions/codex-reader.js";
import { PiSessionReader } from "../../src/sessions/pi-reader.js";
import type { LoadedSession } from "../../src/sessions/types.js";
import {
  runPersistedPipeline,
  runStreamPipeline,
} from "./render-parity-harness.js";

export const captureRoot = fileURLToPath(
  new URL("../fixtures/captured/", import.meta.url),
);
const manifestSchema = z.object({
  provider: z.enum(["claude", "codex", "pi"]),
  sessionId: z.string().uuid(),
  projectPath: z.literal("/fixture/project"),
  // A real CLI driven by a scripted local model server is labelled as such:
  // the provider loop, tools and files are real, the model replies are not.
  provenance: z.enum(["sanitized-real-capture", "real-cli-scripted-model"]),
  capturedAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  platform: z.string().min(1),
  yaCommit: z.string().regex(/^[0-9a-f]{40}$/),
  providerVersion: z.string().min(1),
  sdkVersion: z.string().nullable(),
  model: z.string().min(1),
  effort: z.string().min(1),
  seam: z.string().min(1),
  requests: z.array(z.object({ message: z.string().min(1) })).min(1),
  captureScope: z.object({
    native: z.string().min(1),
    live: z.string().min(1),
    redactions: z.string().min(1),
    limitations: z.array(z.string()).min(1),
  }),
  nativeRecords: z.number().int().positive(),
  liveRecords: z.number().int().positive(),
  expected: z.object({
    userMessages: z.number().int(),
    finalTexts: z.array(z.string()),
    tools: z.array(
      z.object({
        name: z.string(),
        status: z.enum(["complete", "error"]),
        resultIncludes: z.object({
          native: z.string().min(1),
          live: z.string().min(1),
        }),
        display: z.object({
          native: z.enum(["rich", "partial"]),
          live: z.enum(["rich", "partial"]),
        }),
      }),
    ),
  }),
});

export async function discoverCaptures(root = captureRoot): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

export async function loadCapture(name: string, root = captureRoot) {
  const directory = join(root, name);
  const manifest = manifestSchema.parse(
    JSON.parse(await readFile(join(directory, "manifest.json"), "utf8")),
  );
  const readRows = async (file: string, count: number) => {
    const text = await readFile(join(directory, file), "utf8");
    if (Buffer.byteLength(text) > 512_000)
      throw new Error(`${name}/${file}: capture exceeds size budget`);
    const rows = text
      .trim()
      .split("\n")
      .map((line) => z.record(z.string(), z.unknown()).parse(JSON.parse(line)));
    if (rows.length !== count)
      throw new Error(
        `${name}/${file}: expected ${count} records, got ${rows.length}`,
      );
    return rows;
  };
  const [native, live] = await Promise.all([
    readRows("native.jsonl", manifest.nativeRecords),
    readRows("live.jsonl", manifest.liveRecords),
  ]);
  return { manifest, native, live };
}
export type Capture = Awaited<ReturnType<typeof loadCapture>>;

function nativeLayout(capture: Capture, directory: string) {
  const { provider, sessionId, capturedAt } = capture.manifest;
  const sessionsDir = join(directory, "sessions");
  if (provider === "claude")
    return {
      file: join(sessionsDir, `${sessionId}.jsonl`),
      reader: new ClaudeSessionReader({ sessionDir: sessionsDir }),
    };
  if (provider === "pi")
    return {
      // Pi's own layout: one directory per encoded cwd, `<ts>_<id>.jsonl`.
      file: join(
        sessionsDir,
        "--fixture-project--",
        `${capturedAt}T00-00-00-000Z_${sessionId}.jsonl`,
      ),
      reader: new PiSessionReader({ sessionsDir }),
    };
  return {
    file: join(
      sessionsDir,
      "2026",
      "09",
      "12",
      `rollout-2026-09-12T00-00-00-${sessionId}.jsonl`,
    ),
    reader: new CodexSessionReader({
      sessionsDir,
      dataDir: join(directory, "data"),
    }),
  };
}

/** Cold reads use only the declared recording, in disposable reader storage. */
export async function readNative(capture: Capture): Promise<LoadedSession> {
  const directory = await mkdtemp(join(tmpdir(), "ya-captured-reader-"));
  const { provider, sessionId, projectPath } = capture.manifest;
  const { file, reader } = nativeLayout(capture, directory);
  try {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(
      file,
      `${capture.native.map((row) => JSON.stringify(row)).join("\n")}\n`,
    );
    const session = await reader.getSession(
      sessionId,
      toUrlProjectId(projectPath),
    );
    if (!session)
      throw new Error(`Production reader did not load ${provider} capture`);
    return session;
  } finally {
    await reader.close();
    await rm(directory, { recursive: true, force: true });
  }
}

export async function replayNative(capture: Capture) {
  return await runPersistedPipeline(await readNative(capture));
}

/** The unfolded SDKMessages production `mapPiEvent` emits for a Pi capture. */
export function mapPiCaptureEvents(
  capture: Capture,
  end = capture.live.length,
) {
  // Pi 1.10 ends a YA turn at `agent_settled` (0.80.4+), as pi.ts selects.
  const stream = createPiStreamState("agent_settled");
  const now = Date.parse(`${capture.manifest.capturedAt}T00:00:00.000Z`);
  return capture.live
    .slice(0, end)
    .flatMap((row) =>
      mapPiEvent(
        z.object({ type: z.string() }).passthrough().parse(row),
        capture.manifest.sessionId,
        stream,
        () => now,
      ),
    ) as unknown as Array<Record<string, unknown>>;
}

/**
 * Pi publishes `_isStreaming` snapshots, a commit, and (for tools whose result
 * carries input detail, e.g. Edit's patch) a re-emitted commit, all under one
 * deterministic uuid. The client replaces a row with the same uuid in place;
 * keep the latest copy at its first position, as that replacement does.
 */
export function foldPiSnapshots(
  messages: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  const latest = new Map<unknown, Record<string, unknown>>();
  for (const message of messages) latest.set(message.uuid ?? message, message);
  return [...latest.values()];
}

/** Replay the actual adapter input, not an SDKMessage reconstructed from UI data.
 * This deliberately does not claim to exercise the provider RPC/session loop.
 */
export async function replayLive(capture: Capture, end = capture.live.length) {
  const rows = capture.live.slice(0, end);
  if (capture.manifest.provider === "claude") {
    const provider = new ClaudeProvider();
    return await runStreamPipeline(
      rows.map((row) =>
        // biome-ignore lint/complexity/useLiteralKeys: Exercise the private production conversion seam without making it public.
        provider["convertMessage"](
          row as Parameters<ClaudeProvider["convertMessage"]>[0],
        ),
      ),
    );
  }
  if (capture.manifest.provider === "pi")
    return await runStreamPipeline(
      foldPiSnapshots(mapPiCaptureEvents(capture, end)),
    );
  const state = createLiveEventState();
  const usage = new Map();
  return await runStreamPipeline(
    rows.flatMap((row) =>
      convertNotificationToSDKMessages(
        z
          .object({ method: z.string(), params: z.unknown().optional() })
          .parse(row),
        capture.manifest.sessionId,
        usage,
        state,
      ),
    ),
  );
}
