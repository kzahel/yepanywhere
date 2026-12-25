import type {
  NativeSessionRef,
  ProviderChildSessionSummary,
} from "@yep-anywhere/shared";
import type { ProviderChildRelationshipService } from "./ProviderChildRelationshipService.js";
import {
  type ProviderChildLookupMode,
  resolveProviderChildSessions,
} from "./provider-child-sessions.js";
import type { ISessionReader } from "./types.js";

/** `parentSessionId` is the native parent whose reader proves this one. */
export interface VerifiedSubagent extends ProviderChildSessionSummary {
  /**
   * The agent that launched it: another subagent's id, or null for the session.
   * Absent where the provider only says which session it belongs to.
   */
  launchedBy?: string | null;
}

export interface VerifiedSubagents {
  /** False until the provider's child list has been read once. */
  known: boolean;
  /** More exist than were asked for. */
  truncated: boolean;
  subagents: VerifiedSubagent[];
}

interface SubagentSource {
  reader: ISessionReader;
  nativeSessionId: string;
  native?: NativeSessionRef;
}

type ChildLevel = Array<{
  parentId: string;
  children: ProviderChildSessionSummary[];
}>;

const MAX_DEPTH = 32;

function supportsSubagents(reader: ISessionReader): boolean {
  return Boolean(
    reader.getProviderChildSource || reader.listProviderChildSessions,
  );
}

/** The next level of an indexed tree, by each child's full native address. */
function indexedLevel(
  service: ProviderChildRelationshipService,
  reader: ISessionReader,
  publicSessionId: string,
  parents: NativeSessionRef[],
  addresses: Map<string, NativeSessionRef>,
): ChildLevel {
  for (const native of parents) {
    // Claude lists every descendant under the session itself.
    if (native.family === "claude") continue;
    const source = reader.getProviderChildSource?.(native);
    if (source)
      service.requestMetadataRefresh(
        native,
        { sessionId: publicSessionId },
        source,
      );
  }
  const accepted = service.acceptedMany(
    parents.map((native) => ({ native, sessionId: native.id })),
    (_parentId, child) => addresses.set(child.id, child),
  );
  return [...accepted].map(([parentId, children = []]) => ({
    parentId,
    children,
  }));
}

/**
 * Every subagent the provider's own records place under a session, at any
 * depth and nearest first. An id that a transcript merely mentions is not
 * among them, which is what lets a share open these and nothing else.
 */
export async function listVerifiedSubagents(
  { reader, nativeSessionId, native }: SubagentSource,
  options: {
    service?: ProviderChildRelationshipService;
    publicSessionId: string;
    mode: ProviderChildLookupMode;
    limit: number;
  },
): Promise<VerifiedSubagents> {
  const { service, publicSessionId, limit } = options;
  const indexed = service && native ? { service, native } : undefined;
  const direct = await resolveProviderChildSessions(
    reader,
    nativeSessionId,
    options.mode,
    indexed && { ...indexed, publicSessionId },
  );
  if (!direct)
    return {
      known: !supportsSubagents(reader),
      truncated: false,
      subagents: [],
    };

  const found = new Map<string, VerifiedSubagent>();
  const addresses = new Map<string, NativeSessionRef>();
  if (indexed)
    service!.acceptedMany(
      [{ native: indexed.native, sessionId: nativeSessionId }],
      (_parentId, child) => addresses.set(child.id, child),
    );
  let level: ChildLevel = [{ parentId: nativeSessionId, children: direct }];
  for (let depth = 0; level.length > 0 && depth < MAX_DEPTH; depth++) {
    const next: string[] = [];
    for (const { parentId, children } of level)
      for (const child of children) {
        if (child.id === nativeSessionId || found.has(child.id)) continue;
        if (found.size >= limit)
          return {
            known: true,
            truncated: true,
            subagents: [...found.values()],
          };
        const nested = parentId !== nativeSessionId;
        found.set(child.id, {
          ...child,
          parentSessionId: parentId,
          ...(nested
            ? { launchedBy: parentId }
            : (child.spawnDepth ?? 1) <= 1
              ? { launchedBy: null }
              : {}),
        });
        next.push(child.id);
      }
    level = indexed
      ? indexedLevel(
          indexed.service,
          reader,
          publicSessionId,
          next.flatMap((id) => addresses.get(id) ?? []),
          addresses,
        )
      : await Promise.all(
          next.map(async (parentId) => ({
            parentId,
            children:
              (await reader.listProviderChildSessions?.(parentId)) ?? [],
          })),
        );
  }
  return { known: true, truncated: false, subagents: [...found.values()] };
}
