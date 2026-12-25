import { isYaSessionId } from "@yep-anywhere/shared";
import type { SqliteDatabase, SqliteStatement } from "../storage/sqlite.js";
import { runOutsideRequestContext } from "../lib/outsideRequestContext.js";
import type { SessionMetadata } from "../metadata/SessionMetadataService.js";
import type {
  CreationRelationshipSource,
  OutboundRelationshipSource,
  SessionRelationshipWriter,
} from "./SessionRelationshipWriter.js";

const PRODUCER = "ya-relationship-reconciliation-v1";
const SOURCE = "profile";
const BATCH = 100;
// Saved cursors name phases by position. Phase 2 read agent_api_receipts,
// dropped by migration 039; it stays as an empty slot so a cursor saved before
// then still resumes at the right table. Its creator relationships remain.
const tables = [
  "session_creations",
  "session_metadata",
  null,
  "peer_api_outbound",
] as const;
// Project only relationship fields: saved prompt bodies, credential ids and
// proof material never leave SQLite for reconciliation or enter graph rows.
const keys = ["id", "session_id", null, "id"] as const;
const projections = [
  `json_object('id', id, 'sessionId', session_id, 'createdAt', created_at,
    'nativeReceiptId', CASE WHEN owner_key = 'superuser' AND request_key = initial_input_id
      AND initial_input_id = json_extract(payload_json, '$.input.nativeReceiptId') THEN initial_input_id ELSE NULL END,
    'copy', CASE WHEN json_extract(payload_json, '$.copy.kind') IN ('fork', 'clone')
      THEN json_object('kind', json_extract(payload_json, '$.copy.kind'),
        'sourceSessionId', json_extract(payload_json, '$.copy.sourceSessionId'),
        'upToMessageId', json_extract(payload_json, '$.copy.upToMessageId'),
        'boundary', json_object('kind', json_extract(payload_json, '$.copy.boundary.kind'),
          'messageId', json_extract(payload_json, '$.copy.boundary.messageId'),
          'turnId', json_extract(payload_json, '$.copy.boundary.turnId'),
          'entryId', json_extract(payload_json, '$.copy.boundary.entryId'))) ELSE NULL END,
    'lineage', json_object('asideOf', json_extract(payload_json, '$.lineage.asideOf'),
      'continuedFrom', json_extract(payload_json, '$.lineage.continuedFrom')))`,
  // A value stays in `extra` when its column could not hold it (migration 031).
  // No writer stores a key in both; the column is checked first here.
  `json_object('sessionId', session_id,
    'parentSessionId', coalesce(parent_session_id, json_extract(extra, '$.parentSessionId')),
    'parentSessionKind', coalesce(parent_session_kind, json_extract(extra, '$.parentSessionKind')),
    'forkedFromSessionId', coalesce(forked_from_session_id, json_extract(extra, '$.forkedFromSessionId')))`,
  null,
  `json_object('id', id, 'operation', json_extract(record_json, '$.operation'),
    'state', json_extract(record_json, '$.state'),
    'sourceSessionId', source_session_id, 'destinationServerId', destination_server_id,
    'sourceServerId', json_extract(record_json, '$.sourceServerId'),
    'destinationSessionId', json_extract(record_json, '$.destinationSessionId'),
    'sourceLaunchId', json_extract(record_json, '$.sourceLaunchId'),
    'createdAt', json_extract(record_json, '$.createdAt'),
    'receipt', json_object('id', json_extract(record_json, '$.receipt.id')))`,
] as const;
interface Cursor {
  phase: number;
  through: string;
  high: string | null;
}
interface Row {
  position: string;
  high: string;
  source: string;
}

type ResolveId = (id: string) => string;

function resumeCursor(saved: string | undefined): Cursor {
  const cursor: Cursor =
    saved === undefined
      ? { phase: 0, through: "", high: null }
      : JSON.parse(saved);
  if (
    !Number.isInteger(cursor.phase) ||
    cursor.phase < 0 ||
    cursor.phase >= tables.length ||
    typeof cursor.through !== "string" ||
    (cursor.high !== null && typeof cursor.high !== "string")
  )
    throw new Error("Invalid relationship reconciliation progress");
  return cursor;
}

function prepareBatchRead(
  database: SqliteDatabase,
  phase: number,
): SqliteStatement | undefined {
  const table = tables[phase];
  const key = keys[phase];
  if (!table || !key) return undefined;
  return database.prepare(
    `SELECT ${key} AS position, (SELECT COALESCE(MAX(${key}), '') FROM ${table}) AS high,
              ${projections[phase]} AS source FROM ${table}
             WHERE ${key} > ? AND ${key} <= COALESCE(?, (SELECT COALESCE(MAX(${key}), '') FROM ${table})) ORDER BY ${key} LIMIT ${BATCH}`,
  );
}

function resolveCreationSource(
  source: CreationRelationshipSource,
  resolveId: ResolveId,
): CreationRelationshipSource {
  const { copy, lineage } = source;
  return {
    ...source,
    sessionId: resolveId(source.sessionId),
    ...(copy
      ? { copy: { ...copy, sourceSessionId: resolveId(copy.sourceSessionId) } }
      : {}),
    lineage: {
      asideOf: lineage?.asideOf ? resolveId(lineage.asideOf) : undefined,
      continuedFrom: lineage?.continuedFrom
        ? resolveId(lineage.continuedFrom)
        : undefined,
    },
  };
}

function resolveMetadataSource(
  source: SessionMetadata,
  resolveId: ResolveId,
): SessionMetadata {
  return {
    ...source,
    parentSessionId: source.parentSessionId
      ? resolveId(source.parentSessionId)
      : undefined,
    forkedFromSessionId: source.forkedFromSessionId
      ? resolveId(source.forkedFromSessionId)
      : undefined,
  };
}

/** Write the relationships of one source row, as its phase projected it. */
function reconcileSourceRow(
  writer: SessionRelationshipWriter,
  phase: number,
  projected: string,
  resolveId: ResolveId,
): void {
  const source = JSON.parse(projected);
  switch (phase) {
    case 0:
      writer.creationWithinTransaction(
        resolveCreationSource(source, resolveId),
        resolveId,
      );
      break;
    case 1:
      writer.metadataWithinTransaction(
        resolveId(source.sessionId),
        resolveMetadataSource(source, resolveId),
      );
      break;
    case 3:
      writer.outboundWithinTransaction({
        ...source,
        sourceSessionId: source.sourceSessionId
          ? resolveId(source.sourceSessionId)
          : null,
      } as OutboundRelationshipSource);
      break;
  }
}

function advanceCursor(cursor: Cursor, rows: readonly Row[]): Cursor {
  const last = rows.at(-1);
  const high = cursor.high ?? rows[0]?.high ?? null;
  // Range/order belongs to SQLite's collation, not JS UTF-16 order.
  return !last || rows.length < BATCH || last.position === high
    ? { phase: cursor.phase + 1, through: "", high: null }
    : { phase: cursor.phase, through: last.position, high };
}

/** Reconcile one source batch and its progress; false once nothing is left. */
function reconcileBatch(
  database: SqliteDatabase,
  writer: SessionRelationshipWriter,
  statements: SqliteStatement[],
  resolveId: ResolveId,
): boolean {
  const previous = writer.index.checkpoint(PRODUCER, SOURCE);
  if (previous?.state === "complete") return false;
  const cursor = resumeCursor(previous?.cursor);
  const { phase } = cursor;
  const statement = statements[phase] ?? prepareBatchRead(database, phase);
  if (statement) statements[phase] = statement;
  const rows = statement?.all<Row>(cursor.through, cursor.high) ?? [];
  for (const row of rows)
    reconcileSourceRow(writer, phase, row.source, resolveId);
  const next = advanceCursor(cursor, rows);
  const complete = next.phase === tables.length;
  const accepted = writer.index.publishWithinTransaction({
    observation: {
      producer: PRODUCER,
      sourceKey: SOURCE,
      sourceVersion: "1",
      extractorVersion: 1,
      observedAt: new Date().toISOString(),
    },
    expectedRevision: previous?.revision ?? null,
    facts: [],
    progress: {
      state: complete ? "complete" : "partial",
      cursor: JSON.stringify(next),
    },
  });
  if (!accepted)
    throw new Error("Relationship reconciliation lost its transaction fence");
  return !complete;
}

/**
 * Finite upgrade/restart work, independent of request delivery. Each source
 * batch and progress commit in one owner transaction. New/updated rows already
 * participate in their source transactions, so a frozen primary-key frontier is safe.
 * No timer, native corpus scan, provider effects or new launch journal.
 */
export function reconcileSessionRelationships(
  database: SqliteDatabase,
  writer: SessionRelationshipWriter,
  signal: AbortSignal,
  resolveAlias: (id: string) => string = (id) => id,
): Promise<void> {
  writer.assertProfileConnection(database);
  const resolveId = (id: string) => (isYaSessionId(id) ? resolveAlias(id) : id);
  return runOutsideRequestContext(async () => {
    const statements: SqliteStatement[] = [];
    try {
      while (!signal.aborted) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (signal.aborted) return;
        const more = database.transaction(() =>
          reconcileBatch(database, writer, statements, resolveId),
        );
        if (!more) return;
      }
    } finally {
      for (const statement of statements) statement?.finalize();
    }
  });
}
