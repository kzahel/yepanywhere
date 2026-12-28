import { readFile } from "node:fs/promises";
import {
  availableParallelism,
  cpus,
  freemem,
  loadavg,
  platform,
} from "node:os";
import type { InboxItem } from "@yep-anywhere/shared";
import { CoreApiError } from "./errors.js";
import {
  inboxFollowQuery,
  inboxFollowSchema,
  type InboxReader,
  type InboxResponse,
  inboxSchema,
} from "./inbox-contracts.js";
import type { ApiPrincipal } from "./peer-policy.js";
import type { ApiReadInput } from "./read-port.js";
import type { WaitReader } from "./session-wait-access.js";
import type { CoreApiSources } from "./sources.js";

export { inboxFollowSchema, type InboxReader, inboxSchema };

// Leave room for setup, a retained read and forwarding within the controller
// (10s) and peer (12s) deadlines.
const DEFAULT_WAIT_MS = 6000;
const MAX_WAIT_MS = 7000;

// Static host CPU count; repeated os.cpus() calls stall the Windows event loop.
const HOST_CPU_COUNT =
  typeof availableParallelism === "function"
    ? availableParallelism()
    : cpus().length;

async function availableMemory() {
  if (platform() === "linux") {
    try {
      const info = await readFile("/proc/meminfo", "utf8");
      const kb = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(info)?.[1];
      if (kb) return Number(kb) / 1024 ** 2;
    } catch {
      // Procfs may be unavailable in a restricted container.
    }
  }
  return freemem() / 1024 ** 3;
}

/** How this server names and reaches a third one is not a peer's to learn. */
function withoutPeerHints(item: InboxItem): InboxItem {
  if (!item.createdByPeer) return item;
  const { serverId, sessionId, titleHint } = item.createdByPeer;
  return {
    ...item,
    createdByPeer: {
      serverId,
      sessionId,
      ...(titleHint ? { titleHint } : {}),
    },
  };
}

function peerInbox(inbox: HostInbox): HostInbox {
  return {
    ...inbox,
    needsAttention: inbox.needsAttention.map(withoutPeerHints),
    active: inbox.active.map(withoutPeerHints),
    recentActivity: inbox.recentActivity.map(withoutPeerHints),
    unread8h: inbox.unread8h.map(withoutPeerHints),
    unread24h: inbox.unread24h.map(withoutPeerHints),
    ...(inbox.parents
      ? {
          parents: Object.fromEntries(
            Object.entries(inbox.parents).map(([id, item]) => [
              id,
              withoutPeerHints(item),
            ]),
          ),
        }
      : {}),
  };
}

type InboxTiers = Omit<InboxResponse, "catalog" | "nextTransitionAt">;

/** Counted for this snapshot; the shared inbox projection knows no waits. */
function withWaitCounts(
  tiers: InboxTiers,
  waits: CoreApiSources["sessionWaits"],
  reader: WaitReader,
): InboxTiers {
  if (!waits) return tiers;
  const lists = [
    tiers.needsAttention,
    tiers.active,
    tiers.recentActivity,
    tiers.unread8h,
    tiers.unread24h,
    Object.values(tiers.parents ?? {}),
  ];
  const counts = waits.readableCounts(
    reader,
    lists.flatMap((items) => items.map((item) => item.sessionId)),
  );
  const counted = (item: InboxItem) => {
    const pendingWaitCount = counts.get(item.sessionId);
    return pendingWaitCount === undefined
      ? item
      : { ...item, pendingWaitCount };
  };
  return {
    ...tiers,
    needsAttention: tiers.needsAttention.map(counted),
    active: tiers.active.map(counted),
    recentActivity: tiers.recentActivity.map(counted),
    unread8h: tiers.unread8h.map(counted),
    unread24h: tiers.unread24h.map(counted),
    ...(tiers.parents && {
      parents: Object.fromEntries(
        Object.entries(tiers.parents).map(([id, item]) => [id, counted(item)]),
      ),
    }),
  };
}

export async function readApiInbox(
  follow: boolean,
  serverId: string,
  sources: CoreApiSources,
  caller: ApiPrincipal,
  input: ApiReadInput,
  waitReader: WaitReader,
) {
  if (caller.kind === "limited")
    throw new CoreApiError(
      "forbidden",
      "Inbox requires operator or peer access",
      403,
    );
  const reader = sources.inbox;
  if (!reader)
    throw new CoreApiError(
      "controller_unavailable",
      "Inbox is unavailable",
      503,
    );
  const parsed = inboxFollowQuery.safeParse(input.query ?? {});
  if (!parsed.success || (!follow && Object.keys(parsed.data).length))
    throw new CoreApiError("invalid_request", "Invalid inbox query", 400);
  if (follow) {
    const { cursor, waitMs } = parsed.data;
    const result = await reader.wait(
      cursor === undefined ? undefined : Number(cursor),
      Math.max(1000, Math.min(MAX_WAIT_MS, Number(waitMs ?? DEFAULT_WAIT_MS))),
      input.signal,
    );
    if (!result.changed) return result;
  }
  const accessibleProjectIds =
    caller.kind === "peer" && !caller.allProjects ? caller.projects : undefined;
  const host = await readHostInbox(serverId, sources, reader, {
    accessibleProjectIds,
    waitReader,
  });
  input.signal?.throwIfAborted();
  if (caller.kind === "peer") caller.assertActive();
  const inbox = caller.kind === "peer" ? peerInbox(host.inbox) : host.inbox;
  return follow ? { revision: inbox.revision, changed: true, inbox } : inbox;
}

export type HostInbox = Awaited<ReturnType<typeof readHostInbox>>["inbox"];

export async function readHostInbox(
  serverId: string,
  sources: CoreApiSources,
  reader: InboxReader,
  {
    accessibleProjectIds,
    additionalParentIds,
    waitReader,
  }: {
    accessibleProjectIds?: readonly string[];
    additionalParentIds?: readonly string[];
    /** Whose authority decides which rows show a pending wait count. */
    waitReader: WaitReader;
  },
) {
  // Stamp before acquisition so a concurrent change wakes the next follow.
  const revision = reader.revision;
  const observedAt = new Date().toISOString();
  const [snapshot, memAvailGiB] = await Promise.all([
    reader.read({
      accessibleProjectIds,
      additionalParentIds,
      includeHidden: false,
      includeCreators: true,
      useRetained: true,
    }),
    availableMemory(),
  ]);
  const { catalog: _catalog, nextTransitionAt, ...tiers } = snapshot;
  const host = inboxSchema.shape.host.parse({
    ...sources.serverMetadata?.(),
    id: serverId,
    relayUsername: sources.relayUsername?.(),
    health: {
      load1: loadavg()[0],
      nproc: HOST_CPU_COUNT,
      memAvailGiB,
      activeSessions: sources.activeSessions?.(accessibleProjectIds) ?? 0,
    },
  });
  const inbox = {
    revision,
    observedAt,
    host,
    ...withWaitCounts(tiers, sources.sessionWaits, waitReader),
  };
  return { inbox, nextTransitionAt };
}
