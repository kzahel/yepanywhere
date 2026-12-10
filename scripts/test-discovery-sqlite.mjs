// Runs the same contract against Node and the pinned desktop Bun. Accept the
// npm staging storage directory to also verify the actual published modules.
// Node 22/24 may emit its built-in SQLite ExperimentalWarning here. This is
// intentional runtime provenance for the approved built-in driver, not a test
// failure or a warning to intercept; Bun does not emit that Node notice.
import assert from "node:assert/strict";
import { mkdtempSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [expected, storageDir = "packages/server/dist/storage", sharedFile] =
  process.argv.slice(2);
// SQLite is required: every supported runtime must provide it.
assert.equal(expected, "ready", "Pass ready");
const {
  DISCOVERY_MIGRATIONS,
  DiscoverySqliteService,
  migrateDiscoveryDatabase,
} = await import(
  pathToFileURL(resolve(storageDir, "discovery-sqlite.js")).href
);
const { loadSqliteDriver } = await import(
  pathToFileURL(resolve(storageDir, "sqlite.js")).href
);
const { SessionRelationshipStore, relationshipResourceKey } = await import(
  pathToFileURL(resolve(storageDir, "../sessions/SessionRelationshipStore.js"))
    .href
);
const { SessionMetadataService } = await import(
  pathToFileURL(resolve(storageDir, "../metadata/SessionMetadataService.js"))
    .href
);
const { SessionCatalogSqliteStore } = await import(
  pathToFileURL(resolve(storageDir, "../services/session-catalog-sqlite.js"))
    .href
);
const { SqliteSessionSummaryIndex } = await import(
  pathToFileURL(resolve(storageDir, "../indexes/SqliteSessionSummaryIndex.js"))
    .href
);
const { encodeMetadata, readStoredMetadata, SessionMetadataRows } =
  await import(
    pathToFileURL(resolve(storageDir, "../metadata/session-metadata-rows.js"))
      .href
  );
const { ApiReceiptStore } = await import(
  pathToFileURL(resolve(storageDir, "../core-api/receipt-store.js")).href
);
const { reconcileSessionRelationships } = await import(
  pathToFileURL(
    resolve(storageDir, "../sessions/session-relationship-reconciliation.js"),
  ).href
);

const { ProjectDiscoveryFacts } = await import(
  pathToFileURL(resolve(storageDir, "../projects/project-discovery-facts.js"))
    .href
);
const { SessionCollectionSql } = await import(
  pathToFileURL(resolve(storageDir, "../services/session-collection-sql.js"))
    .href
);
async function collectionCursorContract(database) {
  const sql = new SessionCollectionSql(database);
  try {
    sql.beginReplacement();
    const rows = Array.from({ length: 203 }, (_, i) => ({
      id: `row-${i % 3 === 0 ? "A" : "a"}-${i}-项目`,
      projectId: "L2ZpeHR1cmU",
      projectName: "Fixture",
      title: `Row ${i}`,
      provider: "claude",
      updatedAt: new Date(
        1_700_000_000_000 - Math.floor(i / 71) * 1000,
      ).toISOString(),
      isStarred: true,
      ownership: { owner: "none" },
      activity: "idle",
    }));
    rows.forEach((row, i) => {
      sql.put(row, null, i, false, false);
    });
    await sql.finishReplacement(new AbortController().signal);
    const expected = [...rows].sort(
      (a, b) =>
        Date.parse(b.updatedAt) - Date.parse(a.updatedAt) ||
        a.id.localeCompare(b.id),
    );
    const ids = [];
    let afterCursor;
    do {
      const found = sql.select({ limit: 31, starredOnly: true, afterCursor });
      ids.push(...found.map((row) => row.id));
      const last = found.at(-1);
      afterCursor =
        found.length === 31 && last
          ? JSON.stringify([JSON.parse(last.item).updatedAt, last.id])
          : undefined;
    } while (afterCursor);
    assert.deepEqual(
      ids,
      expected.map((row) => row.id),
    );
    // Sparse candidates use the same scope, cursor and locale-tie policy without
    // walking the timeline. Duplicates and unknown ids cannot change membership.
    const candidates = [
      rows[202].id,
      rows[4].id,
      rows[3].id,
      rows[2].id,
      rows[4].id,
      "missing",
    ];
    const sparse = expected.filter((row) => candidates.includes(row.id));
    const originalPrepare = database.prepare.bind(database);
    let candidateSql;
    database.prepare = (query) => {
      if (!candidateSql && query.startsWith("SELECT id,updated_ms FROM"))
        candidateSql = query;
      return originalPrepare(query);
    };
    try {
      assert.deepEqual(
        sql
          .select({ limit: 10, sessionIds: candidates }, "attention=0")
          .map((r) => r.id),
        sparse.map((r) => r.id),
      );
    } finally {
      database.prepare = originalPrepare;
    }
    assert(
      candidateSql,
      "Capture the actual queued-candidate production SELECT",
    );
    assert.deepEqual(sql.select({ limit: 10, sessionIds: [] }), []);
    assert.deepEqual(
      sql.select({
        limit: 10,
        sessionIds: candidates,
        accessibleProjectIds: [],
      }),
      [],
    );
    assert.deepEqual(
      sql
        .select({
          limit: 10,
          sessionIds: candidates,
          accessibleProjectIds: [rows[0].projectId],
          searchQuery: "row 202",
        })
        .map((r) => r.id),
      [rows[202].id],
    );
    const sparseTail = sql.select({
      limit: 10,
      sessionIds: candidates,
      afterCursor: JSON.stringify([sparse[0].updatedAt, sparse[0].id]),
    });
    assert.deepEqual(
      sparseTail.map((r) => r.id),
      sparse.slice(1).map((r) => r.id),
    );
    const planStatement = database.prepare(
      "EXPLAIN QUERY PLAN " + candidateSql,
    );
    const plan = planStatement.all(JSON.stringify(candidates), 10);
    planStatement.finalize();
    assert(
      plan.some((r) => /SEARCH .* USING INDEX .*\(id=\?\)/.test(r.detail)),
      JSON.stringify(plan),
    );
    assert(
      !plan.some((r) => /SCAN collection_query_.*_rows/.test(r.detail)),
      JSON.stringify(plan),
    );
    sql.put({ ...rows[202], isArchived: true }, null, 202, false, false);
    assert.deepEqual(
      sql.select({ limit: 10, sessionIds: candidates }).map((r) => r.id),
      sparse.filter((row) => row.id !== rows[202].id).map((r) => r.id),
    );
    assert.deepEqual(
      sql
        .select({ limit: 10, sessionIds: candidates, includeArchived: true })
        .map((r) => r.id),
      sparse.map((r) => r.id),
    );
    sql.put(rows[202], null, 202, false, false);
    // A failed SQL continuation must fail the read, never masquerade as an
    // authoritative empty page after the tuple parser catches an exception.
    const prepare = database.prepare.bind(database);
    let fail = true;
    database.prepare = (query) => {
      const statement = prepare(query);
      return {
        get: statement.get.bind(statement),
        run: statement.run.bind(statement),
        finalize: statement.finalize.bind(statement),
        all: (...args) => {
          if (fail) {
            fail = false;
            throw Error("injected continuation failure");
          }
          return statement.all(...args);
        },
      };
    };
    try {
      assert.throws(
        () =>
          sql.select({
            limit: 31,
            afterCursor: JSON.stringify([rows[0].updatedAt, rows[0].id]),
          }),
        /injected continuation failure/,
      );
    } finally {
      database.prepare = prepare;
    }
  } finally {
    sql.dispose();
  }
}

async function projectDiscoveryFactsContract(database) {
  const source = new ProjectDiscoveryFacts({
    database,
    scope: () => ({
      claude: "/unused",
      codex: null,
      gemini: null,
      metadata: null,
    }),
    codexSessionsDir: "/unused",
    queued: () => {},
    changed: () => {},
    invalidate: () => {},
  });
  const project = {
    id: Buffer.from("/native/quoted-'项目").toString("base64url"),
    path: "/native/quoted-'项目",
    name: "quoted-'项目",
    sessionDir: "/claude/store",
    sessionCount: 2,
    sessionCountsByProvider: { claude: 1, codex: 1 },
    provider: "claude",
    activeOwnedCount: 0,
    activeExternalCount: 0,
    lastActivity: "2026-11-11T00:00:00.000Z",
  };
  try {
    assert.equal(source.retained(), undefined);
    source.replace([project]);
    assert.deepEqual(source.project(project.id), project);
    database.exec(
      "CREATE TEMP TRIGGER reject_project_fact BEFORE INSERT ON project_discovery_facts WHEN NEW.project_id='reject' BEGIN SELECT RAISE(ABORT,'project fact rollback'); END",
    );
    assert.throws(
      () =>
        source.replace([
          project,
          { ...project, id: "reject", path: "/native/reject" },
        ]),
      /project fact rollback/,
    );
    assert.deepEqual(source.retained(), [project]);
    assert.equal(
      source.project(project.id),
      undefined,
      "failed replacement must not certify a complete read",
    );
    database.exec("DROP TRIGGER reject_project_fact");
    source.replace([{ ...project, sessionCount: 3 }]);
    assert.equal(source.project(project.id).sessionCount, 3);
    database.exec("UPDATE project_discovery_facts SET payload='not JSON'");
    assert.equal(
      source.retained(),
      undefined,
      "derived retention must be rebuildable",
    );
    source.replace([project]);
    assert.deepEqual(source.project(project.id), project);
    assert.equal(
      source.observe({
        type: "file-change",
        provider: "claude",
        changeType: "modify",
        fileType: "session",
        path: "/unmapped-file.jsonl",
        relativePath: "unmapped-file.jsonl",
        timestamp: "2026-11-11T00:00:00.000Z",
      }),
      true,
    );
    await source.flush();
    assert.equal(
      source.ready,
      false,
      "unknown file membership revokes complete proof",
    );
    assert.deepEqual(source.retained(), [project]);
  } finally {
    await source.dispose();
  }
  assert.throws(() => source.replace([project]), /disposed/);
}

// This must execute on both engines: Bun includes trigger writes in changes,
// while Node reports only the direct row. A migration-only probe misses that.
function relationshipContract(database) {
  const store = new SessionRelationshipStore(database);
  const parent = {
    kind: "session",
    serverId: "owned-runtime",
    sessionId: "parent",
  };
  const observation = (version) => ({
    producer: "runtime-contract",
    sourceKey: "parent",
    sourceVersion: version,
    extractorVersion: 1,
    observedAt: "2026-11-04T00:00:00.000Z",
  });
  const fact = (id) => ({
    type: "provider_child",
    source: parent,
    target: { ...parent, sessionId: id },
    recordKey: id,
    trust: "provider-observed",
  });
  const publish = (version, expectedRevision, state, facts) =>
    store.publish({
      observation: observation(version),
      expectedRevision,
      facts,
      progress: { state, cursor: "{}" },
      replaceSource: true,
    });
  const children = () =>
    store
      .list({ resource: parent })
      .edges.map((edge) => edge.target.sessionId)
      .sort();
  try {
    store.record(observation("v1"), [fact("one")]);
    store.record(observation("v1"), [fact("one")]);
    assert.deepEqual(children(), ["one"]);
    assert.throws(
      () =>
        store.record(observation("v1"), [
          { ...fact("one"), trust: "local-authenticated" },
        ]),
      /trust/,
    );
    assert.equal(
      publish("v1", null, "complete", [
        fact("one"),
        fact("two"),
        fact("three"),
      ]),
      true,
    );
    assert.equal(publish("v2", 1, "partial", [fact("one")]), true);
    assert.deepEqual(children(), ["one", "three", "two"]);
    assert.equal(publish("v2", 2, "complete", [fact("two")]), true);
    assert.deepEqual(children(), ["one", "two"]);
    store.record(observation("v1"), [fact("three")]);
    assert.deepEqual(children(), ["one", "two"]);
    assert.equal(publish("stale", 2, "complete", []), false);
    assert.equal(publish("v3", 3, "complete", [fact("three")]), true);
    assert.deepEqual(children(), ["three"]);
    assert.equal(store.checkpoint("runtime-contract", "parent").revision, 4);
    // The portable bulk adapter must match the existing bounded store exactly,
    // including page continuations and the first20 evidence policy.
    const many = Array.from({ length: 70 }, (_, i) => fact(`bulk-${i}`));
    assert.equal(publish("v4", 4, "complete", many), true);
    for (let i = 0; i < 21; i++)
      store.record(
        { ...observation("v4"), producer: `a-${String(i).padStart(2, "0")}` },
        [
          {
            ...many[0],
            trust: i % 2 ? "peer-attested" : "provider-observed",
            metadata: { title: `Evidence ${i}` },
          },
        ],
      );
    const batch = store.batch();
    let after;
    do {
      const expected = store.list({
        resource: parent,
        direction: "outgoing",
        type: "provider_child",
        limit: 32,
        after,
      });
      const actual = batch
        .pages([{ resource: parent, after }], "outgoing", "provider_child", 32)
        .get(relationshipResourceKey(parent));
      assert.deepEqual(actual, expected);
      const evidence = batch.evidence(expected.edges.map((edge) => edge.id));
      for (const edge of expected.edges) {
        assert.deepEqual(
          evidence.get(edge.id),
          store.evidence(edge.id, { limit: 20 }),
        );
        if (edge.target.sessionId === "bulk-0") {
          assert.equal(evidence.get(edge.id).length, 20);
          assert.deepEqual(
            evidence.get(edge.id).map((row) => row.producer),
            Array.from(
              { length: 20 },
              (_, i) => `a-${String(i).padStart(2, "0")}`,
            ),
          );
          assert(
            evidence.get(edge.id).some((row) => row.trust === "peer-attested"),
          );
          assert(
            evidence
              .get(edge.id)
              .some((row) => row.trust === "provider-observed"),
          );
        }

        assert.deepEqual(
          batch
            .pages([{ resource: edge.target }], "incoming", "provider_child", 2)
            .get(relationshipResourceKey(edge.target)),
          store.list({
            resource: edge.target,
            direction: "incoming",
            type: "provider_child",
            limit: 2,
          }),
        );
      }
      after = actual.next;
    } while (after);
    store.dispose();
    assert.throws(() => store.list({ resource: parent }), /disposed/);
    assert.throws(() => store.evidence("edge"), /disposed/);
    assert.throws(() => store.batch(), /disposed/);
    assert.throws(
      () =>
        batch.pages([{ resource: parent }], "outgoing", "provider_child", 32),
      /disposed/,
    );
    assert.throws(() => batch.evidence(["edge"]), /disposed/);
  } finally {
    store.dispose();
  }
}
const temporary = mkdtempSync(join(tmpdir(), "ya-sqlite-contract-"));
const connections = [];
function openService(dataDir, extra = {}) {
  const service = new DiscoverySqliteService({ dataDir, ...extra });
  connections.push(service);
  return service;
}
async function relationshipWriterContract(dataDir) {
  const service = openService(dataDir),
    database = service.getDatabase();
  const metadata = new SessionMetadataService({ dataDir, database });
  await metadata.initialize();
  const receipts = new ApiReceiptStore(database);
  assert.equal(receipts.relationshipWriter, metadata.relationships);
  const serverId = metadata.relationships.serverId;
  const { receipt } = receipts.reserve({
    requestId: "runtime-create-0001",
    kind: "createSession",
    projectId: "fixture",
    sessionId: null,
    creator: {
      serverId,
      sessionId: "initiator",
      launchId: "launch",
      principal: { kind: "superuser" },
    },
    destinationServerId: serverId,
    payload: { message: "private prompt" },
  });
  const projectPath = join(dataDir, "project");
  const input = {
    requestId: receipt.id,
    context: {
      owner: { kind: "superuser" },
      source: { kind: "request", provenance: { surface: "api" } },
    },
    request: {
      provider: "claude",
      projectId: Buffer.from(projectPath).toString("base64url"),
      projectPath,
      message: "private prompt",
      settings: {
        permissionMode: "default",
        requestedModel: null,
        serviceTier: null,
        thinking: null,
        effort: null,
      },
      lineage: { continuedFrom: "previous" },
      input: { schemaVersion: 1, nativeReceiptId: receipt.id },
    },
  };
  database.exec(
    "CREATE TRIGGER fail_relationship BEFORE INSERT ON session_relationship_evidence BEGIN SELECT RAISE(ABORT, 'atomic projection failure'); END;",
  );
  assert.throws(
    () => metadata.creations.admit(input),
    /atomic projection failure/,
  );
  assert.deepEqual(metadata.getAllMetadata(), {});
  assert.equal(
    metadata.creations.get({ kind: "superuser" }, receipt.id),
    undefined,
  );
  database.exec("DROP TRIGGER fail_relationship");
  const saved = metadata.creations.admit(input);
  const read = () =>
    metadata.relationships.index.list({
      resource: metadata.relationships.session(saved.sessionId),
    }).edges;
  assert.deepEqual(
    read()
      .map((edge) => edge.type)
      .sort(),
    ["continued_from", "created_session"],
  );
  assert.equal(receipts.get(receipt.id).sessionId, null);
  const legacy = database.prepare(
    "INSERT INTO session_metadata(session_id, forked_from_session_id, extra) VALUES (?, ?, '{}')",
  );
  try {
    database.transaction(() => {
      for (const id of [
        ...Array.from(
          { length: 98 },
          (_, i) => `ascii-${String(i).padStart(3, "0")}`,
        ),
        "\uE000",
        "\u{10000}",
      ])
        legacy.run(id, "origin");
    });
  } finally {
    legacy.finalize();
  }
  // Rebuild from the existing owners and their exact correlation, without
  // changing the receipt's unresolved outcome or dispatching any provider.
  database.exec(
    "DELETE FROM session_relationship_evidence; DELETE FROM session_relationship_edges; DELETE FROM session_relationship_checkpoints;",
  );
  await reconcileSessionRelationships(
    database,
    metadata.relationships,
    new AbortController().signal,
  );
  assert.equal(read().length, 2);
  assert.equal(
    metadata.relationships.index.list({
      resource: metadata.relationships.session("\u{10000}"),
    }).edges.length,
    1,
  );
  receipts.update(receipt.id, {
    sessionId: saved.sessionId,
    state: "accepted",
  });
  assert.equal(metadata.creations.admit(input).sessionId, saved.sessionId);
  receipts.close();
  service.close();
  const reopened = openService(dataDir);
  const next = new SessionMetadataService({
    dataDir,
    database: reopened.getDatabase(),
  });
  await next.initialize();
  assert.equal(next.relationships.serverId, serverId);
  assert.equal(
    next.relationships.index.list({
      resource: next.relationships.session(saved.sessionId),
    }).edges.length,
    2,
  );
  reopened.close();
}
// The catalog publication's UPSERTs, INSERT ... SELECT ... ON CONFLICT and
// cascading text rows, on whichever SQLite each runtime links.
function catalogContract(database) {
  const store = new SessionCatalogSqliteStore(database);
  const row = (sessionId, title) => ({
    catalogFamily: "codex",
    storeKey: "/store",
    sessionId,
    projectId: "id",
    projectPath: "/p",
    projectIdentityKey: "/p",
    updatedAt: "2026-11-09T00:00:00.000Z",
    ...(title === undefined ? {} : { title }),
    fidelity: "head",
    sourceVersion: sessionId,
    location: { kind: "file", path: `/store/${sessionId}` },
  });
  const long = "t".repeat(600);
  const state = (generation) => ({
    epoch: "e",
    generation,
    completedAt: "2026-11-09T00:00:00.000Z",
  });
  store.writeGeneration(state(1), [row("a", long), row("b", null)], []);
  assert.deepEqual(store.readRows(), [row("a", long), row("b", null)]);
  const next = store.writeGeneration(state(2), [row("a", "short")], []);
  assert.deepEqual(next, {
    rowsWritten: 1,
    rowsTombstoned: 1,
    tombstonesPurged: 0,
    lineageReplaced: false,
  });
  assert.deepEqual(store.readRows(), [row("a", "short")]);
  // A publication's changes: resurrect a tombstone, tombstone by key.
  const changed = store.applyChanges(
    state(3),
    2,
    [
      { type: "upsert", row: row("b", long) },
      { type: "delete", key: row("a") },
    ],
    [],
  );
  assert.deepEqual(changed, {
    rowsWritten: 1,
    rowsTombstoned: 1,
    tombstonesPurged: 0,
    lineageReplaced: false,
  });
  assert.deepEqual(store.readRows(), [row("b", long)]);
  // Change readers follow changed_gen: what generation 3 wrote or removed.
  assert.deepEqual(
    store
      .readChangedKeys(2)
      .sort((x, y) => x.key.sessionId.localeCompare(y.key.sessionId)),
    [
      {
        key: { catalogFamily: "codex", storeKey: "/store", sessionId: "a" },
        deleted: true,
      },
      {
        key: { catalogFamily: "codex", storeKey: "/store", sessionId: "b" },
        deleted: false,
      },
    ],
  );
  assert.deepEqual(store.readChangedKeys(3), []);
  // A moved row is an upsert and a delete of one key; the upsert wins.
  store.applyChanges(
    state(4),
    3,
    [
      { type: "upsert", row: row("b", "moved") },
      { type: "delete", key: row("b") },
    ],
    [],
  );
  assert.deepEqual(store.readRows(), [row("b", "moved")]);
  // A tombstone loses its text at once and its row at the horizon.
  store.applyChanges(
    state(5),
    4,
    [{ type: "upsert", row: row("c", long) }],
    [],
  );
  store.applyChanges(state(6), 5, [{ type: "delete", key: row("c") }], []);
  assert.equal(
    database.prepare("SELECT count(*) AS n FROM session_catalog_text").get().n,
    0,
  );
  const purged = store.applyChanges(state(7), 6, [], [], 6);
  assert.equal(purged.tombstonesPurged, 2);
  assert.equal(store.readState().tombstoneHorizon, 6);
  assert.deepEqual(
    store.readRowsWithHashes().map(({ row }) => row),
    [row("b", "moved")],
  );
  assert.throws(() => store.applyChanges(state(8), 3.5, [], []), /follow/);
  store.writeGeneration({ ...state(0), epoch: "f" }, [], []);
  assert.equal(
    database.prepare("SELECT count(*) AS n FROM session_catalog_text").get().n,
    0,
  );
}
/** Migration 029 derives each issue job's catalog key with JSON functions. */
function issueJobMigrationContract() {
  const database = loadSqliteDriver().open(":memory:");
  try {
    migrateDiscoveryDatabase(database, DISCOVERY_MIGRATIONS.slice(0, 28));
    const insert = database.prepare(
      "INSERT INTO issue_index_jobs(session_id,project_id,source_version,state,updated_at,source_json,priority) VALUES (?,'p','v','indexed',1,?,0)",
    );
    insert.run(
      "a",
      JSON.stringify({
        catalogFamily: "codex",
        storeKey: "/s",
        nativeSessionId: "n",
      }),
    );
    insert.run("b", JSON.stringify({ catalogFamily: "codex", storeKey: "/s" }));
    // JSON functions must spell the key as JSON.stringify does.
    const odd = '/s"t\\o\u2028r\u0001e😀';
    insert.run("c", JSON.stringify({ catalogFamily: "codex", storeKey: odd }));
    insert.run("v", "null");
    insert.finalize();
    migrateDiscoveryDatabase(database);
    assert.deepEqual(
      database
        .prepare(
          "SELECT session_id, catalog_key FROM issue_index_jobs ORDER BY session_id",
        )
        .all()
        .map((job) => ({ ...job })),
      [
        { session_id: "a", catalog_key: '["codex","/s","n"]' },
        { session_id: "b", catalog_key: '["codex","/s","b"]' },
        { session_id: "c", catalog_key: JSON.stringify(["codex", odd, "c"]) },
        { session_id: "v", catalog_key: null },
      ],
    );
  } finally {
    database.close();
  }
}
/**
 * Migration 030 moves `fullTitle` out with JSON functions; the rest of each
 * summary must read back as written, numbers and escapes included, or every
 * scope would be rewritten on its next save.
 */
function summaryTitleMigrationContract() {
  const database = loadSqliteDriver().open(":memory:");
  try {
    migrateDiscoveryDatabase(database, DISCOVERY_MIGRATIONS.slice(0, 29));
    database.exec("INSERT INTO session_summary_scopes VALUES ('s', 'p', 5)");
    const odd = 'a"b\\c\u2028d\u0001e😀\ud800f';
    const written = {
      plain: {
        title: "t",
        fullTitle: "t long",
        createdAt: "2026-01-01T00:00:00.000Z",
        messageCount: 3,
        contextUsage: { inputTokens: 12345, percentage: 0.6170000000000001 },
        indexedBytes: 9007199254740991,
        fileMtime: 1731111111111.1235,
        provider: "codex",
      },
      odd: {
        title: odd,
        fullTitle: odd.repeat(500),
        lastAgentText: odd,
        n: -0.5e-7,
      },
      // Escapes JSON functions must keep as written, in a summary that
      // json_remove does rewrite (no lone surrogate or NUL).
      escaped: {
        title: "q",
        fullTitle: 'a"b\\c\u2028d\u0001e😀/\t'.repeat(500),
        lastAgentText: 'x"y\\z\u0001',
        sizes: [1.5, 1e21, 12345678901234567000, 0.1, -5e-7],
      },
      nul: { title: "n", fullTitle: "before\u0000after" },
      untitled: { title: null, fullTitle: null, isEmpty: true },
    };
    const insert = database.prepare(
      "INSERT INTO session_summary_index (scope, session_id, summary) VALUES ('s', ?, ?)",
    );
    for (const [id, summary] of Object.entries(written))
      insert.run(id, JSON.stringify(summary));
    insert.finalize();
    migrateDiscoveryDatabase(database);
    assert.deepEqual(
      database
        .prepare(
          "SELECT session_id, full_title IS NOT NULL AS split FROM session_summary_index ORDER BY session_id",
        )
        .all()
        .map((row) => [row.session_id, Number(row.split)]),
      [
        ["escaped", 1],
        ["nul", 0],
        ["odd", 0],
        ["plain", 1],
        ["untitled", 0],
      ],
    );
    const store = new SqliteSessionSummaryIndex(database);
    try {
      const sessions = store.read("s").sessions;
      for (const [id, summary] of Object.entries(written)) {
        assert.deepEqual(sessions[id], summary);
        assert.equal(JSON.stringify(sessions[id]), JSON.stringify(summary));
      }
    } finally {
      store.dispose();
    }
  } finally {
    database.close();
  }
}
/**
 * Migration 031 on this driver's SQLite: typed values move to columns, the
 * rest stays in `extra` exactly, and every row encodes back unchanged.
 */
function metadataColumnsMigrationContract() {
  const database = loadSqliteDriver().open(":memory:");
  try {
    migrateDiscoveryDatabase(database, DISCOVERY_MIGRATIONS.slice(0, 30));
    const odd = 'a"b\\c\u2028d\u0001e😀/\t';
    const written = {
      plain: {
        provider: "codex",
        workingProjectId: "L3RtcA",
        isArchived: true,
        isStarred: false,
        customTitle: odd,
        initialPrompt: odd.repeat(500),
        effectiveLaunchSettings: { revision: 2, ratio: 0.6170000000000001 },
        sizes: [1.5, 1e21, 12345678901234567000, 0.1, -5e-7],
        nested: { text: odd },
      },
      lone: { customTitle: "cut \ud83d", sandboxLevel: "project-write" },
      nul: { initialPrompt: "before\u0000after", executor: "host" },
      mistyped: { provider: 7, isArchived: "yes", customTitle: null },
    };
    const insert = database.prepare(
      "INSERT INTO session_metadata (session_id, metadata) VALUES (?, ?)",
    );
    for (const [id, metadata] of Object.entries(written))
      insert.run(id, JSON.stringify(metadata));
    insert.finalize();
    migrateDiscoveryDatabase(database);
    assert.deepEqual(
      database
        .prepare(
          "SELECT session_id, provider, is_archived, is_starred, custom_title IS NOT NULL AS title, initial_prompt IS NOT NULL AS prompt, sandbox_level FROM session_metadata ORDER BY session_id",
        )
        .all()
        .map((row) => ({ ...row })),
      [
        {
          session_id: "lone",
          provider: null,
          is_archived: null,
          is_starred: null,
          title: 0,
          prompt: 0,
          sandbox_level: "project-write",
        },
        {
          session_id: "mistyped",
          provider: null,
          is_archived: null,
          is_starred: null,
          title: 0,
          prompt: 0,
          sandbox_level: null,
        },
        {
          session_id: "nul",
          provider: null,
          is_archived: null,
          is_starred: null,
          title: 0,
          prompt: 0,
          sandbox_level: null,
        },
        {
          session_id: "plain",
          provider: "codex",
          is_archived: 1,
          is_starred: 0,
          title: 1,
          prompt: 1,
          sandbox_level: null,
        },
      ],
    );
    const stored = readStoredMetadata(database);
    const rows = new SessionMetadataRows(database);
    try {
      for (const [id, metadata] of Object.entries(written)) {
        assert.deepEqual(stored.get(id), metadata);
        assert.ok(rows.matches(id, encodeMetadata(stored.get(id))), id);
        // The writer stores what the migration stored, on this driver too.
        rows.write(`${id}-written`, encodeMetadata(metadata));
        assert.deepEqual(
          readStoredMetadata(database).get(`${id}-written`),
          metadata,
        );
      }
    } finally {
      rows.dispose();
    }
  } finally {
    database.close();
  }
}
try {
  issueJobMigrationContract();
  summaryTitleMigrationContract();
  metadataColumnsMigrationContract();
  const catalog = openService(join(temporary, "catalog"));
  catalogContract(catalog.getDatabase());
  await projectDiscoveryFactsContract(catalog.getDatabase());
  await collectionCursorContract(catalog.getDatabase());
  // In WAL mode an outside reader does not block a large write transaction.
  const reader = loadSqliteDriver().open(
    join(temporary, "catalog", "discovery.sqlite"),
  );
  reader.exec("BEGIN");
  reader.prepare("SELECT count(*) FROM session_catalog").get();
  const largeRows = Array.from({ length: 5000 }, (_, index) => ({
    catalogFamily: "codex",
    storeKey: "/store",
    sessionId: `big-${index}`,
    projectId: "id",
    projectPath: "/p",
    projectIdentityKey: "/p",
    updatedAt: "2026-11-09T00:00:00.000Z",
    title: "w".repeat(1000),
    fidelity: "head",
    sourceVersion: "v",
    location: { kind: "file", path: `/store/big-${index}` },
  }));
  const catalogStore = new SessionCatalogSqliteStore(catalog.getDatabase());
  catalogStore.writeGeneration(
    { epoch: "g", generation: 1, completedAt: "2026-11-09T00:00:00.000Z" },
    largeRows,
    [],
  );
  reader.exec("ROLLBACK");
  // An outside writer still blocks writes and must fail fast within busy_timeout.
  reader.exec("BEGIN IMMEDIATE");
  const started = Date.now();
  assert.throws(
    () =>
      catalogStore.writeGeneration(
        { epoch: "g", generation: 2, completedAt: "2026-11-09T00:00:00.000Z" },
        largeRows.slice(0, 10),
        [],
      ),
    /locked|busy/i,
  );
  assert.ok(Date.now() - started < 5000, "a blocked write must fail fast");
  reader.exec("ROLLBACK");
  reader.close();
  catalog.close();
  const relationships = openService(join(temporary, "relationships"));
  relationshipContract(relationships.getDatabase());
  relationships.close();
  await relationshipWriterContract(join(temporary, "relationship-writers"));

  const unsupportedDir = join(temporary, "unsupported");
  assert.throws(
    () => openService(unsupportedDir, { loadDriver: () => undefined }),
    /no built-in SQLite/,
  );
  assert.equal(existsSync(unsupportedDir), false);

  const dataDir = join(temporary, "enabled");
  const service = openService(dataDir);
  assert.deepEqual(service.getStatus(), { state: expected });
  // Status snapshots cannot mutate retained readiness.
  service.getStatus().state = "error";
  assert.equal(service.getStatus().state, expected);
  {
    const db = service.getDatabase();
    assert.ok(db);
    assert.equal(db.prepare("PRAGMA foreign_keys").get().foreign_keys, 1);
    assert.equal(db.prepare("PRAGMA busy_timeout").get().timeout, 250);
    db.exec(
      "CREATE TABLE entries (id INTEGER PRIMARY KEY, title TEXT, payload BLOB)",
    );
    const insert = db.prepare("INSERT INTO entries VALUES (?, ?, ?)");
    const finalized = db.prepare("SELECT 1");
    finalized.finalize();
    finalized.finalize();
    assert.throws(() => finalized.get(), /closed/);
    const title = "PR #1691: 'quoted'; DROP TABLE entries; --";
    insert.run(1, title, new Uint8Array([0, 255]));
    insert.run(2, null, null);
    assert.equal(
      db.prepare("SELECT title FROM entries WHERE id = ?").get(1).title,
      title,
    );
    assert.deepEqual(
      Array.from(
        db.prepare("SELECT payload FROM entries WHERE id = ?").get(1).payload,
      ),
      [0, 255],
    );
    assert.equal(
      db.prepare("SELECT title FROM entries WHERE id = ?").get(2).title,
      null,
    );
    assert.equal(
      db.prepare("SELECT * FROM entries WHERE id = ?").get(3),
      undefined,
    );
    assert.equal(db.prepare("SELECT * FROM entries").all().length, 2);
    assert.throws(
      () =>
        db.transaction(() => {
          insert.run(3, "rolled back", null);
          throw new Error("abort");
        }),
      /abort/,
    );
    assert.equal(
      db.prepare("SELECT * FROM entries WHERE id = 3").get(),
      undefined,
    );
    assert.equal(
      db.transaction(() => {
        insert.run(4, "committed", null);
        return 42;
      }),
      42,
    );
    assert.throws(
      () => db.transaction(() => db.transaction(() => {})),
      /Nested/,
    );
    assert.throws(() => db.transaction(() => Promise.resolve()), /synchronous/);
    db.exec(
      "CREATE TABLE unique_entries (value INTEGER UNIQUE ON CONFLICT ROLLBACK)",
    );
    assert.throws(
      () =>
        db.transaction(() => {
          db.exec("INSERT INTO unique_entries VALUES (1), (1)");
        }),
      /UNIQUE constraint failed/,
    );
    assert.equal(
      db.prepare("SELECT count(*) AS n FROM unique_entries").get().n,
      0,
    );

    const other = openService(dataDir);
    assert.equal(other.getStatus().state, "ready");
    db.transaction(() => {
      assert.throws(
        () =>
          other
            .getDatabase()
            .exec("INSERT INTO entries VALUES (5, 'locked', NULL)"),
        /locked|busy/i,
      );
    });
    other.close();
    service.close();
    service.close();
    assert.throws(() => insert.run(6, "after close", null), /closed/);
    assert.throws(() => service.getDatabase(), /closed/);
    assert.equal(service.getStatus().state, "disabled");
    const reopened = openService(dataDir);
    assert.equal(
      reopened.getDatabase().prepare("SELECT count(*) AS n FROM entries").get()
        .n,
      3,
    );

    const db2 = reopened.getDatabase();
    const schemaVersion = db2.prepare("PRAGMA user_version").get().user_version;
    const migrations = [
      ...Array.from({ length: schemaVersion }, (_, index) => ({
        version: index + 1,
        sql: "",
      })),
      {
        version: schemaVersion + 1,
        sql: "CREATE TABLE next_feature (id INTEGER)",
      },
    ];
    assert.throws(() =>
      migrateDiscoveryDatabase(db2, [
        ...migrations,
        { version: schemaVersion + 2, sql: "INVALID SQL" },
      ]),
    );
    assert.equal(
      db2.prepare("PRAGMA user_version").get().user_version,
      schemaVersion,
    );
    assert.equal(
      db2
        .prepare("SELECT name FROM sqlite_schema WHERE name = 'next_feature'")
        .get(),
      undefined,
    );
    migrateDiscoveryDatabase(db2, migrations);
    migrateDiscoveryDatabase(db2, migrations);
    assert.equal(
      db2.prepare("PRAGMA user_version").get().user_version,
      schemaVersion + 1,
    );
    reopened.close();
    const databaseFile = join(dataDir, "discovery.sqlite");
    const newerBytes = readFileSync(databaseFile);
    assert.throws(() => openService(dataDir), /newer/);
    assert.deepEqual(readFileSync(databaseFile), newerBytes);

    const corruptDir = join(temporary, "corrupt");
    // First create the directory through a successful service, then corrupt only
    // this test-owned file after closing its connection.
    openService(corruptDir).close();
    const corruptFile = join(corruptDir, "discovery.sqlite");
    const corruptBytes = Buffer.from("This is not a SQLite database");
    writeFileSync(corruptFile, corruptBytes);
    assert.throws(() => openService(corruptDir), /Cannot open/);
    assert.deepEqual(readFileSync(corruptFile), corruptBytes);

    const invalidDirectory = join(temporary, "file-instead-of-directory");
    writeFileSync(invalidDirectory, "keep");
    assert.throws(() => openService(invalidDirectory));
    assert.equal(readFileSync(invalidDirectory, "utf8"), "keep");

    const closeFailure = openService(join(temporary, "close-failure"), {
      loadDriver: () => ({
        open(path) {
          const native = loadSqliteDriver().open(path);
          return {
            ...native,
            close() {
              native.close();
              throw new Error("simulated close failure");
            },
          };
        },
      }),
    });
    assert.equal(closeFailure.getStatus().state, "ready");
    const warn = console.warn;
    let closeError;
    console.warn = (_prefix, error) => {
      closeError = error;
    };
    try {
      closeFailure.close();
    } finally {
      console.warn = warn;
    }
    assert.equal(closeFailure.getStatus().state, "disabled");
    assert.throws(() => closeFailure.getDatabase(), /closed/);
    assert.match(closeError.message, /close failure/);

    // CI supplies the same path to Node then Bun: the second runtime must read
    // the first runtime's actual file before appending its own row.
    if (sharedFile) {
      const existed = existsSync(sharedFile);
      const shared = loadSqliteDriver().open(sharedFile);
      connections.push(shared);
      migrateDiscoveryDatabase(shared);
      shared.exec("CREATE TABLE IF NOT EXISTS runtimes (name TEXT)");
      if (existed)
        assert.ok(shared.prepare("SELECT name FROM runtimes").all().length > 0);
      shared
        .prepare("INSERT INTO runtimes VALUES (?)")
        .run(process.versions.bun ? "bun" : "node");
    }
  }
  console.log(
    `Discovery SQLite contract passed (${process.versions.bun ? `Bun ${process.versions.bun}` : `Node ${process.versions.node}`}, ${expected})`,
  );
} finally {
  for (const connection of connections.reverse()) connection.close();
  await rm(temporary, {
    recursive: true,
    force: true,
    maxRetries: 3,
    retryDelay: 100,
  });
}
