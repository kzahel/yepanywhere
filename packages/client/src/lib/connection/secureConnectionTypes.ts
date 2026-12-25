import type { RelayChannel } from "@yep-anywhere/shared";
import type { ResumeObservation } from "../resumeDiagnostics";
import type { OpenRelayClientSocketOptions } from "./RelayClientSocket";
import type { SecureConnectionSocket } from "./SecureConnectionSocket";

/** Stored session for resumption (persisted to localStorage) */
export interface StoredSession {
  wsUrl: string;
  username: string;
  sessionId: string;
  /** Base64-encoded session key (32 bytes) */
  sessionKey: string;
  /**
   * Highest authenticated resume protocol version observed for this session.
   * Future resumes must prove at least this version.
   */
  resumeProtocolVersion?: number;
}

export type RelaySocketFactory = (
  options: OpenRelayClientSocketOptions,
) => Promise<SecureConnectionSocket>;

export interface RelayConnectionConfig {
  relayUrl: string;
  relayUsername: string;
  channel?: RelayChannel;
  openSocket?: RelaySocketFactory;
}

export type SessionEstablishmentKind = "password" | "resume";

export interface SecureConnectionCallbacks {
  /** Prevent superseded attempts from retiring credentials. */
  isAttemptCurrent?: () => boolean;
  /** Diagnostic probes never mutate active credentials. */
  diagnosticProbe?: boolean;
  onResumeObservation?: (event: ResumeObservation) => void;
  /** Session established (for storing session data). */
  onSessionEstablished?: (
    session: StoredSession,
    kind: SessionEstablishmentKind,
  ) => void | Promise<void>;
  /** Connection lost (for UI state updates). */
  onDisconnect?: (error: Error) => void;
  /** SRP authentication or resumption succeeded. */
  onAuthenticated?: () => void;
}
