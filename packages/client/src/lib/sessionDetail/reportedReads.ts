import type { SessionMetadata, SessionStatus } from "../../types";
import { isMissingSession } from "../liveProviderChildren";
import { nextInstant } from "../receivedAt";
import type { SourceApiClient } from "../sourceRuntime";

/** What any read of a session says about its process. */
export interface SessionRead {
  /** Absent when the reply does not say, which settles nothing. */
  ownership?: SessionStatus;
  session?: Partial<SessionMetadata>;
}

/** Takes a read's answer, and the `nextInstant` at which it was asked. */
export type OnSessionRead = (read: SessionRead, askedAt: number) => void;

/**
 * The same client, telling `onRead` what each session read said about the
 * process, whatever the read was for. That the session is gone is an answer.
 */
export function withReportedReads(
  api: SourceApiClient,
  onRead: OnSessionRead,
): SourceApiClient {
  const reported =
    <Input, Reply extends SessionRead>(
      read: (input: Input) => Promise<Reply>,
    ) =>
    async (input: Input): Promise<Reply> => {
      const askedAt = nextInstant();
      try {
        const reply = await read(input);
        onRead(reply, askedAt);
        return reply;
      } catch (error) {
        if (isMissingSession(error))
          onRead({ ownership: { owner: "none" } }, askedAt);
        throw error;
      }
    };
  return {
    getSession: reported((input) => api.getSession(input)),
    getSessionMetadata: reported((input) => api.getSessionMetadata(input)),
    hydrateSessionMessages: (input) => api.hydrateSessionMessages(input),
  };
}
