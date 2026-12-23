import type {
  RelaySubscribe,
  RelayUploadError,
  RelayUploadStart,
} from "@yep-anywhere/shared";

/**
 * The projects and sessions a subscription reads: exactly the ids its channel
 * handler below uses, so authorization judges what the stream will deliver
 * rather than whichever id a client puts beside it. `global` is the activity
 * channel, whose events are filtered one by one; `session-upload` is an
 * `upload_start` message, which writes; `unknown` is a channel this server
 * does not serve.
 */
export type SubscriptionAccessTarget =
  | { kind: "global" }
  | { kind: "scoped"; projectIds: string[]; sessionIds: string[] }
  | { kind: "session-upload"; projectId: string; sessionId: string }
  | { kind: "unknown" };

export function subscriptionAccessTarget(
  msg: RelaySubscribe,
): SubscriptionAccessTarget {
  const ids = (...values: unknown[]): string[] =>
    values.filter(
      (value): value is string => typeof value === "string" && value !== "",
    );
  switch (msg.channel) {
    case "activity":
      return { kind: "global" };
    case "session":
      return { kind: "scoped", projectIds: [], sessionIds: ids(msg.sessionId) };
    case "/api/experimental/conversation/subscribe":
      return {
        kind: "scoped",
        projectIds: [],
        sessionIds: ids(msg.query?.sessionId),
      };
    case "session-watch":
      return {
        kind: "scoped",
        projectIds: ids(msg.projectId),
        sessionIds: ids(msg.sessionId),
      };
    case "glossary":
    case "worktree":
      return { kind: "scoped", projectIds: ids(msg.projectId), sessionIds: [] };
    default:
      return { kind: "unknown" };
  }
}

/**
 * Admit an `upload_start`, or answer it with an error. The message reaches
 * storage without an HTTP request, so no route middleware judges it.
 */
export async function admitSessionUpload(
  { uploadId, projectId, sessionId }: RelayUploadStart,
  username: string | null,
  authorize:
    | ((params: {
        username: string | null;
        target: SubscriptionAccessTarget;
      }) => Promise<boolean>)
    | undefined,
  send: (msg: RelayUploadError) => void,
): Promise<boolean> {
  const permitted = authorize
    ? await authorize({
        username,
        target: { kind: "session-upload", projectId, sessionId },
      })
    : username === null;
  if (!permitted) {
    const error = "Not permitted for this user";
    send({ type: "upload_error", uploadId, error });
  }
  return permitted;
}
