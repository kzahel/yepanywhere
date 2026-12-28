/**
 * RemoteSessionService manages active sessions for remote access.
 * Session persistence to disk is optional and disabled by default.
 *
 * When a client successfully authenticates via SRP, a session is created
 * with the derived session key. Clients can then reconnect without
 * re-entering their password by presenting the session ID and a proof
 * (encrypted timestamp) that demonstrates possession of the session key.
 *
 * Sessions expire after:
 * - 7 days of inactivity (idle timeout)
 * - 30 days total (max lifetime)
 *
 * Sessions are invalidated when:
 * - User changes password
 * - User explicitly logs out
 * - Max sessions per user is exceeded (oldest evicted)
 */

import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { SrpPrincipal } from "../auth/principal.js";
import { getLogger } from "../logging/logger.js";
import { decrypt } from "../crypto/nacl-wrapper.js";
import {
  OWNER_READ_WRITE_FILE_MODE,
  enforceOwnerReadWriteFilePermissions,
} from "../utils/filePermissions.js";
import { createCoalescingSaver } from "../lib/coalescingSaver.js";
import { writeFileAtomically } from "../utils/writeFileAtomically.js";

/** How long a session can be idle before expiring (7 days) */
const IDLE_TIMEOUT_MS = 7 * 24 * 60 * 60 * 1000;

/** Maximum lifetime of a session (30 days) */
const MAX_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;

/** Maximum proof timestamp age (5 minutes) */
const MAX_PROOF_AGE_MS = 5 * 60 * 1000;

/** Maximum sessions per user */
const MAX_SESSIONS_PER_USER = 5;

const CURRENT_VERSION = 1;

/** Connection metadata captured when a session is created */
export interface SessionConnectionMetadata {
  /** Browser profile identifier linking to device */
  browserProfileId?: string;
  /** User agent string for device/browser identification */
  userAgent?: string;
  /** Origin URL where the connection came from */
  origin?: string;
}

export interface RemoteSession {
  /** Unique session identifier */
  sessionId: string;
  /** Username this session belongs to */
  username: string;
  /** Session key for encryption (base64-encoded) */
  sessionKey: string;
  /** When the session was created (ISO timestamp) */
  createdAt: string;
  /** When the session was last used (ISO timestamp) */
  lastUsed: string;
  /** Browser profile ID that created this session */
  browserProfileId?: string;
  /** User agent string of device that created this session */
  userAgent?: string;
  /** Origin URL where this session was created from */
  origin?: string;
  /** When the session was last actively connected (ISO timestamp) */
  lastConnectedAt?: string;
  /** Registered security client that proved ownership of this session. */
  securityClientId?: string;
  /** Whose login this is; absent on one saved by an older server. */
  principal?: SrpPrincipal;
}

export type RemoteSessionPublic = Omit<
  RemoteSession,
  "sessionKey" | "principal"
>;
export type RemoteSessionEvictionListener = (
  session: RemoteSessionPublic,
) => Promise<void> | void;

function toPublicSession({
  sessionKey: _key,
  principal: _principal,
  ...session
}: RemoteSession): RemoteSessionPublic {
  return session;
}

interface RemoteSessionsState {
  /** Schema version for future migrations */
  version: number;
  /** Active sessions indexed by sessionId */
  sessions: Record<string, RemoteSession>;
}

export interface RemoteSessionServiceOptions {
  /** Directory to store state (defaults to dataDir) */
  dataDir: string;
  /** Whether remote sessions should persist to disk (default: false/in-memory only) */
  persistSessionsToDisk?: boolean;
}

export class RemoteSessionService {
  private state: RemoteSessionsState;
  private dataDir: string;
  private filePath: string;
  private persistSessionsToDisk: boolean;
  private saver = createCoalescingSaver(() => this.doSave());

  /** Wait for saves already queued; never starts a write. */
  async waitForPendingWrites(): Promise<void> {
    await this.saver.idle();
  }
  private cleanupTimer: ReturnType<typeof setInterval> | null = null;
  private initialized = false;
  private evictionListener: RemoteSessionEvictionListener | null = null;

  constructor(options: RemoteSessionServiceOptions) {
    this.dataDir = options.dataDir;
    this.filePath = path.join(this.dataDir, "remote-sessions.json");
    this.persistSessionsToDisk = options.persistSessionsToDisk ?? false;
    this.state = { version: CURRENT_VERSION, sessions: {} };
  }

  /**
   * Initialize the service by loading state from disk and starting cleanup.
   */
  async initialize(): Promise<void> {
    if (this.initialized) {
      return;
    }

    await fs.mkdir(this.dataDir, { recursive: true });

    if (this.persistSessionsToDisk) {
      await this.loadStateFromDisk();
    } else {
      // In-memory mode: never load persisted session keys from disk.
      this.state = { version: CURRENT_VERSION, sessions: {} };
      await this.deleteStateFile();
    }

    // Clean up expired sessions on startup
    await this.cleanupExpiredSessions();

    // Run cleanup every hour
    this.cleanupTimer = setInterval(
      () => {
        void this.cleanupExpiredSessions();
      },
      60 * 60 * 1000,
    );

    this.initialized = true;
  }

  /**
   * Enable/disable disk persistence for remote sessions at runtime.
   * When disabled, the persisted session file is deleted.
   */
  async setDiskPersistenceEnabled(enabled: boolean): Promise<void> {
    if (this.persistSessionsToDisk === enabled) {
      return;
    }

    this.persistSessionsToDisk = enabled;

    // If called before initialize(), just update the mode.
    if (!this.initialized) {
      return;
    }

    if (enabled) {
      await this.saver.save();
      return;
    }

    // Let in-flight/queued writes settle, then remove on-disk session keys;
    // a write landing just before deletion leaves the same end state.
    await this.saver.idle();

    await this.deleteStateFile();
  }

  isDiskPersistenceEnabled(): boolean {
    return this.persistSessionsToDisk;
  }

  setEvictionListener(listener: RemoteSessionEvictionListener | null): void {
    this.evictionListener = listener;
  }

  private async loadStateFromDisk(): Promise<void> {
    try {
      await enforceOwnerReadWriteFilePermissions(
        this.filePath,
        "[RemoteSessionService]",
      );

      const content = await fs.readFile(this.filePath, "utf-8");
      const parsed = JSON.parse(content) as RemoteSessionsState;

      if (parsed.version === CURRENT_VERSION) {
        this.state = parsed;
      } else {
        // Future: handle migrations
        this.state = {
          version: CURRENT_VERSION,
          sessions: parsed.sessions ?? {},
        };
        await this.saver.save();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        console.warn(
          "[RemoteSessionService] Failed to load state, starting fresh:",
          error,
        );
      }
      this.state = { version: CURRENT_VERSION, sessions: {} };
    }
  }

  private async deleteStateFile(): Promise<void> {
    try {
      await fs.unlink(this.filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        console.warn(
          "[RemoteSessionService] Failed to delete persisted session file:",
          error,
        );
      }
    }
  }

  /**
   * Stop the service and cleanup timer.
   */
  shutdown(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
  }

  /**
   * Create a new session after successful SRP authentication.
   * @param username - The authenticated username
   * @param sessionKey - The derived secretbox key (32 bytes)
   * @param metadata - Optional connection metadata (browserProfileId, userAgent, origin)
   * @param principal - Whose login the SRP proof established
   * @returns The new session ID
   */
  async createSession(
    username: string,
    sessionKey: Uint8Array,
    metadata?: SessionConnectionMetadata,
    principal?: SrpPrincipal,
  ): Promise<string> {
    const sessionId = randomUUID();
    const now = new Date().toISOString();

    const session: RemoteSession = {
      sessionId,
      username,
      sessionKey: Buffer.from(sessionKey).toString("base64"),
      createdAt: now,
      lastUsed: now,
      browserProfileId: metadata?.browserProfileId,
      userAgent: metadata?.userAgent,
      origin: metadata?.origin,
      lastConnectedAt: now,
      principal,
    };

    this.state.sessions[sessionId] = session;

    // Enforce max sessions per user
    await this.enforceMaxSessions(username);

    await this.saver.save();
    return sessionId;
  }

  /**
   * Look up a session by ID.
   * @returns The session if found and not expired, null otherwise
   */
  /** Local diagnostic classification; never sent to the unauthenticated client. */
  getResumeSessionFailure(
    sessionId: string,
  ): "missing_session" | "expired_session" | null {
    const session = this.state.sessions[sessionId];
    return !session
      ? "missing_session"
      : this.isExpired(session)
        ? "expired_session"
        : null;
  }

  getSession(sessionId: string): RemoteSession | null {
    const session = this.state.sessions[sessionId];
    if (!session) return null;

    // Check expiration
    if (this.isExpired(session)) {
      // Don't await - let it clean up in background
      void this.deleteSession(sessionId);
      return null;
    }

    return session;
  }

  /**
   * Validate a session resume proof.
   *
   * The proof is an encrypted payload containing timestamp + sessionId + challenge.
   * We decrypt it with the stored session key, verify freshness, and bind it to
   * the server-issued challenge for this connection.
   *
   * @param sessionId - The session to validate
   * @param proof - Encrypted proof (JSON: { nonce: string, ciphertext: string })
   * @param expectedChallenge - Server-issued one-time challenge nonce
   * @returns The session if valid, null otherwise
   */
  async validateProof(
    sessionId: string,
    proof: string,
    expectedChallenge: string,
  ): Promise<RemoteSession | null> {
    const refuse = (reason: string) => {
      getLogger().info(
        {
          event: "srp_resume_refused",
          phase: "proof",
          sessionId: sessionId.slice(0, 256),
          reason,
        },
        "SRP resume proof refused",
      );
      return null;
    };
    const failure = this.getResumeSessionFailure(sessionId);
    const session = this.getSession(sessionId);
    if (!session) return refuse(failure ?? "missing_session");

    try {
      // Parse the proof (should be JSON with nonce and ciphertext)
      const { nonce, ciphertext } = JSON.parse(proof) as {
        nonce: string;
        ciphertext: string;
      };

      // Get session key
      const sessionKey = Buffer.from(session.sessionKey, "base64");

      // Decrypt the proof
      const plaintext = decrypt(nonce, ciphertext, sessionKey);
      if (!plaintext) return refuse("invalid_proof");

      const proofData = JSON.parse(plaintext) as {
        timestamp: number;
        sessionId: string;
        challenge: string;
      };
      const now = Date.now();

      // Verify the proof is fresh and bound to this resume attempt
      const clockSkewMs = Math.abs(now - proofData.timestamp);
      if (
        !Number.isFinite(proofData.timestamp) ||
        clockSkewMs > MAX_PROOF_AGE_MS
      ) {
        return refuse("timestamp_skew");
      }
      if (proofData.sessionId !== sessionId) {
        return refuse("session_mismatch");
      }
      if (proofData.challenge !== expectedChallenge) {
        return refuse("challenge_mismatch");
      }

      // Update last used time
      session.lastUsed = new Date().toISOString();
      await this.saver.save();

      return session;
    } catch {
      return refuse("malformed_proof");
    }
  }

  /**
   * Get the session key for a valid session.
   * @returns The 32-byte session key, or null if session not found
   */
  getSessionKey(sessionId: string): Uint8Array | null {
    const session = this.getSession(sessionId);
    if (!session) return null;
    return Buffer.from(session.sessionKey, "base64");
  }

  /**
   * Delete a specific session.
   */
  async deleteSession(sessionId: string): Promise<void> {
    if (this.state.sessions[sessionId]) {
      delete this.state.sessions[sessionId];
      await this.saver.save();
    }
  }

  /**
   * Update lastConnectedAt timestamp for a session.
   * Called when a client subscribes to activity events.
   */
  async updateLastConnected(sessionId: string): Promise<void> {
    const session = this.state.sessions[sessionId];
    if (session) {
      session.lastConnectedAt = new Date().toISOString();
      await this.saver.save();
    }
  }

  /**
   * Record the principal on a pre-upgrade session once verified on resume,
   * so it remains explicitly bound if limited users are enabled later.
   */
  async bindLegacyPrincipal(
    sessionId: string,
    principal: SrpPrincipal,
  ): Promise<void> {
    const session = this.state.sessions[sessionId];
    if (session && !session.principal) {
      session.principal = principal;
      await this.saver.save();
    }
  }

  async attachSecurityClient(
    sessionId: string,
    username: string,
    securityClientId: string,
  ): Promise<boolean> {
    const session = this.state.sessions[sessionId];
    if (!session || session.username !== username) return false;
    if (
      session.securityClientId &&
      session.securityClientId !== securityClientId
    ) {
      return false;
    }
    if (session.securityClientId === securityClientId) return true;
    session.securityClientId = securityClientId;
    await this.saver.save();
    return true;
  }

  async invalidateSecurityClientSessions(
    securityClientId: string,
  ): Promise<number> {
    let count = 0;
    for (const [sessionId, session] of Object.entries(this.state.sessions)) {
      if (session.securityClientId === securityClientId) {
        delete this.state.sessions[sessionId];
        count += 1;
      }
    }
    if (count > 0) {
      await this.saver.save();
    }
    return count;
  }

  async invalidateBrowserProfileSessions(
    browserProfileId: string,
  ): Promise<number> {
    let count = 0;
    for (const [sessionId, session] of Object.entries(this.state.sessions)) {
      if (session.browserProfileId === browserProfileId) {
        delete this.state.sessions[sessionId];
        count += 1;
      }
    }
    if (count > 0) {
      await this.saver.save();
    }
    return count;
  }

  listSecurityClientSessions(securityClientId: string): RemoteSessionPublic[] {
    return this.listSessions().filter(
      (session) => session.securityClientId === securityClientId,
    );
  }

  /**
   * Invalidate all sessions for a user (e.g., on password change).
   * When `nonOwnerOnly` is true, sessions explicitly recorded as `owner` are
   * preserved while both `limited` and legacy principal-less sessions are
   * removed.
   */
  async invalidateUserSessions(
    username: string,
    options?: { nonOwnerOnly?: boolean },
  ): Promise<number> {
    const nonOwnerOnly = options?.nonOwnerOnly === true;
    let count = 0;
    for (const [sessionId, session] of Object.entries(this.state.sessions)) {
      if (session.username !== username) continue;
      if (nonOwnerOnly && session.principal?.kind === "owner") continue;
      delete this.state.sessions[sessionId];
      count++;
    }
    if (count > 0) {
      await this.saver.save();
    }
    return count;
  }

  /**
   * Remove all legacy sessions saved without a recorded principal. Used when
   * Limited Users is enabled or holds user records so ambiguous pre-upgrade
   * sessions cannot linger and later be promoted if limited users are cleared.
   */
  async purgeLegacySessions(): Promise<number> {
    let count = 0;
    for (const [sessionId, session] of Object.entries(this.state.sessions)) {
      if (session.principal) continue;
      delete this.state.sessions[sessionId];
      count++;
    }
    if (count > 0) {
      await this.saver.save();
    }
    return count;
  }

  /**
   * Get count of active sessions for a user.
   */
  getSessionCount(username: string): number {
    return Object.values(this.state.sessions).filter(
      (s) => s.username === username && !this.isExpired(s),
    ).length;
  }

  /**
   * List all active sessions (without session keys for security).
   */
  listSessions(): RemoteSessionPublic[] {
    return Object.values(this.state.sessions)
      .filter((s) => !this.isExpired(s))
      .map(toPublicSession)
      .sort(
        (a, b) =>
          new Date(b.lastUsed).getTime() - new Date(a.lastUsed).getTime(),
      );
  }

  /**
   * Check if a session is expired.
   */
  private isExpired(session: RemoteSession): boolean {
    const now = Date.now();
    const createdAt = new Date(session.createdAt).getTime();
    const lastUsed = new Date(session.lastUsed).getTime();

    // Check max lifetime
    if (now - createdAt > MAX_LIFETIME_MS) {
      return true;
    }

    // Check idle timeout
    if (now - lastUsed > IDLE_TIMEOUT_MS) {
      return true;
    }

    return false;
  }

  /**
   * Enforce maximum sessions per user (evict oldest).
   */
  private async enforceMaxSessions(username: string): Promise<void> {
    const userSessions = Object.values(this.state.sessions)
      .filter((s) => s.username === username)
      .sort(
        (a, b) =>
          new Date(a.lastUsed).getTime() - new Date(b.lastUsed).getTime(),
      );

    while (userSessions.length > MAX_SESSIONS_PER_USER) {
      const oldest = userSessions.shift();
      if (oldest) {
        delete this.state.sessions[oldest.sessionId];
        if (this.evictionListener) {
          await this.evictionListener(toPublicSession(oldest));
        }
      }
    }
  }

  /**
   * Clean up expired sessions.
   */
  private async cleanupExpiredSessions(): Promise<void> {
    let cleaned = 0;
    for (const [sessionId, session] of Object.entries(this.state.sessions)) {
      if (this.isExpired(session)) {
        delete this.state.sessions[sessionId];
        cleaned++;
      }
    }
    if (cleaned > 0) {
      console.log(
        `[RemoteSessionService] Cleaned up ${cleaned} expired sessions`,
      );
      await this.saver.save();
    }
  }

  private async doSave(): Promise<void> {
    if (!this.persistSessionsToDisk) {
      return;
    }

    const content = JSON.stringify(this.state, null, 2);
    // Atomic: an in-place write interrupted by shutdown leaves an empty file.
    // A cache of relay logins, so an unreadable one still starts fresh.
    await writeFileAtomically(this.filePath, content, {
      mode: OWNER_READ_WRITE_FILE_MODE,
      durable: true,
    });
    await enforceOwnerReadWriteFilePermissions(
      this.filePath,
      "[RemoteSessionService]",
    );
  }
}
