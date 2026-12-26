import {
  type SessionMetadata,
  SessionMetadataService,
} from "../../src/metadata/SessionMetadataService.js";
import {
  encodeMetadata,
  SessionMetadataRows,
} from "../../src/metadata/session-metadata-rows.js";
import { openDiscoveryDatabase } from "../../src/storage/discovery-sqlite.js";
import type { SqliteDatabase } from "../../src/storage/sqlite.js";

const openDatabases = new Set<SqliteDatabase>();

/**
 * Open the required discovery database below a test data directory. Each call
 * is a new connection, as a restarted server would have; close them all with
 * {@link closeTestDiscoveryDatabases} before removing the directory, since an
 * open SQLite file cannot be deleted on Windows.
 */
export function openTestDiscoveryDatabase(dataDir: string): SqliteDatabase {
  const database = openDiscoveryDatabase({
    dataDir,
    probeNetworkFilesystem: () => undefined,
  });
  openDatabases.add(database);
  return database;
}

/** A session metadata service on a fresh connection to `dataDir`'s database. */
export function createTestSessionMetadataService(
  dataDir: string,
): SessionMetadataService {
  return new SessionMetadataService({
    dataDir,
    database: openTestDiscoveryDatabase(dataDir),
  });
}

/** Store metadata rows as the server does, without starting a service. */
export function writeStoredMetadata(
  database: SqliteDatabase,
  sessions: Record<string, unknown>,
): void {
  const rows = new SessionMetadataRows(database);
  try {
    for (const [sessionId, metadata] of Object.entries(sessions))
      rows.write(sessionId, encodeMetadata(metadata as SessionMetadata));
  } finally {
    rows.dispose();
  }
}

/**
 * Label a session as run by a retired SSH executor, as servers did before the
 * feature was removed. Production code only reads this field, so a live
 * service has no public way to write it. `undefined` removes the label.
 */
export function seedLegacyExecutor(
  service: SessionMetadataService,
  sessionId: string,
  executor: string | undefined,
): Promise<void> {
  return seedSavedMetadata(service, sessionId, { executor });
}

/** Set fields that production writes only when a session is created. */
export async function seedSavedMetadata(
  service: SessionMetadataService,
  sessionId: string,
  fields: Partial<SessionMetadata>,
): Promise<void> {
  const writer = service as unknown as {
    updateSessionMetadata(
      sessionId: string,
      updater: (current: SessionMetadata) => SessionMetadata,
    ): void;
    save(): Promise<void>;
  };
  writer.updateSessionMetadata(sessionId, (metadata) => ({
    ...metadata,
    ...fields,
  }));
  await writer.save();
}

export function closeTestDiscoveryDatabases(): void {
  for (const database of openDatabases) database.close();
  openDatabases.clear();
}
