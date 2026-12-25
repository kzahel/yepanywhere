import { realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";
import {
  type NativeSessionRef,
  nativeSessionRef,
  parseNativeSessionId,
} from "@yep-anywhere/shared";
import type { CodexAgentMappingStore } from "./codex-agent-mapping-store.js";
import {
  type CodexAgentMappingCache,
  codexMappingAnchors,
} from "./codex-agent-mappings.js";
import {
  readNativeChildPoint,
  snapshotNativeChildren,
} from "./codex-child-sessions.js";
import {
  getCodexRolloutTreeEpoch,
  reconcileCodexRootObservation,
} from "./codex-rollout-tree-observation.js";
import { codexRootFileIndex } from "./codex-root-file-index.js";
import {
  type CodexSessionFile,
  CodexSessionMap,
  type CodexSharedScanCacheEntry,
} from "./codex-shared-scan-cache.js";
import {
  type CodexSpawnIndexLease,
  openCodexSpawnIndex,
} from "./codex-spawn-index.js";
import type {
  ProviderChildObservation,
  ProviderChildSource,
} from "./ProviderChildRelationshipService.js";

export interface CodexChildSourceOptions {
  parent: NativeSessionRef;
  owner: object;
  sessionsDir: string;
  projectIdentityKey?: string;
  mappings: CodexAgentMappingStore;
  isRetired(): boolean;
  onRetire(listener: () => void): () => void;
  /** Close the lease on retirement; the returned release closes it sooner. */
  holdIndexLease(lease: CodexSpawnIndexLease): () => void;
  /** Bring the shared enumeration of the sessions directory up to date. */
  scanSessions(): Promise<unknown>;
  /** The shared enumeration as it stands, without reading storage. */
  catalog(): CodexSharedScanCacheEntry | undefined;
  discardCatalog(): void;
  readFreshSessionMeta(filePath: string): Promise<CodexSessionFile | null>;
}

/** Observes one parent's native children from rollout headers and locators. */
export function createCodexChildSource(
  options: CodexChildSourceOptions,
): ProviderChildSource {
  const { parent, sessionsDir, mappings } = options;
  let lastVersion: string | undefined;
  let lastEntry: CodexSharedScanCacheEntry | undefined;
  let lastEpoch: number | null = null;
  let lastCacheEntry: CodexAgentMappingCache | undefined;
  let lastAnchors: CodexAgentMappingCache | undefined;
  const historicalAnchors = new Map<string, string | undefined>();
  let emittedAnchors = new Map<string, string | undefined>();
  let anchors = new Map<string, string | null>();
  const readAnchors = () => codexMappingAnchors(lastAnchors);
  const snapshot = (entry: CodexSharedScanCacheEntry) =>
    snapshotNativeChildren(parent, entry, anchors, historicalAnchors);
  let releaseLease: (() => void) | undefined;
  let pointCurrent: (() => Promise<boolean>) | undefined;
  const releaseIndex = () => {
    releaseLease?.();
    releaseLease = undefined;
    pointCurrent = undefined;
  };
  const finishObservation = async (
    entry: CodexSharedScanCacheEntry,
    previousMetadata: Parameters<ProviderChildSource["observe"]>[1],
  ): Promise<ProviderChildObservation> => {
    const candidate = mappings.get(parent.id);
    lastCacheEntry = candidate;
    const historical = lastAnchors;
    lastAnchors = undefined;
    if (
      candidate &&
      candidate.filePath === entry.sessions.get(parent.id)?.filePath
    ) {
      const current = await stat(candidate.filePath).catch(() => undefined);
      if (current) {
        const identity = `${Number(current.dev)}\0${Number(current.ino)}`;
        if (
          Number(current.size) >= candidate.size &&
          candidate.fileIdentity === identity &&
          (candidate.verified || (await mappings.verify(candidate)))
        ) {
          lastAnchors = candidate;
        } else if (
          historical?.verified &&
          historical.filePath === candidate.filePath &&
          Number(current.size) >= historical.size &&
          historical.fileIdentity === identity
        )
          lastAnchors = historical;
      }
    }
    // Structure comes from each child's native parent proof. A long parent
    // transcript is irrelevant to enumerating its children (including none).
    // Use the current catalog, not the reader's historical best-file cache:
    // that cache intentionally retains deleted/backdated native records.
    anchors = readAnchors();
    const present = new Set<string>();
    for (const child of entry.sessions.values()) {
      if (child.parentThreadId !== parent.id) continue;
      present.add(child.id);
      // Query SQL once for a newly seen child, or when transient native
      // metadata disappeared after emitting an anchor SQL may now retain.
      // isCurrent reuses this acquisition's snapshot, never repeating SQL.
      if (
        !anchors.get(child.id) &&
        (!historicalAnchors.has(child.id) ||
          historicalAnchors.get(child.id) !== emittedAnchors.get(child.id))
      ) {
        const native = nativeSessionRef(
          "codex",
          parent.storageScope,
          parseNativeSessionId(child.id),
        );
        historicalAnchors.set(child.id, previousMetadata?.(native)?.toolUseId);
      } else if (!historicalAnchors.has(child.id))
        historicalAnchors.set(child.id, undefined);
    }
    for (const id of historicalAnchors.keys())
      if (!present.has(id)) historicalAnchors.delete(id);
    const observation = snapshot(entry);
    emittedAnchors = new Map(
      observation.children.map((c) => [c.native.id, c.summary.toolUseId]),
    );
    lastEntry = entry;
    lastEpoch = getCodexRolloutTreeEpoch(sessionsDir);
    lastVersion = observation.version;
    return observation;
  };
  const readPoint = (path: string, id: string) =>
    readNativeChildPoint(
      {
        parent,
        sessionsDir,
        projectIdentityKey: options.projectIdentityKey,
        readFreshSessionMeta: options.readFreshSessionMeta,
      },
      path,
      id,
    );
  return {
    isRetired: options.isRetired,
    owner: options.owner,
    ownsNativeScope: async () =>
      (await realpath(sessionsDir).catch(() => undefined)) ===
      parent.storageScope,
    onRetire: options.onRetire,
    onMetadataAvailable: (listener) => {
      const changed = (id: string) => {
        if (id === parent.id) listener();
      };
      return mappings.onMappingsChanged(changed);
    },
    ownsFileChange: (event) =>
      [sessionsDir, parent.storageScope].some((root) => {
        const suffix = relative(root, event.path);
        return (
          suffix !== ".." &&
          !suffix.startsWith(`..${sep}`) &&
          !isAbsolute(suffix)
        );
      }),
    parentsForChanges: async (ids, signal) => {
      if (signal.aborted || options.isRetired())
        throw new Error("Codex child observation retired");
      await options.scanSessions();
      // A cold/in-flight walk can finish with watcher reports still pending.
      // Fold those through the shared cache before addressing new children.
      if (options.catalog()?.changedPaths.size) await options.scanSessions();
      if (signal.aborted || options.isRetired())
        throw new Error("Codex child observation retired");
      const catalog = options.catalog();
      return ids.flatMap((id) => {
        const parentId = catalog?.sessions.get(id)?.parentThreadId;
        return parentId ? [parentId] : [];
      });
    },
    overlayActivity: (children) => {
      const catalog = options.isRetired() ? undefined : options.catalog();
      return children
        .map((child) => {
          const native = catalog?.sessions.get(child.id);
          return native?.parentThreadId === parent.id
            ? { ...child, updatedAt: new Date(native.mtime).toISOString() }
            : child;
        })
        .sort(
          (a, b) =>
            b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id),
        );
    },
    observe: async (signal, previousMetadata) => {
      releaseIndex();
      if (signal.aborted || options.isRetired())
        throw new Error("Codex child observation retired");
      if ((await realpath(sessionsDir)) !== parent.storageScope)
        throw new Error("Codex child observation scope mismatch");
      await reconcileCodexRootObservation(sessionsDir);
      await options.scanSessions();
      let entry = options.catalog();
      if (entry && entry.epoch !== getCodexRolloutTreeEpoch(sessionsDir)) {
        // Enumeration from before watcher start/recovery cannot certify the
        // new epoch. Rebuild once, rather than laundering its old empty set.
        options.discardCatalog();
        await options.scanSessions();
        entry = options.catalog();
      } else if (entry?.inFlight !== undefined) {
        await options.scanSessions();
        entry = options.catalog();
      }
      // The caller supplies the authorized native binding. Its original
      // YA project need not equal a fork/worktree's native working directory.
      if (
        signal.aborted ||
        options.isRetired() ||
        !entry?.sessions.has(parent.id)
      )
        throw new Error("Codex parent metadata unavailable");
      return finishObservation(entry, previousMetadata);
    },
    releaseObservation: releaseIndex,
    refreshMetadata: async (signal, previousMetadata) => {
      releaseIndex();
      if (signal.aborted || options.isRetired())
        throw new Error("Codex child observation retired");
      const pointIndex = codexRootFileIndex(sessionsDir);
      const pointRead = pointIndex.readVersion();
      if ((await realpath(sessionsDir)) !== parent.storageScope)
        throw new Error("Codex child observation scope mismatch");
      const lease = await openCodexSpawnIndex(sessionsDir, parent.id);
      if (!lease) return undefined;
      if (signal.aborted || options.isRetired()) {
        lease.close();
        return undefined;
      }
      releaseLease = options.holdIndexLease(lease);
      try {
        const { rows } = lease;
        const points = new Map<string, { path: string; proof: string }>();
        const sessions = new CodexSessionMap();
        const p = await readPoint(rows[0]!.parentPath, parent.id);
        sessions.set(parent.id, p.session);
        points.set(parent.id, { path: rows[0]!.parentPath, proof: p.proof });
        for (const row of rows) {
          if (signal.aborted || options.isRetired())
            throw new Error("Codex child observation retired");
          if (!row.childId || !row.childPath || row.childId === parent.id)
            continue;
          try {
            const point = await readPoint(row.childPath, row.childId);
            // Native ownership can change after attachment. Creation parentage
            // still requires this child's own qualified thread-spawn header.
            if (point.session.parentThreadId !== parent.id) continue;
            sessions.set(row.childId, point.session);
            points.set(row.childId, {
              path: row.childPath,
              proof: point.proof,
            });
          } catch {
            /* Unavailable locators cannot erase accepted history. */
          }
        }
        const entry: CodexSharedScanCacheEntry = {
          sessions,
          changedPaths: new Set(),
          incomplete: true,
        };
        pointCurrent = async () => {
          if (
            options.isRetired() ||
            signal.aborted ||
            !pointIndex.accepts(pointRead) ||
            !(await lease.isCurrent()) ||
            (await realpath(sessionsDir).catch(() => undefined)) !==
              parent.storageScope
          )
            return false;
          for (const [id, point] of points)
            if ((await readPoint(point.path, id)).proof !== point.proof)
              return false;
          if (options.isRetired() || signal.aborted) return false;
          return pointIndex.observePoints([...sessions.values()], pointRead);
        };
        const observation = await finishObservation(entry, previousMetadata);
        const observedAnchors = new Map<string, string | undefined>(
          observation.children.map((c) => [c.native.id, c.summary.toolUseId]),
        );
        return {
          ...observation,
          needsFullMetadata:
            lastAnchors?.mappings.some(
              (m) => observedAnchors.get(m.agentId) !== m.toolUseId,
            ) ?? false,
        };
      } catch (error) {
        releaseIndex();
        if (signal.aborted || options.isRetired()) throw error;
        // The native index is optional locator evidence. Busy recovery,
        // archived paths and old rows must leave the full handoff available.
        return undefined;
      }
    },
    isCurrent: async (version) => {
      const current = options.catalog();
      const anchorIdentityCurrent =
        !lastAnchors ||
        (await stat(lastAnchors.filePath).then(
          (s) =>
            Number(s.size) >= lastAnchors!.size &&
            lastAnchors!.fileIdentity === `${Number(s.dev)}\0${Number(s.ino)}`,
          () => false,
        ));
      const point = pointCurrent
        ? await pointCurrent().catch(() => false)
        : undefined;
      return (
        !options.isRetired() &&
        anchorIdentityCurrent &&
        (!mappings.get(parent.id) ||
          mappings.get(parent.id)?.digest === lastCacheEntry?.digest) &&
        (point !== undefined
          ? point &&
            version === lastVersion &&
            !!lastEntry &&
            snapshot(lastEntry).version === version
          : !!current &&
            current === lastEntry &&
            version === lastVersion &&
            getCodexRolloutTreeEpoch(sessionsDir) === lastEpoch &&
            (current.epoch ?? null) === lastEpoch &&
            current.sessions.has(parent.id) &&
            !current.needsEnumeration &&
            !current.inFlight &&
            !current.applyingChanges &&
            !current.changedPaths.size &&
            snapshot(current).version === version)
      );
    },
  };
}
