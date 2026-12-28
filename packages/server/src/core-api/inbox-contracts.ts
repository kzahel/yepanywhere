import {
  type InboxItem,
  isValidRelayUsername,
  type RetainedSessionCollectionState,
} from "@yep-anywhere/shared";
import { z } from "zod";
import { pendingWaitCountSchema } from "./session-wait-contracts.js";

export interface InboxResponse {
  nextTransitionAt?: number;
  catalog?: RetainedSessionCollectionState;
  needsAttention: InboxItem[];
  active: InboxItem[];
  recentActivity: InboxItem[];
  unread8h: InboxItem[];
  unread24h: InboxItem[];
  /**
   * Unarchived ancestors of tier rows that are in no tier, by session id.
   * Limited to `projectId` when the request names one. Absent when empty.
   */
  parents?: Record<string, InboxItem>;
  /**
   * Unarchived created children in no tier, by the id of a tier row or
   * `parents` entry. A listed intermediate parent still counts, since it is in
   * no tier. Same project scope as `parents`. Absent when empty.
   */
  hiddenChildCounts?: Record<string, number>;
}

export interface InboxReadQuery {
  additionalParentIds?: readonly string[];
  filterProjectId?: string;
  accessibleProjectIds?: readonly string[];
  includeHidden: boolean;
  includeCreators: boolean;
  useRetained: boolean;
}

export interface InboxReader {
  read(query: InboxReadQuery): Promise<InboxResponse>;
  readonly revision: number;
  wait(
    cursor: number | undefined,
    waitMs: number,
    signal?: AbortSignal,
  ): Promise<{ revision: number; changed: boolean }>;
}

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
  pendingWaitCount: pendingWaitCountSchema,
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
