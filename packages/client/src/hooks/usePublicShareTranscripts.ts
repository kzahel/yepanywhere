import {
  PUBLIC_SHARE_ROOT_MEMBER_KEY,
  type PublicSessionSharePublicMetadata,
  type PublicShareDelegation,
  type PublicShareDelegationMember,
} from "@yep-anywhere/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "../i18n";
import {
  repliesForMember,
  shareDelegation,
  shareHistory,
} from "../lib/publicShareDelegation";
import {
  fetchPublicShareV2ViaRelay,
  fetchPublicShareViaRelay,
  openPublicShareConnection,
  type PublicShareConnection,
  PublicShareRelayError,
} from "../lib/publicShareRelay";
import {
  isDirectPublicShare,
  PublicShareNotServedHereError,
} from "../lib/publicShareDirectConnection";
import {
  applyShareResponse,
  newestShareMessageId,
  prependSharePage,
  type PublicShareTranscript,
} from "../lib/publicShareTranscript";
import type { GetSessionResult } from "../lib/sourceRuntimeTypes";

const LIVE_POLL_MS = 2000;
const RETRY_POLL_MS = 2000;
/** Besides the root. A member left longer ago is read again when reopened. */
const RETAINED_MEMBERS = 3;

export interface PublicShareMemberState {
  transcript: PublicShareTranscript | null;
  metadata: PublicSessionSharePublicMetadata | null;
  /** Why reading stopped for good. The transcript, if any, is out of date. */
  error: string | null;
  /** The connection was lost and is being tried again. */
  retrying: boolean;
  loadingOlder: boolean;
}

const UNREAD: PublicShareMemberState = {
  transcript: null,
  metadata: null,
  error: null,
  retrying: false,
  loadingOlder: false,
};

interface PublicShareGrantCoordinates {
  secret: string | undefined;
  relayUsername: string;
  relayUrl: string;
  relayError: string | null;
  viewerId: string;
  /** The link says its server can send a transcript in chunks. */
  chunked: boolean;
}

/** The connection of the member being read, for requests outside the poll. */
interface MemberReader {
  memberKey: string;
  readOlderPage: (
    cursor: string,
  ) => ReturnType<typeof fetchPublicShareViaRelay>;
}

function shouldRetry(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error instanceof PublicShareRelayError) return error.retryable;
  return (
    error.message === "Relay connection closed" ||
    error.message === "Relay connection failed" ||
    error.message === "Share request timed out"
  );
}

/**
 * Reads a share's transcripts: the one on screen is polled while live, and
 * the last few others are kept as they were left. Every reply also carries
 * the state of all members, so none but the one on screen costs a request.
 */
export function usePublicShareTranscripts(
  grant: PublicShareGrantCoordinates,
  memberKey: string,
) {
  const { t } = useI18n();
  const { secret, relayUsername, relayUrl, relayError, viewerId, chunked } =
    grant;
  const [states, setStates] = useState<Record<string, PublicShareMemberState>>(
    {},
  );
  const [members, setMembers] = useState<
    readonly PublicShareDelegationMember[] | null
  >(null);
  const statesRef = useRef(states);
  const recentKeysRef = useRef<string[]>([]);
  const readerRef = useRef<MemberReader | null>(null);

  const publish = useCallback(
    (next: Record<string, PublicShareMemberState>) => {
      statesRef.current = next;
      setStates(next);
    },
    [],
  );
  const update = useCallback(
    (key: string, change: Partial<PublicShareMemberState>) => {
      publish({
        ...statesRef.current,
        [key]: { ...(statesRef.current[key] ?? UNREAD), ...change },
      });
    },
    [publish],
  );
  /** Keeps this member, the root and the most recently read others. */
  const retain = useCallback(
    (key: string) => {
      const recent = [
        key,
        ...recentKeysRef.current.filter((other) => other !== key),
      ]
        .filter((other) => other !== PUBLIC_SHARE_ROOT_MEMBER_KEY)
        .slice(0, RETAINED_MEMBERS);
      recentKeysRef.current = recent;
      publish(
        Object.fromEntries(
          Object.entries({
            ...statesRef.current,
            [key]: statesRef.current[key] ?? UNREAD,
          }).filter(
            ([other]) =>
              other === PUBLIC_SHARE_ROOT_MEMBER_KEY || recent.includes(other),
          ),
        ),
      );
    },
    [publish],
  );
  const observeMembers = useCallback(
    (delegation: PublicShareDelegation | undefined) => {
      const next = delegation?.members ?? null;
      setMembers((held) =>
        JSON.stringify(held) === JSON.stringify(next) ? held : next,
      );
    },
    [],
  );

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let connection: PublicShareConnection | null = null;
    // A connection carries one request at a time; older pages and search
    // take their turn with the poll.
    let lane: Promise<unknown> = Promise.resolve();
    const abort = new AbortController();
    const { signal } = abort;

    const closeConnection = () => {
      connection?.close();
      connection = null;
    };
    const inTurn = <T>(
      read: (shared: PublicShareConnection) => Promise<T>,
    ): Promise<T> => {
      const turn = lane.then(() => {
        if (signal.aborted) throw new Error("Share request cancelled");
        if (!secret) throw new Error(t("publicShareMissingRelay"));
        if (relayError && !isDirectPublicShare({ relayUsername }))
          throw new Error(relayError);
        if (!connection || connection.isTerminal()) {
          connection?.close();
          connection = openPublicShareConnection(
            relayUrl,
            relayUsername,
            signal,
          );
        }
        return read(connection);
      });
      lane = turn.catch(() => undefined);
      return turn;
    };
    const readTranscript = (cursor: {
      afterMessageId?: string;
      beforeMessageId?: string;
    }) =>
      inTurn(async (shared) => {
        const request = {
          connection: shared,
          memberKey,
          relayUrl,
          relayUsername,
          secret: secret ?? "",
          viewerId,
          signal,
        };
        const response =
          chunked && !cursor.afterMessageId && !cursor.beforeMessageId
            ? (
                await fetchPublicShareV2ViaRelay({
                  ...request,
                  onMetadata: (metadata) => {
                    if (signal.aborted) return;
                    const delegation = metadata.delegation;
                    if (!repliesForMember(delegation, memberKey)) return;
                    if (delegation) observeMembers(delegation);
                    update(memberKey, { metadata });
                  },
                })
              ).share
            : await fetchPublicShareViaRelay({
                ...request,
                ...cursor,
                rawJson: chunked,
              });
        if (!repliesForMember(shareDelegation(response), memberKey))
          throw new Error(t("publicShareMemberUnavailable"));
        return response;
      });

    const poll = async () => {
      try {
        const held = statesRef.current[memberKey]?.transcript ?? null;
        const afterMessageId = newestShareMessageId(held);
        const response = await readTranscript({ afterMessageId });
        if (signal.aborted) return;
        update(memberKey, {
          // Read again: an older page may have arrived meanwhile.
          transcript: applyShareResponse(
            statesRef.current[memberKey]?.transcript ?? null,
            response,
            afterMessageId !== undefined,
          ),
          error: null,
          retrying: false,
        });
        observeMembers(shareDelegation(response));
        if (response.share.mode === "live")
          timer = setTimeout(poll, LIVE_POLL_MS);
        else closeConnection();
      } catch (error) {
        if (signal.aborted) return;
        if (shouldRetry(error)) {
          if (connection?.isTerminal()) closeConnection();
          update(memberKey, { retrying: true, error: null });
          timer = setTimeout(poll, RETRY_POLL_MS);
          return;
        }
        closeConnection();
        let message = t("publicShareUnavailable");
        // A viewer site with no share behind it: the link lost its `h=`.
        if (error instanceof PublicShareNotServedHereError)
          message = t("publicShareMissingRelay");
        else if (error instanceof Error) message = error.message;
        update(memberKey, { retrying: false, error: message });
      }
    };

    retain(memberKey);
    readerRef.current = {
      memberKey,
      readOlderPage: async (beforeMessageId) => {
        try {
          return await readTranscript({ beforeMessageId });
        } finally {
          const held = statesRef.current[memberKey]?.transcript;
          if (held?.response.share.mode === "frozen") closeConnection();
        }
      },
    };
    // A snapshot already read cannot change.
    const held = statesRef.current[memberKey]?.transcript;
    if (held?.response.share.mode !== "frozen") void poll();

    return () => {
      abort.abort();
      readerRef.current = null;
      closeConnection();
      if (timer) clearTimeout(timer);
    };
  }, [
    chunked,
    memberKey,
    observeMembers,
    relayError,
    relayUrl,
    relayUsername,
    retain,
    secret,
    t,
    update,
    viewerId,
  ]);

  const readPage = useCallback((key: string, cursor: string) => {
    const reader = readerRef.current;
    return reader?.memberKey === key
      ? reader.readOlderPage(cursor)
      : Promise.reject(new Error("Share member is not open"));
  }, []);

  const loadOlder = useCallback(
    async (key: string) => {
      const state = statesRef.current[key];
      const cursor = state?.transcript?.olderCursor;
      if (!cursor || state.loadingOlder) return;
      update(key, { loadingOlder: true });
      try {
        const page = await readPage(key, cursor);
        const current = statesRef.current[key]?.transcript;
        if (current)
          update(key, { transcript: prependSharePage(current, cursor, page) });
      } catch {
        // The rows and the cursor stand, so the same button asks again.
      } finally {
        if (statesRef.current[key]) update(key, { loadingOlder: false });
      }
    },
    [readPage, update],
  );

  /** One older page for search, which leaves the transcript as it is. */
  const readOlderSearchPage = useCallback(
    async (key: string, cursor: string): Promise<GetSessionResult> => {
      const page = await readPage(key, cursor);
      const history = shareHistory(page);
      const { messages, ...session } = page.session;
      return {
        session,
        messages: messages as GetSessionResult["messages"],
        ownership: session.ownership,
        pagination: {
          hasOlderMessages: history?.olderCursor !== undefined,
          truncatedBeforeMessageId: history?.olderCursor,
          totalMessageCount: history?.total ?? 0,
          returnedMessageCount: messages.length,
          totalCompactions: 0,
        },
      };
    },
    [readPage],
  );

  return { states, members, loadOlder, readOlderSearchPage };
}
