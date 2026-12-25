import type { Context } from "hono";
import type { GetSessionOptions } from "../sessions/types.js";
import {
  DEFAULT_SESSION_DETAIL_TAIL_COMPACTIONS,
  type DurableSessionOverlayMessage,
} from "./session-detail-window.js";

/** The history window and view a session-detail request asked for. */
export interface SessionDetailQuery {
  afterMessageId: string | undefined;
  beforeMessageId: string | undefined;
  publicShare: boolean;
  fullHistory: boolean;
  fullHistoryReason: string | undefined;
  tailFrom: string | undefined;
  requestedTailTurns: number | undefined;
  trimmedView: "conversation" | undefined;
  defaultedToCompactTail: boolean;
  /** Defaulted, with no selector narrowing the compact tail either. */
  unboundedRequestDefaultedToCompactTail: boolean;
  effectiveTailCompactions: number | undefined;
}

function positiveInteger(param: string | undefined): number | undefined {
  if (param === undefined) return undefined;
  const value = Number.parseInt(param, 10);
  return !Number.isNaN(value) && value > 0 ? value : undefined;
}

export function parseSessionDetailQuery(c: Context): SessionDetailQuery {
  const afterMessageId = c.req.query("afterMessageId");
  const publicShare = c.req.query("publicShare") === "1";
  const fullHistory = c.req.query("fullHistory") === "1";
  const tailFrom = c.req.query("tailFrom");
  const requestedTailCompactions = positiveInteger(
    c.req.query("tailCompactions"),
  );
  const requestedTailTurns = positiveInteger(c.req.query("tailTurns"));
  const defaultedToCompactTail =
    !fullHistory && !afterMessageId && requestedTailCompactions === undefined;
  return {
    afterMessageId,
    beforeMessageId: c.req.query("beforeMessageId"),
    publicShare,
    fullHistory,
    fullHistoryReason: c.req.query("fullHistoryReason"),
    tailFrom,
    requestedTailTurns,
    // A share has no server to fetch omitted bodies from, and a catch-up may
    // replace messages the client already holds complete.
    trimmedView:
      c.req.query("view") === "conversation" && !publicShare && !afterMessageId
        ? "conversation"
        : undefined,
    defaultedToCompactTail,
    unboundedRequestDefaultedToCompactTail:
      defaultedToCompactTail && !tailFrom && requestedTailTurns === undefined,
    effectiveTailCompactions:
      requestedTailCompactions ??
      (defaultedToCompactTail
        ? DEFAULT_SESSION_DETAIL_TAIL_COMPACTIONS
        : undefined),
  };
}

/** Bounds the provider read to the requested window, unless all was asked. */
export function sessionDetailWindowReadOptions(
  query: SessionDetailQuery,
  overlayCursor: DurableSessionOverlayMessage | undefined,
  providerAfterMessageId: string | undefined,
): GetSessionOptions {
  if (query.fullHistory) return {};
  const {
    afterMessageId,
    beforeMessageId,
    effectiveTailCompactions,
    requestedTailTurns,
  } = query;
  const tailCompactions =
    effectiveTailCompactions ?? DEFAULT_SESSION_DETAIL_TAIL_COMPACTIONS;
  const boundsTail =
    (!afterMessageId && effectiveTailCompactions !== undefined) ||
    providerAfterMessageId;
  return {
    // A catch-up from a durable overlay's ID: a provider that pages its
    // own log reads its newest window; others read as before.
    ...(overlayCursor ? { boundedCatchUp: tailCompactions } : {}),
    ...(boundsTail
      ? {
          tailCompactions,
          ...(requestedTailTurns !== undefined && !query.tailFrom
            ? { tailTurns: requestedTailTurns }
            : {}),
          ...(!afterMessageId && beforeMessageId ? { beforeMessageId } : {}),
        }
      : {}),
  };
}
