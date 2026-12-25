import * as path from "node:path";
import { getLogger } from "../logging/logger.js";
import { getProjectIdentityKey } from "../projects/paths.js";
import {
  type CodexRolloutDiscoveryMetadata,
  readCodexRolloutMetadata,
} from "../sessions/codex-discovery.js";
import {
  getCodexRolloutDiscoveryIdentity,
  getCodexRolloutSessionId,
} from "../utils/codexRolloutFiles.js";
import type { FileChangeEvent } from "../watcher/index.js";
import type {
  SessionDiscoveryIndex,
  SessionDiscoveryIndexRegistry,
} from "./SessionDiscoveryIndex.js";
import type { SessionIndexDirtyState } from "./session-index-dirty-state.js";
import type { SessionIndexState } from "./session-index-types.js";

/** The session index state a Codex file change reads and marks. */
interface CodexFileChangeState {
  dirtyState: SessionIndexDirtyState;
  indexCache: ReadonlyMap<string, SessionIndexState>;
  lastFullValidationAt: ReadonlyMap<string, number>;
  dataDir: string;
  sessionDiscoveryIndexRegistry: SessionDiscoveryIndexRegistry;
}

export function handleCodexFileChange(
  event: FileChangeEvent,
  state: CodexFileChangeState,
): void {
  const sessionId = getCodexRolloutSessionId(event.relativePath);
  if (!sessionId) {
    state.dirtyState.markMatchingScopesDirty(
      "codex::",
      state.indexCache.keys(),
      state.lastFullValidationAt.keys(),
    );
    return;
  }

  if (
    state.dirtyState.markLoadedCodexSessionDirty(
      state.indexCache,
      sessionId,
      event.changeType,
    )
  ) {
    return;
  }

  void resolveAndMarkCodexFileChange(event, sessionId, state);
}

async function resolveAndMarkCodexFileChange(
  event: FileChangeEvent,
  sessionId: string,
  state: CodexFileChangeState,
): Promise<void> {
  try {
    const resolved = await resolveCodexFileChange(
      event,
      state.dataDir,
      state.sessionDiscoveryIndexRegistry,
    );
    if (resolved && !resolved.isSubagent) {
      state.dirtyState.markCodexScopeDirty(
        resolved.scopeKey,
        resolved.sessionId,
        event.changeType,
      );
      return;
    }
  } catch (error) {
    getLogger().debug(
      { err: error, filePath: event.path },
      "[SessionIndexService] Failed to resolve Codex file change",
    );
  }

  if (
    !state.dirtyState.markLoadedCodexSessionDirty(
      state.indexCache,
      sessionId,
      event.changeType,
    )
  ) {
    state.dirtyState.markMatchingScopesDirty(
      "codex::",
      state.indexCache.keys(),
      state.lastFullValidationAt.keys(),
    );
  }
}

async function resolveCodexFileChange(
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
