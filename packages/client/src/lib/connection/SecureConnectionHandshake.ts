import type {
  ClientCapabilities,
  OriginMetadata,
  RemoteClientMessage,
  SrpClientHello,
  SrpClientProof,
  SrpSessionResume,
} from "@yep-anywhere/shared";
import {
  BinaryFormat,
  isCompressionSupported,
  isSrpError,
  isSrpServerChallenge,
  isSrpServerVerify,
  isSrpSessionInvalid,
  isSrpSessionResumeChallenge,
  isSrpSessionResumed,
} from "@yep-anywhere/shared";
import { getClientVersion } from "../clientVersion";
import { debugLog } from "../diagnostics/debugLog";
import type { ResumeObservation } from "../resumeDiagnostics";
import { getOrCreateBrowserProfileId } from "../storageKeys";
import type { ConnectionManager } from "./ConnectionManager";
import type { SecureConnectionSocket } from "./SecureConnectionSocket";
import { deriveSecretboxKey, deriveTransportKey } from "./nacl-wrapper";
import type { ResumeError, ResumeFailureKind } from "./resumeErrors";
import {
  CURRENT_RESUME_PROTOCOL_VERSION,
  GRACE_FULL_SRP_PROTOCOL_VERSION,
  generateResumeProof,
  readSrpVerifyServerInfoProof,
  verifyResumeServerProof,
} from "./secureConnectionResumeProof";
import type {
  SessionEstablishmentKind,
  StoredSession,
} from "./secureConnectionTypes";
import { SrpClientSession } from "./srp-client";

/** Connection authentication state */
export type ConnectionState =
  | "disconnected"
  | "connecting"
  | "srp_resume_init_sent"
  | "srp_resume_proof_sent"
  | "srp_hello_sent"
  | "srp_proof_sent"
  | "authenticated"
  | "failed";

/**
 * SRP login and session-resume steps run over an already open socket.
 *
 * This class owns the state only a handshake needs: the SRP session, the
 * resume nonces and the pinned resume protocol version. The abstract members
 * belong to the connection, which decides when each step runs and owns the
 * socket, its state, message sequencing and credential retirement.
 */
export abstract class SecureConnectionHandshake {
  protected srpSession: SrpClientSession | null = null;
  private sessionId: string | null = null;
  protected pendingResumeClientNonce: string | null = null;
  protected pendingResumeServerNonce: string | null = null;
  protected minimumResumeProtocolVersion: number | null = null;

  protected abstract ws: SecureConnectionSocket | null;
  protected abstract connectionState: ConnectionState;
  protected abstract sessionKey: Uint8Array | null;
  protected abstract storedSession: StoredSession | null;
  protected abstract connectionManager: ConnectionManager | null;
  protected abstract username: string;
  protected abstract password: string | null;
  protected abstract wsUrl: string;
  protected abstract onSessionEstablished?: (
    session: StoredSession,
    kind: SessionEstablishmentKind,
  ) => void | Promise<void>;
  protected abstract onAuthenticated?: () => void;

  protected abstract send(msg: RemoteClientMessage): void;
  protected abstract enqueueInboundMessage(data: unknown): void;
  protected abstract resetSequenceState(): void;
  protected abstract observeResume(
    event: ResumeObservation["event"],
    reason?: ResumeObservation["reason"],
  ): void;
  protected abstract makeResumeError(
    kind: ResumeFailureKind,
    message: string,
  ): ResumeError;
  protected abstract quarantineResume(
    kind: "rejected" | "incompatible",
    reason?: ResumeObservation["reason"],
  ): Promise<void>;

  private acceptAuthenticatedResumeProtocolVersion(
    resumeProtocolVersion: number,
    minimumProtocolVersion = CURRENT_RESUME_PROTOCOL_VERSION,
  ): boolean {
    if (
      !Number.isSafeInteger(resumeProtocolVersion) ||
      resumeProtocolVersion < minimumProtocolVersion
    ) {
      return false;
    }
    const pinnedResumeProtocolVersion = Math.max(
      this.minimumResumeProtocolVersion ?? 0,
      this.storedSession?.resumeProtocolVersion ?? 0,
    );
    if (
      pinnedResumeProtocolVersion > 0 &&
      resumeProtocolVersion < pinnedResumeProtocolVersion
    ) {
      return false;
    }
    this.minimumResumeProtocolVersion = Math.max(
      pinnedResumeProtocolVersion,
      resumeProtocolVersion,
    );
    return true;
  }

  private acceptGraceProtocolVersion(resumeProtocolVersion: number): boolean {
    return this.acceptAuthenticatedResumeProtocolVersion(
      resumeProtocolVersion,
      GRACE_FULL_SRP_PROTOCOL_VERSION,
    );
  }

  /**
   * Start the full SRP handshake (when session resume fails or no stored session).
   */
  protected async startFullSrpHandshake(
    _authRejectHandler: (err: Error) => void,
  ): Promise<void> {
    if (!this.password) {
      throw new Error("Password required for SRP authentication");
    }

    this.pendingResumeClientNonce = null;
    this.pendingResumeServerNonce = null;
    debugLog("[SecureConnection] Starting full SRP handshake");
    this.srpSession = new SrpClientSession();
    await this.srpSession.generateHello(this.username, this.password);

    const browserProfileId = getOrCreateBrowserProfileId();
    const originMetadata: OriginMetadata = {
      origin: window.location.origin,
      scheme: window.location.protocol.replace(":", ""),
      hostname: window.location.hostname,
      port: window.location.port
        ? Number.parseInt(window.location.port, 10)
        : null,
      userAgent: navigator.userAgent,
    };

    const hello: SrpClientHello = {
      type: "srp_hello",
      identity: this.username,
      browserProfileId,
      originMetadata,
    };
    this.ws?.send(JSON.stringify(hello));
    this.connectionState = "srp_hello_sent";
    debugLog("[SecureConnection] SRP hello sent");
  }

  /**
   * Handle session resume response.
   */
  protected async handleSrpResumeResponse(
    data: string,
    resolve: () => void,
    reject: (err: Error) => void,
  ): Promise<void> {
    if (
      this.connectionState !== "srp_resume_init_sent" &&
      this.connectionState !== "srp_resume_proof_sent"
    )
      return;
    try {
      const msg = JSON.parse(data);

      if (isSrpSessionResumeChallenge(msg)) {
        if (!this.storedSession) {
          reject(new Error("No stored session for resumption"));
          return;
        }
        if (msg.sessionId !== this.storedSession.sessionId) {
          this.connectionState = "failed";
          reject(
            this.makeResumeError(
              "verification",
              "Resume challenge session mismatch",
            ),
          );
          this.ws?.close();
          return;
        }
        this.observeResume("challenge");
        this.pendingResumeServerNonce = msg.nonce;

        const proof = generateResumeProof(
          this.storedSession.sessionKey,
          msg.nonce,
          this.storedSession.sessionId,
        );
        const resume: SrpSessionResume = {
          type: "srp_resume",
          identity: this.username,
          sessionId: this.storedSession.sessionId,
          proof,
        };
        this.ws?.send(JSON.stringify(resume));
        this.connectionState = "srp_resume_proof_sent";
        this.observeResume("proof");
        debugLog("[SecureConnection] SRP resume proof sent");
        return;
      }

      if (isSrpSessionResumed(msg)) {
        if (!this.storedSession) {
          reject(new Error("No stored session for resumption"));
          return;
        }
        if (msg.sessionId !== this.storedSession.sessionId) {
          this.connectionState = "failed";
          reject(
            this.makeResumeError(
              "verification",
              "Resume response session mismatch",
            ),
          );
          this.ws?.close();
          return;
        }
        const baseSessionKey = Uint8Array.from(
          atob(this.storedSession.sessionKey),
          (c) => c.charCodeAt(0),
        );
        if (
          !msg.transportNonce ||
          msg.transportNonce !== this.pendingResumeServerNonce
        ) {
          console.error("[SecureConnection] Resume server proof failed");
          this.connectionState = "failed";
          reject(
            this.makeResumeError(
              "verification",
              "Resume server verification failed",
            ),
          );
          this.ws?.close();
          return;
        }
        const transportNonce = msg.transportNonce;
        let authenticatedResumeProtocolVersion =
          GRACE_FULL_SRP_PROTOCOL_VERSION;
        if (msg.serverProof) {
          const proofProtocolVersion = verifyResumeServerProof({
            serverProof: msg.serverProof,
            baseSessionKey,
            sessionId: this.storedSession.sessionId,
            transportNonce,
            pendingClientNonce: this.pendingResumeClientNonce,
            pendingServerNonce: this.pendingResumeServerNonce,
          });
          if (
            proofProtocolVersion === null ||
            !this.acceptAuthenticatedResumeProtocolVersion(proofProtocolVersion)
          ) {
            console.error("[SecureConnection] Resume server proof failed");
            this.connectionState = "failed";
            reject(
              this.makeResumeError(
                "verification",
                "Resume server verification failed",
              ),
            );
            this.ws?.close();
            return;
          }
          authenticatedResumeProtocolVersion = proofProtocolVersion;
        } else if (
          !this.acceptGraceProtocolVersion(GRACE_FULL_SRP_PROTOCOL_VERSION)
        ) {
          console.error(
            "[SecureConnection] Resume would downgrade authenticated protocol",
          );
          this.connectionState = "failed";
          reject(
            this.makeResumeError(
              "verification",
              "Resume server verification failed",
            ),
          );
          this.ws?.close();
          return;
        }
        debugLog("[SecureConnection] Session resumed successfully");
        this.sessionKey = deriveTransportKey(baseSessionKey, transportNonce);
        this.sessionId = msg.sessionId;
        this.connectionState = "authenticated";
        this.observeResume("authenticated");
        this.pendingResumeClientNonce = null;
        this.pendingResumeServerNonce = null;
        this.storedSession = {
          ...this.storedSession,
          resumeProtocolVersion: authenticatedResumeProtocolVersion,
        };
        this.resetSequenceState();

        if (this.ws) {
          this.ws.onmessage = (event) => this.enqueueInboundMessage(event.data);
        }

        await this.onSessionEstablished?.(this.storedSession, "resume");
        this.sendCapabilities();
        this.connectionManager?.markConnected();
        this.onAuthenticated?.();
        resolve();
        return;
      }

      if (isSrpSessionInvalid(msg)) {
        // A plaintext refusal is evidence received, not proof of permanent invalidity.
        const reason =
          msg.reason === "expired" || msg.reason === "invalid_proof"
            ? msg.reason
            : "unknown";
        await this.quarantineResume("rejected", reason);
        if (!this.password) {
          debugLog(
            `[SecureConnection] Session resume failed: ${reason} (no password for fallback)`,
          );
          this.connectionState = "failed";
          reject(
            this.makeResumeError(
              "rejected",
              `Server rejected session resume: ${reason}`,
            ),
          );
          this.ws?.close();
          return;
        }

        debugLog(
          `[SecureConnection] Session resume failed: ${reason}, falling back to SRP`,
        );
        this.storedSession = null;
        await this.startFullSrpHandshake(reject);
        return;
      }

      if (isSrpError(msg)) {
        if (msg.code !== "server_error")
          await this.quarantineResume("rejected");
        console.error("[SecureConnection] SRP error during resume");
        this.connectionState = "failed";
        reject(
          this.makeResumeError(
            msg.code === "server_error" ? "server" : "rejected",
            "Server refused session resume",
          ),
        );
        this.ws?.close();
        return;
      }

      console.warn("[SecureConnection] Unexpected message during resume");
      this.connectionState = "failed";
      reject(
        this.makeResumeError("protocol", "Unexpected message during resume"),
      );
      this.ws?.close();
    } catch {
      console.error("[SecureConnection] Resume response error");
      this.connectionState = "failed";
      reject(
        this.makeResumeError("protocol", "Malformed session resume response"),
      );
      this.ws?.close();
    }
  }

  /**
   * Handle SRP challenge message from server.
   */
  protected async handleSrpChallenge(
    data: string,
    _resolve: () => void,
    reject: (err: Error) => void,
  ): Promise<void> {
    try {
      const msg = JSON.parse(data);

      if (isSrpError(msg)) {
        console.error("[SecureConnection] SRP error:", msg.message);
        this.connectionState = "failed";
        reject(new Error(`Authentication failed: ${msg.message}`));
        this.ws?.close();
        return;
      }

      if (!isSrpServerChallenge(msg)) {
        console.warn(
          "[SecureConnection] Unexpected message during SRP challenge:",
          msg,
        );
        this.connectionState = "failed";
        reject(
          new Error(
            `Unexpected message during SRP challenge: ${msg?.type ?? "unknown"}`,
          ),
        );
        this.ws?.close();
        return;
      }

      if (!this.srpSession) {
        reject(new Error("No SRP session"));
        return;
      }

      debugLog("[SecureConnection] Received SRP challenge");

      const { A, M1 } = await this.srpSession.processChallenge(msg.salt, msg.B);

      const proof: SrpClientProof = {
        type: "srp_proof",
        A,
        M1,
      };
      this.ws?.send(JSON.stringify(proof));
      this.connectionState = "srp_proof_sent";
      debugLog("[SecureConnection] SRP proof sent");
    } catch (err) {
      console.error("[SecureConnection] SRP challenge error:", err);
      this.connectionState = "failed";
      reject(err instanceof Error ? err : new Error(String(err)));
      this.ws?.close();
    }
  }

  /**
   * Handle SRP verify message from server.
   */
  protected async handleSrpVerify(
    data: string,
    resolve: () => void,
    reject: (err: Error) => void,
  ): Promise<void> {
    try {
      const msg = JSON.parse(data);

      if (isSrpError(msg)) {
        console.error("[SecureConnection] SRP error:", msg.message);
        this.connectionState = "failed";
        reject(new Error(`Authentication failed: ${msg.message}`));
        this.ws?.close();
        return;
      }

      if (!isSrpServerVerify(msg)) {
        console.warn(
          "[SecureConnection] Unexpected message during SRP verify:",
          msg,
        );
        this.connectionState = "failed";
        reject(
          new Error(
            `Unexpected message during SRP verify: ${msg?.type ?? "unknown"}`,
          ),
        );
        this.ws?.close();
        return;
      }

      if (!this.srpSession) {
        reject(new Error("No SRP session"));
        return;
      }

      debugLog("[SecureConnection] Received SRP verify");

      const valid = await this.srpSession.verifyServer(msg.M2);
      if (!valid) {
        console.error("[SecureConnection] Server verification failed");
        this.connectionState = "failed";
        reject(new Error("Server verification failed"));
        this.ws?.close();
        return;
      }

      const rawKey = this.srpSession.getSessionKey();
      if (!rawKey) {
        reject(new Error("No session key"));
        return;
      }
      const baseSessionKey = deriveSecretboxKey(rawKey);
      if (!msg.sessionId || !msg.transportNonce) {
        console.error(
          "[SecureConnection] SRP verify missing required protocol metadata",
        );
        this.connectionState = "failed";
        reject(new Error("Server protocol verification failed"));
        this.ws?.close();
        return;
      }
      let authenticatedResumeProtocolVersion = GRACE_FULL_SRP_PROTOCOL_VERSION;
      if (msg.serverInfoProof) {
        const proofProtocolVersion = readSrpVerifyServerInfoProof({
          serverInfoProof: msg.serverInfoProof,
          baseSessionKey,
          sessionId: msg.sessionId,
          transportNonce: msg.transportNonce,
        });
        if (
          typeof proofProtocolVersion !== "number" ||
          !this.acceptAuthenticatedResumeProtocolVersion(proofProtocolVersion)
        ) {
          console.error("[SecureConnection] SRP server info proof failed");
          this.connectionState = "failed";
          reject(new Error("Server protocol verification failed"));
          this.ws?.close();
          return;
        }
        authenticatedResumeProtocolVersion = proofProtocolVersion;
      } else if (
        !this.acceptGraceProtocolVersion(GRACE_FULL_SRP_PROTOCOL_VERSION)
      ) {
        console.error(
          "[SecureConnection] SRP verify would downgrade authenticated protocol",
        );
        this.connectionState = "failed";
        reject(new Error("Server protocol verification failed"));
        this.ws?.close();
        return;
      }
      this.sessionKey = deriveTransportKey(baseSessionKey, msg.transportNonce);
      this.sessionId = msg.sessionId;
      this.connectionState = "authenticated";
      this.resetSequenceState();

      const sessionKeyBase64 = btoa(
        Array.from(baseSessionKey)
          .map((b) => String.fromCharCode(b))
          .join(""),
      );
      this.storedSession = {
        wsUrl: this.wsUrl,
        username: this.username,
        sessionId: this.sessionId,
        sessionKey: sessionKeyBase64,
        resumeProtocolVersion: authenticatedResumeProtocolVersion,
      };
      await this.onSessionEstablished?.(this.storedSession, "password");

      this.sendCapabilities();
      this.connectionManager?.markConnected();
      this.onAuthenticated?.();

      debugLog("[SecureConnection] Authentication complete");
      resolve();
    } catch (err) {
      console.error("[SecureConnection] SRP verify error:", err);
      this.connectionState = "failed";
      reject(err instanceof Error ? err : new Error(String(err)));
      this.ws?.close();
    }
  }

  /**
   * Send client capabilities to the server.
   * Called immediately after SRP authentication completes.
   */
  private sendCapabilities(): void {
    const formats: number[] = [
      BinaryFormat.JSON,
      BinaryFormat.BINARY_UPLOAD,
      BinaryFormat.SPEECH_AUDIO,
      BinaryFormat.TRANSPORT_CHUNK,
    ];

    if (isCompressionSupported()) {
      formats.push(BinaryFormat.COMPRESSED_JSON);
    }

    const msg: ClientCapabilities = {
      type: "client_capabilities",
      version: getClientVersion(),
      capabilityBits: [],
      formats: formats as ClientCapabilities["formats"],
    };

    debugLog(
      `[SecureConnection] Sending capabilities: formats=${formats.map((f) => `0x${f.toString(16).padStart(2, "0")}`).join(", ")}`,
    );

    try {
      this.send(msg);
    } catch (err) {
      console.warn("[SecureConnection] Failed to send capabilities:", err);
    }
  }
}
