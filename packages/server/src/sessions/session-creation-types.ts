/**
 * What saved session creation shares with its collaborators: who owns a
 * creation, its public projection, and the roles it needs or fills.
 * SessionCreationStore owns the records themselves.
 */
import type {
  ProviderName,
  SessionCreationStatus,
  UrlProjectId,
  YaSessionId,
} from "@yep-anywhere/shared";
import type { SessionMetadata } from "../metadata/session-metadata-types.js";
import type { SqliteDatabase } from "../storage/sqlite.js";
import type { SessionIdentityStore } from "./SessionIdentityStore.js";
import type { SessionRelationshipWriter } from "./SessionRelationshipWriter.js";

/** Trusted ownership, separate from descriptive client hints. Never stores grants. */
export type CreationOwner =
  | { kind: "superuser" }
  | { kind: "limited"; username: string };

export interface SessionCreationProjection {
  order: number;
  sessionId: YaSessionId;
  projectId: UrlProjectId;
  provider: ProviderName;
  createdAt: string;
  updatedAt: string;
  nativeBound: boolean;
  deleted: boolean;
  creation: SessionCreationStatus;
}

/** Saved creations' claims on sealed attachment bundles; unclaimed ones expire. */
export interface CreationAttachmentClaims {
  getAttachmentGroupId(
    owner: CreationOwner,
    requestId: string,
  ): string | undefined;
}

/**
 * The metadata owner's side of admitting a session. A creation, its identity,
 * lineage and first metadata commit together on one profile connection, so
 * every member here must use the connection the creation store was given.
 */
export interface SessionCreationMetadataPort {
  /** Throws unless `database` is this owner's own profile connection. */
  assertProfileConnection(database: SqliteDatabase): void;
  /**
   * Runs `write` and saves the new session's metadata in one transaction.
   * `write` must be synchronous; an existing session is never replaced.
   */
  commitNewSession<T>(
    database: SqliteDatabase,
    sessionId: string,
    metadata: SessionMetadata,
    write: () => T,
  ): T;
  readonly identities: Pick<
    SessionIdentityStore,
    "allocateWithinTransaction" | "bindWithinTransaction" | "resolveYa"
  >;
  readonly relationships: Pick<
    SessionRelationshipWriter,
    "creationWithinTransaction"
  >;
}
