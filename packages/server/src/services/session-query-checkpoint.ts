import { randomUUID } from "node:crypto";
import { getLogger } from "../logging/logger.js";
import { boundedErrorMetadata } from "../logging/stall-recording.js";
import type { SqliteDatabase } from "../storage/sqlite.js";
import {
  SESSION_CATALOG_SLOW_MS,
  type SessionCatalogToken,
} from "./SessionCatalogService.js";

export interface QueryCheckpoint {
  /** Format 8 includes the worktree folders its rows were filed by. */
  format: 8;
  signature: string;
  revision: number;
  token: SessionCatalogToken;
  nextOrdinal: number;
  nextControlOrdinal: number;
  names: [string, string][];
  /** Creator changes already applied; null before the first complete read. */
  creatorRevision: number | null;
  /** Each worktree folder and the project its rows are stored under. */
  worktrees: [string, string][];
}
const TABLES = {
  rows: "id,project_id,updated_ms,archived,automatic,starred,categorized,unread,attention,active,live,provider,executor,ordinal,native_key,parent_json,name_json,option_visible,search_json,item",
  sources:
    "key,public_id,project_id,project_path,ordinal,unstable,card_provider,recent_title_json,folder_project_id",
  cards:
    "key,session_id,project_id,provider,control_provider,control_order,control_updated",
  projects: "project_id,project_path",
  api: "id,project_id,native_key,creator,updated_ms",
  creators: "id,creator",
};

function isStringPairs(value: unknown): value is [string, string][] {
  return (
    Array.isArray(value) &&
    value.every(
      (entry) =>
        Array.isArray(entry) &&
        entry.length === 2 &&
        entry.every((item) => typeof item === "string"),
    )
  );
}

/** These steps block the event loop for their whole duration. */
function timed<T>(op: "claim" | "replace" | "save", work: () => T): T {
  const startedAt = performance.now();
  try {
    return work();
  } finally {
    const durationMs = performance.now() - startedAt;
    if (durationMs >= SESSION_CATALOG_SLOW_MS)
      getLogger().warn(
        {
          event: "session_query_checkpoint_slow",
          op,
          durationMs: Math.round(durationMs),
        },
        "SESSION_QUERY: slow checkpoint",
      );
  }
}

/** One replaceable durable checkpoint; TEMP working owners remain isolated.
 * Mirroring invalidates before each mutation and writes only changed rows.
 * A superseded owner can keep serving its working index, but cannot certify
 * or overwrite the newer owner's checkpoint. No statements survive a call.
 */
export class SessionQueryCheckpoint {
  private readonly owner = randomUUID();
  private lastSaved?: { json: string; stable: boolean };
  constructor(
    private readonly db: SqliteDatabase,
    private readonly prefix: string,
  ) {}
  revision(): number {
    return this.db
      .cached("SELECT revision FROM collection_checkpoint WHERE id=1")
      .get<{ revision: number }>()!.revision;
  }
  claim(signature: string, hasMetadata: boolean): QueryCheckpoint | undefined {
    return timed("claim", () => this.claimOwnership(signature, hasMetadata));
  }
  private claimOwnership(
    signature: string,
    hasMetadata: boolean,
  ): QueryCheckpoint | undefined {
    return this.db.transaction(() => {
      const statement = this.db.prepare(
        "SELECT valid,revision,snapshot FROM collection_checkpoint WHERE id=1",
      );
      let restored: QueryCheckpoint | undefined;
      try {
        const state = statement.get<{
          valid: number;
          revision: number;
          snapshot: string | null;
        }>()!;
        if (state.valid && state.snapshot) {
          try {
            const saved = JSON.parse(state.snapshot) as QueryCheckpoint;
            if (
              saved.format === 8 &&
              saved.signature === signature &&
              saved.revision === state.revision &&
              Number.isSafeInteger(saved.nextOrdinal) &&
              Number.isSafeInteger(saved.nextControlOrdinal) &&
              (saved.creatorRevision === null ||
                Number.isSafeInteger(saved.creatorRevision)) &&
              typeof saved.token?.catalogEpoch === "string" &&
              Number.isSafeInteger(saved.token.catalogGeneration) &&
              isStringPairs(saved.names) &&
              isStringPairs(saved.worktrees)
            )
              restored = saved;
          } catch (error) {
            // Derived state can always rebuild.
            getLogger().warn(
              {
                event: "session_query_checkpoint_unreadable",
                ...boundedErrorMetadata(error),
              },
              "SESSION_QUERY: checkpoint is unreadable; rebuilding the index",
            );
          }
        }
      } finally {
        statement.finalize();
      }
      const claim = this.db.prepare(
        "UPDATE collection_checkpoint SET owner=?,valid=? WHERE id=1",
      );
      try {
        claim.run(this.owner, Number(!!restored));
      } finally {
        claim.finalize();
      }
      if (restored)
        for (const [table, columns] of Object.entries(TABLES)) {
          let derived = "";
          let source = `collection_cache_${table}`;
          if (table === "rows")
            derived =
              ", COALESCE(json_extract(item, '$.inboxVisibility'), 'default')";
          if (table === "api") {
            // API index rows can exist without a browser collection row.
            derived = ", NULL";
            if (hasMetadata) {
              source +=
                " LEFT JOIN session_metadata ON session_id=collection_cache_api.id AND project_id IS NOT NULL";
              derived = `, CASE WHEN json_valid(extra) THEN
                CASE WHEN json_type(extra, '$.labels') = 'array'
                THEN NULLIF(json_extract(extra, '$.labels'), '[]') END END`;
            }
          }
          const keys = columns
            .split(",")
            .map((column) => `collection_cache_${table}.${column}`)
            .join(",");
          this.db.exec(
            `INSERT INTO ${this.prefix}_${table} SELECT ${keys}${derived} FROM ${source}`,
          );
        }
      else
        for (const table of Object.keys(TABLES))
          this.db.exec(`DELETE FROM collection_cache_${table}`);
      this.mirrors(true);
      return restored;
    });
  }
  beginReplacement() {
    this.lastSaved = undefined;
    this.db
      .cached(
        "UPDATE collection_checkpoint SET valid=0 WHERE id=1 AND owner=? AND valid=1",
      )
      .run(this.owner);
    this.mirrors(false);
  }
  finishReplacement() {
    this.lastSaved = undefined;
    timed("replace", () => this.copyReplacement());
  }
  private copyReplacement() {
    this.db.transaction(() => {
      const owned =
        this.db
          .cached("SELECT owner FROM collection_checkpoint WHERE id=1")
          .get<{ owner: string }>()?.owner === this.owner;
      if (owned)
        for (const [table, columns] of Object.entries(TABLES)) {
          this.db.exec(
            `DELETE FROM collection_cache_${table}; INSERT INTO collection_cache_${table} (${columns}) SELECT ${columns} FROM ${this.prefix}_${table}`,
          );
        }
      this.mirrors(true);
    });
  }
  private mirrors(enabled: boolean) {
    for (const [table, columns] of Object.entries(TABLES)) {
      const key = columns.split(",")[0]!;
      const condition = `(SELECT owner FROM collection_checkpoint WHERE id=1)='${this.owner}'`;
      for (const op of ["INSERT", "UPDATE", "DELETE"]) {
        if (!enabled) {
          this.db.exec(
            `DROP TRIGGER IF EXISTS ${this.prefix}_mirror_${table}_${op}`,
          );
          continue;
        }
        this.db.exec(`CREATE TEMP TRIGGER ${this.prefix}_mirror_${table}_${op} AFTER ${op} ON ${this.prefix}_${table} WHEN ${condition} BEGIN
            UPDATE collection_checkpoint SET valid=0 WHERE id=1 AND valid=1;
            ${
              op === "DELETE"
                ? `DELETE FROM collection_cache_${table} WHERE ${key}=OLD.${key};`
                : `INSERT INTO collection_cache_${table} VALUES(${columns
                    .split(",")
                    .map((c) => `NEW.${c}`)
                    .join(",")}) ON CONFLICT(${key}) DO UPDATE SET ${columns
                    .split(",")
                    .slice(1)
                    .map((c) => `${c}=excluded.${c}`)
                    .join(",")};`
            }
          END;`);
      }
    }
  }
  save(snapshot: QueryCheckpoint, stable: boolean, mutated = true) {
    const json = JSON.stringify(snapshot);
    if (
      !mutated &&
      this.lastSaved &&
      this.lastSaved.json === json &&
      this.lastSaved.stable === stable
    )
      return;
    timed("save", () =>
      this.db
        .cached(
          `UPDATE collection_checkpoint SET snapshot=?,valid=?
      WHERE id=1 AND owner=? AND (snapshot IS NOT ? OR valid<>?)`,
        )
        .run(json, Number(stable), this.owner, json, Number(stable)),
    );
    this.lastSaved = { json, stable };
  }
}
