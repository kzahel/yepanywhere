import type {
  AgentStatus,
  ProviderChildSessionSummary,
  NativeSessionRef,
  UrlProjectId,
} from "@yep-anywhere/shared";
import type { Message, SessionSummary } from "../supervisor/types.js";
import type {
  CurrentBranchWalk,
  GetSessionOptions,
  GetSessionSummaryOptions,
  ISessionReader,
  LoadedSession,
  RecoveredSessionLaunchSettings,
  RewindBoundRead,
  SessionListSummary,
} from "./types.js";
import { sortProviderChildSessions } from "./types.js";
import type { ProviderChildSource } from "./ProviderChildRelationshipService.js";
import { relationshipResourceKey } from "./SessionRelationshipStore.js";
import { parseNativeSessionId } from "@yep-anywhere/shared";

/**
 * One logical provider reader backed by multiple authoritative session roots.
 *
 * Readers are ordered by authority. The first root containing a session wins;
 * list operations deduplicate on the same rule. This lets project-private
 * provider state participate in ordinary YA routes without copying live JSONL.
 */
export class MergedSessionReader implements ISessionReader {
  readonly getProviderChildSource?: NonNullable<
    ISessionReader["getProviderChildSource"]
  >;
  constructor(private readonly readers: readonly ISessionReader[]) {
    if (readers.length === 0) {
      throw new Error("MergedSessionReader requires at least one reader");
    }
    if (readers.some((reader) => reader.getProviderChildSource))
      this.getProviderChildSource = (parent) => this.childSource(parent);
  }

  private childSource(
    parent: NativeSessionRef,
  ): ProviderChildSource | undefined {
    const candidates = this.readers.flatMap((reader) => {
      const source = reader.getProviderChildSource?.(parent);
      return source ? [{ reader, source }] : [];
    });
    if (!candidates.length) return undefined;
    let selected: ProviderChildSource | undefined;
    const key = (native: NativeSessionRef) =>
      relationshipResourceKey({ kind: "native", serverId: "local", native });
    const findSource = async () => {
      for (const { reader, source } of candidates) {
        if (source.isRetired?.()) continue;
        if (source.ownsNativeScope) {
          if (await source.ownsNativeScope()) return source;
        } else {
          const native = await reader.getNativeSessionRef?.(parent.id);
          if (native && key(native) === key(parent)) return source;
        }
      }
      return undefined;
    };
    return {
      owner: this,
      ownsNativeScope: async () => !!(await findSource()),
      isRetired: () =>
        selected?.isRetired?.() ??
        candidates.every(({ source }) => source.isRetired?.()),
      onRetire: (listener) => {
        const releases = candidates.flatMap(({ source }) =>
          source.onRetire ? [source.onRetire(listener)] : [],
        );
        return () => {
          for (const release of releases) release();
        };
      },
      onMetadataAvailable: (listener) => {
        const releases = candidates.flatMap(({ source }) =>
          source.onMetadataAvailable
            ? [
                source.onMetadataAvailable(() => {
                  if (source === selected) listener();
                }),
              ]
            : [],
        );
        return () => {
          for (const release of releases) release();
        };
      },
      ownsFileChange: (event) => selected?.ownsFileChange?.(event) ?? false,
      ...(candidates.some(({ source }) => source.handleFileChange)
        ? {
            handleFileChange: (
              event: import("../watcher/EventBus.js").FileChangeEvent,
            ) => selected?.handleFileChange?.(event) ?? false,
          }
        : {}),
      overlayActivity: (children) =>
        selected?.overlayActivity?.(children) ?? children,
      parentsForChanges: (ids, signal) =>
        selected?.parentsForChanges?.(ids, signal) ?? Promise.resolve([]),
      releaseObservation: () => selected?.releaseObservation?.(),
      async observe(signal, previousMetadata) {
        if (signal.aborted) throw new Error("Merged child source retired");
        selected = await findSource();
        if (signal.aborted) throw new Error("Merged child source retired");
        if (selected) {
          // A matching authority that fails cannot fall through to another
          // same-string native id in another physical namespace.
          return selected.observe(signal, previousMetadata);
        }
        throw new Error("Merged child source does not own the native scope");
      },
      async refreshMetadata(signal, previousMetadata) {
        if (signal.aborted) throw new Error("Merged child source retired");
        selected = await findSource();
        if (signal.aborted) throw new Error("Merged child source retired");
        return selected?.refreshMetadata?.(signal, previousMetadata);
      },
      isCurrent: (version) =>
        selected?.isCurrent(version) ?? Promise.resolve(false),
    };
  }

  async readIssueTextBatch(
    sessionId: string,
    options: import("./issue-text-types.js").IssueReadOptions,
  ) {
    for (const reader of this.readers) {
      const path = await reader.getSessionFilePath?.(sessionId);
      if (path && reader.readIssueTextBatch)
        return reader.readIssueTextBatch(sessionId, options);
    }
    throw new Error("Bounded issue acquisition unavailable for this session");
  }

  async readConversationRows(
    sessionId: string,
    options: import("./conversation-row-types.js").ConversationRowQuery,
  ) {
    for (const reader of this.readers) {
      const path = await reader.getSessionFilePath?.(sessionId);
      if (path && reader.readConversationRows)
        return reader.readConversationRows(sessionId, options);
    }
    throw new Error("Session source unavailable");
  }

  async close(): Promise<void> {
    await Promise.all(this.readers.map(async (reader) => reader.close?.()));
  }

  async listSessions(projectId: UrlProjectId): Promise<SessionSummary[]> {
    const byId = new Map<string, SessionSummary>();
    for (const reader of this.readers) {
      for (const summary of await reader.listSessions(projectId)) {
        if (!byId.has(summary.id)) byId.set(summary.id, summary);
      }
    }
    return [...byId.values()].sort(
      (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
    );
  }

  async getLastAgentExcerpt(sessionId: string): Promise<string | undefined> {
    for (const reader of this.readers) {
      const excerpt = await reader.getLastAgentExcerpt?.(sessionId);
      if (excerpt !== undefined) return excerpt;
    }
    return undefined;
  }

  async readRewindBound(sessionId: string): Promise<RewindBoundRead> {
    // `getSession` answers from the first root holding the session, so a
    // later root cannot answer for a transcript an earlier one holds.
    for (const reader of this.readers) {
      const read = (await reader.readRewindBound?.(sessionId)) ?? "unknown";
      if (read !== "absent") return read;
    }
    return "absent";
  }

  async walkCurrentBranch(
    ...args: Parameters<NonNullable<ISessionReader["walkCurrentBranch"]>>
  ): Promise<CurrentBranchWalk> {
    for (const reader of this.readers) {
      const walk = (await reader.walkCurrentBranch?.(...args)) ?? {
        unknown: "index_unavailable" as const,
      };
      if (walk !== "absent") return walk;
    }
    return "absent";
  }

  async getSessionSummary(
    sessionId: string,
    projectId: UrlProjectId,
    options?: GetSessionSummaryOptions,
  ): Promise<SessionSummary | null> {
    for (const reader of this.readers) {
      const summary = await reader.getSessionSummary(
        sessionId,
        projectId,
        options,
      );
      if (summary) return summary;
    }
    return null;
  }

  async getSessionListSummary(
    sessionId: string,
    projectId: UrlProjectId,
    summaryHint?: SessionListSummary,
    options?: { deferAsyncQuestions?: boolean },
  ): Promise<SessionListSummary | null> {
    for (const reader of this.readers) {
      const summary = await reader.getSessionListSummary?.(
        sessionId,
        projectId,
        summaryHint,
        options,
      );
      if (summary) return summary;
    }
    return null;
  }

  async getRecoveredLaunchSettings(
    sessionId: string,
  ): Promise<RecoveredSessionLaunchSettings | null> {
    for (const reader of this.readers) {
      const settings = await reader.getRecoveredLaunchSettings?.(sessionId);
      if (settings) return settings;
    }
    return null;
  }

  async getSession(
    sessionId: string,
    projectId: UrlProjectId,
    afterMessageId?: string,
    options?: GetSessionOptions,
  ): Promise<LoadedSession | null> {
    for (const reader of this.readers) {
      const session = await reader.getSession(
        sessionId,
        projectId,
        afterMessageId,
        options,
      );
      if (session) return session;
    }
    return null;
  }

  async getSessionSummaryIfChanged(
    sessionId: string,
    projectId: UrlProjectId,
    cachedMtime: number,
    cachedSize: number,
  ): Promise<{ summary: SessionSummary; mtime: number; size: number } | null> {
    for (const reader of this.readers) {
      const changed = await reader.getSessionSummaryIfChanged(
        sessionId,
        projectId,
        cachedMtime,
        cachedSize,
      );
      if (changed) return changed;
      const existing = await reader.getSessionSummary(sessionId, projectId, {
        readMode: "head",
      });
      if (existing) return null;
    }
    return null;
  }

  async getAgentMappings(
    parentSessionId?: string,
  ): Promise<{ toolUseId: string; agentId: string }[]> {
    const byToolUseId = new Map<
      string,
      { toolUseId: string; agentId: string }
    >();
    for (const reader of this.readers) {
      for (const mapping of await reader.getAgentMappings(parentSessionId)) {
        if (!byToolUseId.has(mapping.toolUseId)) {
          byToolUseId.set(mapping.toolUseId, mapping);
        }
      }
    }
    return [...byToolUseId.values()];
  }

  async getAgentSession(
    agentId: string,
    parentSessionId?: string,
  ): Promise<{ messages: Message[]; status: AgentStatus } | null> {
    for (const reader of this.readers) {
      const session = await reader.getAgentSession(agentId, parentSessionId);
      if (session) return session;
    }
    return null;
  }

  async listProviderChildSessions(
    parentSessionId: string,
  ): Promise<ProviderChildSessionSummary[]> {
    const byId = new Map<string, ProviderChildSessionSummary>();
    for (const reader of this.readers) {
      for (const child of (await reader.listProviderChildSessions?.(
        parentSessionId,
      )) ?? []) {
        if (!byId.has(child.id)) byId.set(child.id, child);
      }
    }
    return sortProviderChildSessions([...byId.values()]);
  }

  listAcceptedProviderChildSessions(
    parentSessionId: string,
  ): ProviderChildSessionSummary[] | undefined {
    const byId = new Map<string, ProviderChildSessionSummary>();
    let sawAccepted = false;
    for (const reader of this.readers) {
      if (!reader.listProviderChildSessions) continue;
      if (!reader.listAcceptedProviderChildSessions) return undefined;
      const children =
        reader.listAcceptedProviderChildSessions(parentSessionId);
      if (children === undefined) continue;
      sawAccepted = true;
      for (const child of children) {
        if (!byId.has(child.id)) byId.set(child.id, child);
      }
    }
    return sawAccepted
      ? sortProviderChildSessions([...byId.values()])
      : undefined;
  }

  async getSessionFilePath(sessionId: string): Promise<string | null> {
    for (const reader of this.readers) {
      const path = await reader.getSessionFilePath?.(sessionId);
      if (path) return path;
    }
    return null;
  }

  async getNativeSessionRef(
    sessionId: import("@yep-anywhere/shared").NativeSessionId,
  ) {
    for (const reader of this.readers) {
      const native = await reader.getNativeSessionRef?.(sessionId);
      if (native) return native;
    }
    return null;
  }

  async getNativeSessionRefs(
    ids: readonly string[],
  ): Promise<ReadonlyMap<string, NativeSessionRef>> {
    const selected = new Map<string, NativeSessionRef>();
    for (const reader of this.readers) {
      const remaining = ids.filter((id) => !selected.has(id));
      if (!remaining.length) break;
      if (reader.getNativeSessionRefs) {
        for (const [id, native] of await reader.getNativeSessionRefs(remaining))
          if (!selected.has(id)) selected.set(id, native);
      } else {
        for (const id of remaining) {
          const native = await reader.getNativeSessionRef?.(
            parseNativeSessionId(id),
          );
          if (native) selected.set(id, native);
        }
      }
    }
    return selected;
  }

  async listSessionFiles(
    sessionDir: string,
    options?: { activeAfterMs?: number },
  ): Promise<
    { sessionId: string; filePath: string; sharedFilePath?: boolean }[]
  > {
    const byId = new Map<
      string,
      { sessionId: string; filePath: string; sharedFilePath?: boolean }
    >();
    for (const reader of this.readers) {
      for (const file of (await reader.listSessionFiles?.(
        sessionDir,
        options,
      )) ?? []) {
        if (!byId.has(file.sessionId)) byId.set(file.sessionId, file);
      }
    }
    return [...byId.values()];
  }

  getIndexScopeKey(sessionDir: string): string {
    return this.readers
      .map(
        (reader, index) =>
          reader.getIndexScopeKey?.(sessionDir) ?? `${index}:${sessionDir}`,
      )
      .join("|");
  }
}
