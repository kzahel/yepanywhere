import type { NativeSessionRef } from "@yep-anywhere/shared";

export const SESSION_RELATIONSHIP_TYPES = [
  "created_session",
  "provider_child",
  "forked_from",
  "cloned_from",
  "derived_from",
  "aside_of",
  "continued_from",
  "launched_harness",
] as const;
export type SessionRelationshipType =
  (typeof SESSION_RELATIONSHIP_TYPES)[number];

/** Internal references only. Native storage scopes must never enter wire views. */
export type RelationshipResource =
  | { kind: "session"; serverId: string; sessionId: string }
  | { kind: "native"; serverId: string; native: NativeSessionRef };
export type RelationshipTrust =
  | "local-authenticated"
  | "peer-attested"
  | "provider-observed"
  | "command-observed";

/** Small display/anchor facts, never prompts, tool output or credentials. */
export interface RelationshipMetadata {
  title?: string;
  agentType?: string;
  toolUseId?: string;
  /** Native command time, separate from the index observation time. */
  sourceTimestamp?: string;
  spawnDepth?: number;
  receiptId?: string;
  launchId?: string;
  boundaryId?: string;
  nativeUpdatedAt?: string;
}
export interface RelationshipFact {
  type: SessionRelationshipType;
  source: RelationshipResource;
  target: RelationshipResource;
  recordKey: string;
  trust: RelationshipTrust;
  metadata?: RelationshipMetadata;
}
export interface RelationshipObservation {
  producer: string;
  sourceKey: string;
  sourceVersion: string;
  extractorVersion: number;
  observedAt: string;
}
export interface RelationshipCheckpoint {
  revision: number;
  sourceVersion: string;
  extractorVersion: number;
  state: "partial" | "complete";
  /** Adapter-owned bounded progress, including unresolved launch ids if needed. */
  cursor: string;
}
export interface StoredRelationship {
  id: string;
  type: SessionRelationshipType;
  source: RelationshipResource;
  target: RelationshipResource;
}
export interface RelationshipEvidence extends RelationshipObservation {
  recordKey: string;
  trust: RelationshipTrust;
  state: "active" | "superseded" | "retracted";
  metadata: RelationshipMetadata;
}
