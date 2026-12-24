import { createHash } from "node:crypto";
import { open, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import {
  type NativeSessionRef,
  nativeSessionRef,
  type ProviderChildSessionSummary,
  parseNativeSessionId,
  truncateSessionTitle,
} from "@yep-anywhere/shared";
import { getProjectIdentityKey } from "../projects/paths.js";
import { isCompressedCodexRolloutPath } from "../utils/codexRolloutFiles.js";
import { codexChildName } from "./codex-child-transcript.js";
import type {
  CodexSessionFile,
  CodexSharedScanCacheEntry,
} from "./codex-shared-scan-cache.js";

export function materializeNativeChildren(
  parentId: string,
  entry: CodexSharedScanCacheEntry,
  anchors?: ReadonlyMap<string, string | null>,
  historical?: ReadonlyMap<string, string | undefined>,
): ProviderChildSessionSummary[] {
  const children: ProviderChildSessionSummary[] = [];
  for (const child of entry.sessions.values()) {
    if (child.parentThreadId !== parentId) continue;
    const toolUseId = anchors?.get(child.id) ?? historical?.get(child.id);
    const name = codexChildName(child);
    children.push({
      id: child.id,
      parentSessionId: parentId,
      ...(toolUseId ? { toolUseId } : {}),
      ...(name ? { title: truncateSessionTitle(name) } : {}),
      ...(child.agentRole ? { agentType: child.agentRole.slice(0, 256) } : {}),
      ...(child.spawnDepth !== undefined
        ? { spawnDepth: child.spawnDepth }
        : {}),
      updatedAt: new Date(child.mtime).toISOString(),
    });
  }
  return children;
}

/** Children and a version that ignores activity times. */
export function snapshotNativeChildren(
  parent: NativeSessionRef,
  entry: CodexSharedScanCacheEntry,
  anchors: ReadonlyMap<string, string | null>,
  historicalAnchors: ReadonlyMap<string, string | undefined>,
) {
  const children = materializeNativeChildren(
    parent.id,
    entry,
    anchors,
    historicalAnchors,
  ).map((summary) => ({
    native: nativeSessionRef(
      "codex",
      parent.storageScope,
      parseNativeSessionId(summary.id),
    ),
    summary,
    metadataAvailable: !!summary.toolUseId,
    version: "",
  }));
  for (const child of children) {
    const { updatedAt: _activity, ...summary } = child.summary;
    child.version = createHash("sha256")
      .update(JSON.stringify({ native: child.native, summary }))
      .digest("hex");
  }
  children.sort((a, b) => a.native.id.localeCompare(b.native.id));
  const state = entry.incomplete ? ("partial" as const) : ("complete" as const);
  return {
    state,
    children,
    version: createHash("sha256")
      .update(
        JSON.stringify({
          state,
          children: children.map(
            ({ native, summary: { updatedAt: _activity, ...summary } }) => ({
              native,
              summary,
            }),
          ),
        }),
      )
      .digest("hex"),
  };
}

/** Read one child's own header, proving it is the file the locator named. */
export async function readNativeChildPoint(
  source: {
    parent: NativeSessionRef;
    sessionsDir: string;
    projectIdentityKey?: string;
    readFreshSessionMeta(filePath: string): Promise<CodexSessionFile | null>;
  },
  path: string,
  id: string,
) {
  parseNativeSessionId(id);
  const physical = await realpath(path);
  const suffix = relative(source.parent.storageScope, physical);
  if (
    !suffix ||
    suffix === ".." ||
    suffix.startsWith(`..${sep}`) ||
    isAbsolute(suffix)
  )
    throw new Error("Codex child locator escaped native scope");
  const lexical = join(source.sessionsDir, suffix);
  if ((await realpath(lexical)) !== physical)
    throw new Error("Codex child source root changed");
  const before = await stat(physical);
  if (isCompressedCodexRolloutPath(physical))
    throw new Error("Codex native spawn locator requires a plain rollout");
  const handle = await open(physical, "r");
  let terminated = false;
  try {
    const bytes = Buffer.alloc(4096);
    for (let offset = 0; offset < 1024 * 1024; offset += bytes.length) {
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, offset);
      if (bytes.subarray(0, bytesRead).includes(10)) {
        terminated = true;
        break;
      }
      if (bytesRead < bytes.length) break;
    }
  } finally {
    await handle.close();
  }
  if (!terminated) throw new Error("Codex native metadata is incomplete");
  const session = await source.readFreshSessionMeta(lexical);
  const after = await stat(physical);
  if (
    !session ||
    session.id !== id ||
    before.dev !== after.dev ||
    before.ino !== after.ino ||
    (source.projectIdentityKey &&
      getProjectIdentityKey(session.cwd) !== source.projectIdentityKey)
  )
    throw new Error("Codex child locator metadata mismatch");
  return {
    session,
    proof: JSON.stringify([
      physical,
      before.dev,
      before.ino,
      session.id,
      session.cwd,
      session.parentThreadId,
      session.isSubagent,
      session.agentPath,
      session.agentNickname,
      session.agentRole,
      session.spawnDepth,
    ]),
  };
}
