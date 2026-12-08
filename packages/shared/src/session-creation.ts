/** YA startup evidence is separate from native history and provider liveness. */
export interface SessionCreationStatus {
  /** Optional profile revision orders live status against in-flight snapshots. */
  revision?: number;
  state:
    | "saved"
    | "queued"
    | "dispatching"
    | "bound"
    | "failed"
    | "uncertain"
    | "deleted";
  /** Copying history is an admitted operation with no initial user turn. */
  kind?: "copy";
  /** False for preparation and transcript copies; no initial turn was submitted. */
  initialInputExpected?: false;
  attemptId: string;
  updatedAt: string;
  /** Safe refusal text recorded before provider startup. Absent on older servers. */
  failureDetail?: string;
  delivery: "not-admitted" | "uncertain" | "consumed";
  /**
   * Safe outcome codes. The `router-*` codes mean Agent Auth Router refused
   * the session's account before any provider started (2026-11), so nothing
   * was sent; older clients show their generic failure for them.
   * `router-credits-required` (2026-12) means every eligible account's
   * included usage is used up but paid Codex credits could continue it.
   * `provider-host-outdated` means the long-lived provider host lacks a
   * feature this server requires and must be restarted (2026-11); older
   * clients likewise show the generic failure.
   */
  failure?:
    | "startup-unavailable"
    | "claude-executable-unavailable"
    | "launch-refused"
    | "cancelled"
    | "router-login-required"
    | "router-refused"
    | "router-credits-required"
    | "provider-host-outdated";
}

/**
 * What first created a YA-owned session: a YA UI, or (`api`) an HTTP
 * request that identified no UI, such as an agent or script.
 */
export interface SessionCreationProvenance {
  surface: "web" | "desktop" | "api";
  /** Browser page origin, which may be a hosted UI rather than the server. */
  clientOrigin?: string;
  /** Version of the frontend bundle that submitted the create request. */
  clientVersion?: string;
  /** Desktop application's source commit, when its runtime reports one. */
  clientCommit?: string;
}

/** Durable creation acceptance; provider startup and delivery are separate facts. */
export interface SessionCreationReceipt {
  requestId: string;
  sessionId: string;
  projectId: string;
  provider: string;
  creation: SessionCreationStatus;
  serverTimestamp: number;
}

/** Preparing an empty session permits its first turn on the incumbent owner. */
export function isSessionCreationPending(
  creation: SessionCreationStatus | undefined,
): boolean {
  return Boolean(
    creation &&
      creation.delivery !== "consumed" &&
      !(
        creation.initialInputExpected === false &&
        (creation.state === "bound" ||
          (creation.state === "dispatching" && creation.kind !== "copy"))
      ),
  );
}
