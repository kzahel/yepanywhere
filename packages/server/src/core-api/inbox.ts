import { readFile } from "node:fs/promises";
import { cpus, freemem, loadavg, platform } from "node:os";
import { type InboxItem, isValidRelayUsername } from "@yep-anywhere/shared";
import { z } from "zod";
import type { createInboxSnapshotReader } from "../services/inbox-snapshot.js";
import { CoreApiError } from "./errors.js";
import type { ApiPrincipal } from "./peer-policy.js";
import type { ApiReadInput } from "./read-port.js";
import type { CoreApiSources } from "./sources.js";

export type InboxReader = ReturnType<typeof createInboxSnapshotReader>;

// Leave room for setup, a retained read and forwarding within the controller
// (10s) and peer (12s) deadlines.
const DEFAULT_WAIT_MS = 6000;
const MAX_WAIT_MS = 7000;
const decimal = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,15})$/)
  .refine((value) => Number.isSafeInteger(Number(value)));
export const inboxFollowQuery = z.strictObject({
  cursor: decimal
    .optional()
    .describe("Revision from this host's inbox, in decimal."),
  waitMs: decimal
    .optional()
    .describe("Milliseconds, clamped to 1000–7000. Default 6000."),
});

// An unusable hint is dropped; it must not cost the host its whole snapshot.
const relayUsername = z
  .string()
  .refine(isValidRelayUsername)
  .optional()
  .catch(undefined);
const row = z.looseObject({
  sessionId: z.string(),
  projectId: z.string(),
  projectName: z.string(),
  updatedAt: z.string(),
  sessionTitle: z.string().optional(),
  customTitle: z.string().optional(),
  pendingRequestId: z.string().optional(),
  pendingInputType: z.enum(["tool-approval", "user-question"]).optional(),
  activity: z
    .enum(["in-turn", "idle", "waiting-input", "terminated"])
    .optional(),
  hasUnread: z.boolean().optional(),
  createdBySessionId: z.string().optional(),
  createdByPeer: z
    .object({
      serverId: z.string(),
      sessionId: z.string(),
      serverLabel: z.string().optional(),
      serverIcon: z.string().optional(),
      serverHostname: z.string().optional(),
      relayUsername,
      directUrl: z.string().optional(),
      titleHint: z.string().max(160).optional(),
    })
    .optional(),
});
const revision = z.number().int().nonnegative();
export const inboxSchema = z.object({
  revision,
  observedAt: z.iso.datetime(),
  host: z.object({
    id: z.string(),
    icon: z.string().optional(),
    label: z.string().optional(),
    hostname: z.string().optional(),
    os: z.string().optional(),
    architecture: z.string().optional(),
    relayUsername,
    health: z
      .object({
        load1: z.number().optional(),
        nproc: z.number().optional(),
        memAvailGiB: z.number().optional(),
        activeSessions: z.number().int().nonnegative(),
      })
      .optional(),
  }),
  needsAttention: z.array(row),
  active: z.array(row),
  recentActivity: z.array(row),
  unread8h: z.array(row),
  unread24h: z.array(row),
  parents: z.record(z.string(), row).optional(),
  hiddenChildCounts: z
    .record(z.string(), z.number().int().positive())
    .optional(),
});
export const inboxFollowSchema = z.discriminatedUnion("changed", [
  z.object({ revision, changed: z.literal(false) }),
  z.object({ revision, changed: z.literal(true), inbox: inboxSchema }),
]);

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

export async function readApiInbox(
  follow: boolean,
  serverId: string,
  sources: CoreApiSources,
  caller: ApiPrincipal,
  input: ApiReadInput,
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
  }: {
    accessibleProjectIds?: readonly string[];
    additionalParentIds?: readonly string[];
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
      nproc: cpus().length,
      memAvailGiB,
      activeSessions: sources.activeSessions?.(accessibleProjectIds) ?? 0,
    },
  });
  const inbox = { revision, observedAt, host, ...tiers };
  return { inbox, nextTransitionAt };
}
