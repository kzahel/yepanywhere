import { readCreatedSessionParents } from "../sessions/created-session-parent-read.js";
import { decodeRelationshipResource } from "../sessions/SessionRelationshipStore.js";
import { profileSessionRelationships } from "../sessions/SessionRelationshipWriter.js";
import type {
  SqliteCachedStatement,
  SqliteDatabase,
  SqliteValue,
} from "../storage/sqlite.js";

const BATCH = 256;
const ROW_TRIGGERS = [
  "child_insert",
  "child_archive",
  "child_delete",
  "creator_insert",
  "creator_delete",
];

/**
 * Each session's confirmed same-host creator, and how many unarchived sessions
 * each creator has per effective project.
 *
 * Triggers keep the totals as rows and creators change, so reading them costs
 * one seek per creator however many sessions it ever created. Only the creators
 * are checkpointed; totals are derived on restore. Rows are the same for every
 * principal: callers decide who may read them.
 */
export class SessionCreatorIndex {
  /** Last `session_creator_changes` revision applied; unset before a full read. */
  revision: number | undefined;

  constructor(
    private readonly prefix: string,
    private readonly db: SqliteDatabase,
    private readonly prepare: (sql: string) => SqliteCachedStatement,
  ) {
    db.exec(`CREATE TEMP TABLE ${prefix}_creators(id TEXT PRIMARY KEY,creator TEXT NOT NULL);
      CREATE TEMP TABLE ${prefix}_child_counts(creator TEXT,project_id TEXT,total INTEGER NOT NULL,
        PRIMARY KEY(creator,project_id));`);
  }

  /** Stop following row writes while the rows are replaced. */
  beginReplacement() {
    for (const suffix of ROW_TRIGGERS)
      this.db.exec(`DROP TRIGGER IF EXISTS ${this.prefix}_${suffix}`);
  }

  /** Count the replaced rows once, then follow each change. Creators persist. */
  finishReplacement() {
    const p = this.prefix;
    this.db.exec(`DELETE FROM ${p}_child_counts;
      INSERT INTO ${p}_child_counts SELECT creator,project_id,COUNT(*)
        FROM ${p}_creators CROSS JOIN ${p}_rows ON ${p}_rows.id=${p}_creators.id
        WHERE archived=0 GROUP BY creator,project_id;
      CREATE TEMP TRIGGER ${p}_child_insert AFTER INSERT ON ${p}_rows WHEN NEW.archived=0 BEGIN
        INSERT INTO ${p}_child_counts SELECT creator,NEW.project_id,1 FROM ${p}_creators WHERE id=NEW.id
        ON CONFLICT(creator,project_id) DO UPDATE SET total=total+1;
      END;
      CREATE TEMP TRIGGER ${p}_child_archive AFTER UPDATE OF archived ON ${p}_rows WHEN NEW.archived<>OLD.archived BEGIN
        INSERT INTO ${p}_child_counts SELECT creator,NEW.project_id,OLD.archived-NEW.archived FROM ${p}_creators WHERE id=NEW.id
        ON CONFLICT(creator,project_id) DO UPDATE SET total=total+excluded.total;
      END;
      CREATE TEMP TRIGGER ${p}_child_delete AFTER DELETE ON ${p}_rows WHEN OLD.archived=0 BEGIN
        UPDATE ${p}_child_counts SET total=total-1 WHERE project_id=OLD.project_id
          AND creator=(SELECT creator FROM ${p}_creators WHERE id=OLD.id);
      END;
      CREATE TEMP TRIGGER ${p}_creator_insert AFTER INSERT ON ${p}_creators BEGIN
        INSERT INTO ${p}_child_counts SELECT NEW.creator,project_id,1 FROM ${p}_rows WHERE id=NEW.id AND archived=0
        ON CONFLICT(creator,project_id) DO UPDATE SET total=total+1;
      END;
      CREATE TEMP TRIGGER ${p}_creator_delete AFTER DELETE ON ${p}_creators BEGIN
        UPDATE ${p}_child_counts SET total=total-1 WHERE creator=OLD.creator
          AND project_id=(SELECT project_id FROM ${p}_rows WHERE id=OLD.id AND archived=0);
      END;`);
  }

  /** Apply creator facts committed since the last call; true if it wrote. */
  async synchronize(signal: AbortSignal): Promise<boolean> {
    if (this.revision !== undefined) return this.applyChanges(signal);
    // Facts committed during this read have later revisions and apply after it.
    const start = this.prepare(
      "SELECT COALESCE(MAX(revision),0) AS revision FROM session_creator_changes",
    ).get<{ revision: number }>()!.revision;
    this.prepare(`DELETE FROM ${this.prefix}_creators`).run();
    await this.apply(
      `SELECT DISTINCT target FROM session_relationship_edges
       WHERE active=1 AND type='created_session' AND target>? ORDER BY target LIMIT ${BATCH}`,
      "",
      (row) => row.target,
      signal,
    );
    this.revision = start;
    await this.applyChanges(signal);
    return true;
  }

  private applyChanges(signal: AbortSignal) {
    return this.apply(
      `SELECT target,revision FROM session_creator_changes
       WHERE revision>? ORDER BY revision LIMIT ${BATCH}`,
      this.revision!,
      (row) => (this.revision = row.revision),
      signal,
    );
  }

  private async apply(
    sql: string,
    position: SqliteValue,
    next: (last: { target: string; revision: number }) => SqliteValue,
    signal: AbortSignal,
  ): Promise<boolean> {
    let applied = false;
    for (;;) {
      signal.throwIfAborted();
      const rows = this.prepare(sql).all<{ target: string; revision: number }>(
        position,
      );
      if (!rows.length) return applied;
      const relationships = profileSessionRelationships(this.db);
      const ids = rows.flatMap(({ target }) => {
        const resource = decodeRelationshipResource(target);
        return resource.kind === "session" &&
          resource.serverId === relationships.serverId
          ? [resource.sessionId]
          : [];
      });
      const creators = readCreatedSessionParents(
        relationships.index,
        relationships.serverId,
        ids,
      );
      const previous = this.creatorsOf(ids);
      this.db.transaction(() => {
        for (const id of ids) {
          const creator = creators.get(id);
          if (creator === previous.get(id)) continue;
          this.prepare(`DELETE FROM ${this.prefix}_creators WHERE id=?`).run(
            id,
          );
          if (creator)
            this.prepare(`INSERT INTO ${this.prefix}_creators VALUES(?,?)`).run(
              id,
              creator,
            );
        }
      });
      position = next(rows.at(-1)!);
      applied = true;
      if (rows.length < BATCH) return applied;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  creatorsOf(ids: readonly string[]): Map<string, string> {
    return new Map(
      this.prepare(
        `SELECT id,creator FROM (SELECT DISTINCT value AS selected_id FROM json_each(?)) AS selected CROSS JOIN ${this.prefix}_creators ON id=selected_id`,
      )
        .all<{ id: string; creator: string }>(JSON.stringify(ids))
        .map((row) => [row.id, row.creator]),
    );
  }

  /** Unarchived children by creator within the scope. */
  childTotals(
    creatorIds: readonly string[],
    scope: {
      filterProjectId?: string;
      accessibleProjectIds?: readonly string[];
    },
  ): Map<string, number> {
    const { accessibleProjectIds, filterProjectId } = scope;
    return new Map(
      this.prepare(
        `SELECT creator,SUM(total) AS total FROM (SELECT DISTINCT value AS selected_id FROM json_each(?)) AS selected CROSS JOIN ${this.prefix}_child_counts ON creator=selected_id WHERE total>0${filterProjectId === undefined ? "" : " AND project_id=?"}${accessibleProjectIds ? " AND project_id IN (SELECT value FROM json_each(?))" : ""} GROUP BY creator`,
      )
        .all<{ creator: string; total: number }>(
          JSON.stringify(creatorIds),
          ...(filterProjectId === undefined ? [] : [filterProjectId]),
          ...(accessibleProjectIds
            ? [JSON.stringify(accessibleProjectIds)]
            : []),
        )
        .map((row) => [row.creator, row.total]),
    );
  }
}
