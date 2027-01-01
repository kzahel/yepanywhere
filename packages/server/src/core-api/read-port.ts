import type { ApiLaunchContext, Operation, PageQuery } from "./contracts.js";
import type { ConversationFollowQuery } from "./conversation.js";
import type { ApiHttpRequest } from "./http-contracts.js";
import type { ApiPrincipal } from "./peer-policy.js";

/** Everything a transport passes to the dispatcher with one operation. */
export interface ApiReadInput {
  serverId?: string;
  projectId?: string;
  sessionId?: string;
  receiptId?: string;
  pendingRequestId?: string;
  inputId?: string;
  scheduleId?: string;
  waitId?: string;
  http?: ApiHttpRequest;
  unknownRoute?: boolean;
  body?: unknown;
  query?: PageQuery &
    ConversationFollowQuery & {
      around?: string;
      before?: string;
      operation?: string;
      offset?: string;
      provider?: string;
      routing?: string;
      includeRelated?: string;
      relatedLimit?: string;
      relatedCursor?: string;
      relatedDirection?: string;
      relatedType?: string;
      status?: string;
      q?: string;
      since?: string;
      role?: string;
      raw?: string;
    };
  signal?: AbortSignal;
  /** Established by a trusted launch authenticator, never a request field. */
  launch?: ApiLaunchContext;
  /** Independent owner proof from the host, never a public request field. */
  ownerAuthenticated?: true;
  /** Internal scheduled-command policy, checked again at native admission. */
  authorizeCommand?: (projectId: string) => void;
}

/** Transport-neutral controller port; adapters validate operation result schemas. */
export type ApiReadPort = (
  operation: Operation,
  caller: ApiPrincipal,
  input?: ApiReadInput,
) => Promise<unknown>;
