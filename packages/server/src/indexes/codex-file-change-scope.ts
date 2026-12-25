import * as path from "node:path";
import { getProjectIdentityKey } from "../projects/paths.js";
import {
  type CodexRolloutDiscoveryMetadata,
  readCodexRolloutMetadata,
} from "../sessions/codex-discovery.js";
import { getCodexRolloutDiscoveryIdentity } from "../utils/codexRolloutFiles.js";
import type { FileChangeEvent } from "../watcher/index.js";
import type {
  SessionDiscoveryIndex,
  SessionDiscoveryIndexRegistry,
} from "./SessionDiscoveryIndex.js";

export async function resolveCodexFileChange(
  event: FileChangeEvent,
  dataDir: string,
  sessionDiscoveryIndexRegistry: SessionDiscoveryIndexRegistry,
): Promise<{
  sessionId: string;
  scopeKey: string;
  isSubagent: boolean;
} | null> {
  const sessionsDir = getCodexSessionsDirForEvent(event);
  const discoveryIndex = getCodexDiscoveryIndex(
    sessionsDir,
    dataDir,
    sessionDiscoveryIndexRegistry,
  );
  const identity = getCodexRolloutDiscoveryIdentity(sessionsDir, event.path);

  if (event.changeType === "delete") {
    const record =
      await discoveryIndex.getRecord<CodexRolloutDiscoveryMetadata>(
        identity.shardKey,
        identity.key,
      );
    if (!record) return null;
    await discoveryIndex.removeRecord(identity.shardKey, identity.key);
    void discoveryIndex.flush();
    return codexMetadataToDirtyScope(sessionsDir, record.metadata);
  }

  const metadata = await readCodexRolloutMetadata({
    sessionsDir,
    filePath: event.path,
    discoveryIndex,
  });
  void discoveryIndex.flush();
  if (!metadata) return null;
  return codexMetadataToDirtyScope(sessionsDir, metadata);
}

function codexMetadataToDirtyScope(
  sessionsDir: string,
  metadata: CodexRolloutDiscoveryMetadata,
): { sessionId: string; scopeKey: string; isSubagent: boolean } {
  return {
    sessionId: metadata.id,
    scopeKey: `codex::${sessionsDir}::${getProjectIdentityKey(metadata.cwd)}`,
    isSubagent: metadata.isSubagent,
  };
}

function getCodexDiscoveryIndex(
  sessionsDir: string,
  dataDir: string,
  sessionDiscoveryIndexRegistry: SessionDiscoveryIndexRegistry,
): SessionDiscoveryIndex {
  const resolvedSessionsDir = path.resolve(sessionsDir);
  return sessionDiscoveryIndexRegistry.getOrCreate({
    baseDir: path.join(dataDir, "session-discovery"),
    provider: "codex",
    sourceRoot: resolvedSessionsDir,
  });
}

function getCodexSessionsDirForEvent(event: FileChangeEvent): string {
  const relativeDir = path.dirname(event.relativePath.replace(/\\/g, "/"));
  let current = path.resolve(path.dirname(event.path));
  if (relativeDir === ".") return current;

  for (const _segment of relativeDir.split("/")) {
    current = path.dirname(current);
  }
  return current;
}
