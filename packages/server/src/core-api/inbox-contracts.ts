import { isValidRelayUsername } from "@yep-anywhere/shared";
import { z } from "zod";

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
