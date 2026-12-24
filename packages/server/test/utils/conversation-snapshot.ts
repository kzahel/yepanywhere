import {
  MAX_SNAPSHOT_BYTES,
  SnapshotEnvelopeSchema,
  type SnapshotEnvelope,
} from "@yep-anywhere/shared/conversation-snapshot";

/** Parse a published snapshot, holding the producer to its encoded byte limit. */
export function decodeSnapshot(encoded: string): SnapshotEnvelope {
  if (Buffer.byteLength(encoded) > MAX_SNAPSHOT_BYTES)
    throw new Error("Snapshot byte limit exceeded");
  return SnapshotEnvelopeSchema.parse(JSON.parse(encoded));
}
