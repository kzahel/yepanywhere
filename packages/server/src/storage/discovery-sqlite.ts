import { SESSION_WAITS_SCHEMA } from "./migrations/052-session-waits.js";
import { SESSION_WAIT_KEEP_ALIVE_SCHEMA } from "./migrations/053-session-wait-keep-alive.js";
import { COLLECTION_SOURCE_FOLDER_SCHEMA } from "./migrations/051-collection-source-folder.js";
import { PROJECT_WORKTREE_LINKS_SCHEMA } from "./migrations/050-project-worktree-links.js";
import { SESSION_PROJECT_BOSS_SCHEMA } from "./migrations/049-session-project-boss.js";
import { SESSION_BILLING_EVENTS_SCHEMA } from "./migrations/048-session-billing-events.js";
import { SESSION_CREATOR_CHANGES_SCHEMA } from "./migrations/047-session-creator-changes.js";
import { SCHEDULE_RUN_SCOPE_SCHEMA } from "./migrations/046-schedule-run-scope.js";
import { SCHEDULES_SCHEMA } from "../schedules/index.js";
import { PROJECT_RESOLVED_PATH_SCHEMA } from "./migrations/044-project-resolved-path.js";
import { JIRA_CLOUD_BROWSE_ALIASES } from "./migrations/043-jira-cloud-browse-aliases.js";
import { SESSION_API_COLLECTION_SCHEMA } from "./migrations/042-session-api-collection.js";
import { RECENT_SOURCE_TITLE_SCHEMA } from "./migrations/041-recent-source-title.js";
import { PROJECT_CARD_COUNTS_SCHEMA } from "./migrations/040-project-card-counts.js";
import { DROP_AGENT_API_RECEIPTS_SCHEMA } from "./migrations/039-drop-agent-api-receipts.js";
import { CLAUDE_TRANSCRIPT_TO_CACHE_SCHEMA } from "./migrations/038-claude-transcript-to-cache.js";
import { PROJECT_DISCOVERY_FACTS_SCHEMA } from "./migrations/037-project-discovery-facts.js";
import { CLAUDE_WRITER_STATE_SCHEMA } from "./migrations/036-claude-writer-state.js";
import { CLAUDE_TRANSCRIPT_SOURCE_SCHEMA } from "./migrations/035-claude-transcript-source.js";
import { SESSION_QUERY_CHECKPOINT_SCHEMA } from "./migrations/034-session-query-checkpoint.js";
import { CATALOG_QUERY_OWNERSHIP_SCHEMA } from "./migrations/033-catalog-query-ownership.js";
import { SESSION_COLD_STATE_SCHEMA } from "./migrations/032-session-cold-state.js";
import { SESSION_RELATIONSHIPS_SCHEMA } from "./migrations/026-session-relationships.js";
import { RELATIONSHIP_PENDING_SCHEMA } from "./migrations/027-relationship-pending.js";
import { SESSION_CATALOG_SCHEMA } from "./migrations/028-session-catalog.js";
import { ISSUE_JOB_CATALOG_KEY_SCHEMA } from "./migrations/029-issue-job-catalog-key.js";
import { SESSION_SUMMARY_FULL_TITLE_SCHEMA } from "./migrations/030-session-summary-full-title.js";
import { SESSION_METADATA_COLUMNS_SCHEMA } from "./migrations/031-session-metadata-columns.js";
import { ANTIGRAVITY_NATIVE_ALLOCATIONS_SCHEMA } from "./migrations/024-antigravity-native-allocations.js";
import { SESSION_SUMMARY_INDEX_SCHEMA } from "./migrations/025-session-summary-index.js";
import { CREATION_INPUT_EXPECTATION_SCHEMA } from "./migrations/023-creation-input-expectation.js";
import { CREATION_ATTACHMENT_CAPACITY_SCHEMA } from "./migrations/022-creation-attachment-capacity.js";
import { SESSION_CREATION_INPUT_SCHEMA } from "./migrations/021-session-creation-input.js";
import { NATIVE_SESSION_ALLOCATIONS_SCHEMA } from "./migrations/020-native-session-allocations.js";
import { SESSION_CREATION_GENERATION_SCHEMA } from "./migrations/019-session-creation-generation.js";
import { SESSION_CREATIONS_SCHEMA } from "./migrations/018-session-creations.js";
import { AGENT_API_RECEIPTS_SCHEMA } from "./migrations/014-agent-api-receipts.js";
import { SESSION_IDENTITIES_SCHEMA } from "./migrations/017-session-identities.js";
import { PEER_OUTBOUND_SCHEMA } from "./migrations/015-peer-outbound.js";
import { PEER_RECEIPT_OBSERVATION_SCHEMA } from "./migrations/016-peer-receipt-observation.js";
import { PUBLIC_SERVER_IDENTITY_SCHEMA } from "./migrations/013-public-server-identity.js";
import { ISSUE_STATUS_SCHEMA } from "./migrations/011-issue-status.js";
import { ISSUE_CONTENT_SCHEMA } from "./migrations/012-issue-content.js";
import { DRAFT_SCHEMA } from "./migrations/008-drafts.js";
import { DRAFT_CHANGES_SCHEMA } from "./migrations/009-draft-changes.js";
import { SESSION_METADATA_SCHEMA } from "./migrations/010-session-metadata.js";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { SqliteStatus } from "@yep-anywhere/shared";
import { networkFilesystemName } from "../lib/filesystemKind.js";
import { openCacheDatabase } from "./cache-sqlite.js";
import {
  SPEECH_VOCABULARY_SCHEMA,
  SPEECH_VOCABULARY_SET_SCHEMA,
} from "./migrations/002-003-vocabulary.js";
import {
  loadSqliteDriver,
  type SqliteDatabase,
  type SqliteDriver,
} from "./sqlite.js";

import { ISSUE_RESOLUTION_SCHEMA } from "./migrations/005-issue-resolution.js";
import { ISSUE_SCHEMA } from "./migrations/004-issues.js";
import { ISSUE_CONFIRMATION_SCHEMA } from "./migrations/006-issue-confirmation.js";

import { JIRA_PROJECT_SCHEMA } from "./migrations/007-jira-projects.js";

export interface DiscoveryMigration {
  version: number;
  sql: string;
}

// YA discovery file identity (ASCII YADI). Version 1 reserves the format;
// domain tables belong to the feature migrations that introduce their use.
const APPLICATION_ID = 0x59414449;
export const DISCOVERY_MIGRATIONS: readonly DiscoveryMigration[] = [
  { version: 1, sql: "" },
  { version: 2, sql: SPEECH_VOCABULARY_SCHEMA },
  { version: 3, sql: SPEECH_VOCABULARY_SET_SCHEMA },
  { version: 4, sql: ISSUE_SCHEMA },
  { version: 5, sql: ISSUE_RESOLUTION_SCHEMA },
  { version: 6, sql: ISSUE_CONFIRMATION_SCHEMA },
  { version: 7, sql: JIRA_PROJECT_SCHEMA },
  { version: 8, sql: DRAFT_SCHEMA },
  { version: 9, sql: DRAFT_CHANGES_SCHEMA },
  { version: 10, sql: SESSION_METADATA_SCHEMA },
  { version: 11, sql: ISSUE_STATUS_SCHEMA },
  { version: 12, sql: ISSUE_CONTENT_SCHEMA },
  { version: 13, sql: PUBLIC_SERVER_IDENTITY_SCHEMA },
  { version: 14, sql: AGENT_API_RECEIPTS_SCHEMA },
  { version: 15, sql: PEER_OUTBOUND_SCHEMA },
  { version: 16, sql: PEER_RECEIPT_OBSERVATION_SCHEMA },
  { version: 17, sql: SESSION_IDENTITIES_SCHEMA },
  { version: 18, sql: SESSION_CREATIONS_SCHEMA },
  { version: 19, sql: SESSION_CREATION_GENERATION_SCHEMA },
  { version: 20, sql: NATIVE_SESSION_ALLOCATIONS_SCHEMA },
  { version: 21, sql: SESSION_CREATION_INPUT_SCHEMA },
  { version: 22, sql: CREATION_ATTACHMENT_CAPACITY_SCHEMA },
  { version: 23, sql: CREATION_INPUT_EXPECTATION_SCHEMA },
  { version: 24, sql: ANTIGRAVITY_NATIVE_ALLOCATIONS_SCHEMA },
  { version: 25, sql: SESSION_SUMMARY_INDEX_SCHEMA },
  { version: 26, sql: SESSION_RELATIONSHIPS_SCHEMA },
  { version: 27, sql: RELATIONSHIP_PENDING_SCHEMA },
  { version: 28, sql: SESSION_CATALOG_SCHEMA },
  { version: 29, sql: ISSUE_JOB_CATALOG_KEY_SCHEMA },
  { version: 30, sql: SESSION_SUMMARY_FULL_TITLE_SCHEMA },
  { version: 31, sql: SESSION_METADATA_COLUMNS_SCHEMA },
  { version: 32, sql: SESSION_COLD_STATE_SCHEMA },
  { version: 33, sql: CATALOG_QUERY_OWNERSHIP_SCHEMA },
  { version: 34, sql: SESSION_QUERY_CHECKPOINT_SCHEMA },
  { version: 35, sql: CLAUDE_TRANSCRIPT_SOURCE_SCHEMA },
  { version: 36, sql: CLAUDE_WRITER_STATE_SCHEMA },
  { version: 37, sql: PROJECT_DISCOVERY_FACTS_SCHEMA },
  { version: 38, sql: CLAUDE_TRANSCRIPT_TO_CACHE_SCHEMA },
  { version: 39, sql: DROP_AGENT_API_RECEIPTS_SCHEMA },
  { version: 40, sql: PROJECT_CARD_COUNTS_SCHEMA },
  { version: 41, sql: RECENT_SOURCE_TITLE_SCHEMA },
  { version: 42, sql: SESSION_API_COLLECTION_SCHEMA },
  { version: 43, sql: JIRA_CLOUD_BROWSE_ALIASES },
  { version: 44, sql: PROJECT_RESOLVED_PATH_SCHEMA },
  { version: 45, sql: SCHEDULES_SCHEMA },
  { version: 46, sql: SCHEDULE_RUN_SCOPE_SCHEMA },
  { version: 47, sql: SESSION_CREATOR_CHANGES_SCHEMA },
  { version: 48, sql: SESSION_BILLING_EVENTS_SCHEMA },
  { version: 49, sql: SESSION_PROJECT_BOSS_SCHEMA },
  { version: 50, sql: PROJECT_WORKTREE_LINKS_SCHEMA },
  { version: 51, sql: COLLECTION_SOURCE_FOLDER_SCHEMA },
  { version: 52, sql: SESSION_WAITS_SCHEMA },
  { version: 53, sql: SESSION_WAIT_KEEP_ALIVE_SCHEMA },
];

/** Construct fixtures with the actual historical schema, never a parallel SQL copy. */
export function discoveryMigrationPrefix(
  version: number,
): readonly DiscoveryMigration[] {
  if (
    !Number.isInteger(version) ||
    version < 1 ||
    version > DISCOVERY_MIGRATIONS.length
  ) {
    throw new Error("Invalid discovery migration prefix");
  }
  return DISCOVERY_MIGRATIONS.slice(0, version);
}

function readRow(database: SqliteDatabase, sql: string) {
  const statement = database.prepare(sql);
  try {
    return statement.get();
  } finally {
    statement.finalize();
  }
}

export function migrateDiscoveryDatabase(
  database: SqliteDatabase,
  migrations: readonly DiscoveryMigration[] = DISCOVERY_MIGRATIONS,
): void {
  if (
    migrations.length === 0 ||
    migrations.some((migration, index) => migration.version !== index + 1)
  ) {
    throw new Error("Discovery migrations must be consecutive from version 1");
  }
  database.transaction(() => {
    const applicationId = readRow(
      database,
      "PRAGMA application_id",
    )?.application_id;
    const version = readRow(database, "PRAGMA user_version")?.user_version;
    if (
      typeof version !== "number" ||
      version < 0 ||
      version > migrations.length
    ) {
      throw new Error("Discovery database has a newer or invalid schema");
    }
    if (applicationId !== APPLICATION_ID) {
      const table = readRow(database, "SELECT name FROM sqlite_schema LIMIT 1");
      if (applicationId !== 0 || version !== 0 || table) {
        throw new Error("Database is not a YA discovery database");
      }
    }
    for (const migration of migrations) {
      if (migration.version <= version) continue;
      if (migration.sql) database.exec(migration.sql);
      database.exec(`PRAGMA user_version = ${migration.version}`);
    }
    database.exec(`PRAGMA application_id = ${APPLICATION_ID}`);
  });
}

/**
 * Thrown when YA's required SQLite database cannot be opened. The server does
 * not start without it, so the message names what the operator must fix.
 */
export class DiscoveryStorageError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "DiscoveryStorageError";
  }
}

/**
 * Open YA's required SQLite database below the data directory, or throw a
 * {@link DiscoveryStorageError}. There is no degraded mode: session metadata
 * lives here (topics/required-sqlite.md).
 */
export function openDiscoveryDatabase(options: {
  dataDir: string;
  loadDriver?: () => SqliteDriver | undefined;
  /** Injected by tests; production probes the real data directory. */
  probeNetworkFilesystem?: (dir: string) => string | undefined;
}): SqliteDatabase {
  const path = join(options.dataDir, "discovery.sqlite");
  const driver = (options.loadDriver ?? loadSqliteDriver)();
  if (!driver) {
    throw new DiscoveryStorageError(
      `Cannot open ${path}: this runtime has no built-in SQLite (node:sqlite or bun:sqlite). Run YA on a supported Node or Bun release.`,
    );
  }
  try {
    mkdirSync(options.dataDir, { recursive: true });
  } catch (error) {
    throw new DiscoveryStorageError(
      `Cannot create the data directory ${options.dataDir}: ${errorMessage(error)}`,
      { cause: error },
    );
  }
  // Both adapters are synchronous and SQLite takes an advisory lock per
  // transaction, so on a share every one of those locks is a network round
  // trip taken on the event loop. A busy server spends most of each second
  // in uninterruptible sleep and stops answering requests at all.
  const network = (options.probeNetworkFilesystem ?? networkFilesystemName)(
    options.dataDir,
  );
  if (network) {
    throw new DiscoveryStorageError(
      `Refusing to open ${path}: the data directory is on ${network}, where every SQLite lock is a network round trip that stalls the server. Set YEP_DATA_DIR to a directory on local disk.`,
    );
  }
  let database: SqliteDatabase | undefined;
  try {
    database = driver.open(path);
    // A short, bounded wait also applies while switching journal mode and
    // obtaining the migration lock.
    database.exec("PRAGMA busy_timeout = 250");
    // Data directory placement already refuses network filesystems above, so
    // WAL + NORMAL is local-disk safe: corruption-safe on power loss, durable
    // across process crashes, lets readers proceed beside writes, and removes
    // per-commit fsync stalls from the event loop.
    database.exec("PRAGMA journal_mode = WAL");
    database.exec("PRAGMA synchronous = NORMAL");
    database.exec("PRAGMA cache_spill = OFF");
    database.exec("PRAGMA foreign_keys = ON");
    migrateDiscoveryDatabase(database);
    return database;
  } catch (error) {
    try {
      database?.close();
    } catch {
      // Report the open failure; a failed close of a half-open handle adds nothing.
    }
    throw new DiscoveryStorageError(
      `Cannot open ${path}: ${errorMessage(error)}`,
      { cause: error },
    );
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The SQLite connections for one server, owned below the YA data dir: the
 * required database and the rebuildable cache beside it.
 */
export class DiscoverySqliteService {
  private database: SqliteDatabase | undefined;
  private cache: SqliteDatabase | undefined;

  /** Throws {@link DiscoveryStorageError} when either database cannot be opened. */
  constructor(options: Parameters<typeof openDiscoveryDatabase>[0]) {
    this.database = openDiscoveryDatabase(options);
    try {
      this.cache = openCacheDatabase({
        dataDir: options.dataDir,
        loadDriver: options.loadDriver,
      });
    } catch (error) {
      this.close();
      throw new DiscoveryStorageError(errorMessage(error), { cause: error });
    }
  }

  getStatus(): SqliteStatus {
    return { state: this.database ? "ready" : "disabled" };
  }

  getDatabase(): SqliteDatabase {
    if (!this.database) throw new Error("Discovery database is closed");
    return this.database;
  }

  /** Rebuildable facts only (`cache-sqlite.ts`); durable state never goes here. */
  getCacheDatabase(): SqliteDatabase {
    if (!this.cache) throw new Error("Cache database is closed");
    return this.cache;
  }

  close(): void {
    const databases = [this.database, this.cache];
    this.database = undefined;
    this.cache = undefined;
    for (const database of databases) {
      try {
        database?.close();
      } catch (error) {
        console.warn("[DiscoverySqlite] Close failed:", error);
      }
    }
  }
}
