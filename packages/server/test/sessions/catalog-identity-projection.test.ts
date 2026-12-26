import { seedRetainedCollection } from "../utils/retained-query-fixture.js";
import {
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  nativeSessionRef,
  parseNativeSessionId,
  parseYaSessionId,
  toUrlProjectId,
} from "@yep-anywhere/shared";
import { afterEach, expect, it, vi } from "vitest";
import { readRetainedSessionItems } from "../../src/routes/retained-session-collections.js";
import { RetainedSessionCollections } from "../../src/services/RetainedSessionCollections.js";
import {
  projectCatalogIdentities,
  projectCatalogIdentityResult,
} from "../../src/sessions/catalog-identity.js";
import { retainedSessionQuery } from "../../src/services/retained-session-query.js";
import { boundProcessIdentity } from "../../src/sessions/creation-process-identity.js";
import { SessionMetadataService } from "../../src/metadata/SessionMetadataService.js";
import {
  issueCatalogSource,
  issueRouteCatalog,
} from "../../src/services/issues/issue-catalog-source.js";
import { sessionCatalogRowKey } from "../../src/sessions/catalog-types.js";
import type { SessionCatalogRow } from "../../src/sessions/catalog-types.js";
import {
  closeTestDiscoveryDatabases,
  createTestSessionMetadataService,
  openTestDiscoveryDatabase,
} from "../utils/session-metadata-database.js";

const dirs: string[] = [];
const owned: RetainedSessionCollections[] = [];
afterEach(async () => {
  for (const collection of owned.splice(0)) await collection.dispose();
  closeTestDiscoveryDatabases();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true });
});

function row(
  sessionId: string,
  projectPath: string,
  extra: Partial<SessionCatalogRow> = {},
): SessionCatalogRow {
  return {
    catalogFamily: "claude",
    storeKey: "/store",
    nativeStorageScope: "/store",
    sessionId,
    projectId: toUrlProjectId(projectPath),
    projectPath,
    projectIdentityKey: projectPath,
    updatedAt: "2026-11-01T00:00:00.000Z",
    title: `title ${sessionId}`,
    fidelity: "head",
    sourceVersion: "v1",
    location: { kind: "file", path: `/store/${sessionId}.jsonl` },
    ...extra,
  };
}

it("projects a bound row once per published row object and per identity store", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ya-catalog-projection-"));
  dirs.push(dir);
  const metadata = createTestSessionMetadataService(dir);
  await metadata.initialize();
  const lookups = vi.spyOn(metadata.identities, "lookupNativeBatch");
  const bound = row("11111111-1111-4111-8111-111111111111", "/p");
  const unscoped = row("grok-1", "/p", {
    catalogFamily: "grok",
    nativeStorageScope: undefined,
  });

  // The first read adopts the row; the second finds its binding.
  const [adopted] = await projectCatalogIdentities([bound], metadata);
  const [second, plain] = await projectCatalogIdentities(
    [bound, unscoped],
    metadata,
  );
  expect(second).toEqual(adopted);
  expect(lookups.mock.calls.at(-1)?.[0]).toHaveLength(1);

  // From then on the same row object reads no identity at all.
  const [third, plainAgain] = await projectCatalogIdentities(
    [bound, unscoped],
    metadata,
  );
  expect(third).toBe(second);
  expect(Object.isFrozen(third)).toBe(true);
  expect(lookups.mock.calls.at(-1)?.[0]).toHaveLength(0);
  expect(plainAgain).not.toBe(plain);
  expect(plainAgain).toEqual(plain);

  // A changed row is a new object and is projected again.
  const changed = { ...bound, title: "renamed" };
  const [renamed] = await projectCatalogIdentities([changed], metadata);
  expect(renamed).toEqual({ ...second, title: "renamed" });
  expect(lookups.mock.calls.at(-1)?.[0]).toHaveLength(1);

  // Another identity store (a restarted service) keeps its own projections.
  const reopened = createTestSessionMetadataService(dir);
  await reopened.initialize();
  const reopenedLookups = vi.spyOn(reopened.identities, "lookupNativeBatch");
  const [again] = await projectCatalogIdentities([bound], reopened);
  expect(again).toEqual(second);
  expect(reopenedLookups.mock.calls.at(-1)?.[0]).toHaveLength(1);
});

it("projects an OpenCode row moved to its bound project on every read", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ya-catalog-projection-"));
  dirs.push(dir);
  const metadata = createTestSessionMetadataService(dir);
  await metadata.initialize();
  const id = "22222222-2222-4222-8222-222222222222";
  const opencode = { catalogFamily: "opencode", provider: "opencode" } as const;
  const [adopted] = await projectCatalogIdentities(
    [row(id, "/bound", opencode)],
    metadata,
  );
  expect(adopted?.projectId).toBe(toUrlProjectId("/bound"));
  // The same session now listed under another worktree, in the directory of
  // its bound project: projected to the bound project, which depends on the
  // filesystem, so it is not kept.
  const moved = row(id, "/worktree", {
    ...opencode,
    nativeDirectoryProjectId: toUrlProjectId("/bound"),
  });
  const lookups = vi.spyOn(metadata.identities, "lookupNativeBatch");
  for (let read = 0; read < 2; read++) {
    const [projected] = await projectCatalogIdentities([moved], metadata);
    expect(projected?.projectId).toBe(toUrlProjectId("/bound"));
    expect(Object.isFrozen(projected)).toBe(false);
    expect(lookups.mock.calls.at(-1)?.[0]).toHaveLength(1);
  }
});

it("keeps a bound Claude session under its saved project whatever its link names", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "ya-claude-alias-")));
  dirs.push(dir);
  const physical = join(dir, "physical");
  const other = join(dir, "other");
  const alias = join(dir, "alias");
  await Promise.all([physical, other].map((path) => mkdir(path)));
  const linkType = process.platform === "win32" ? "junction" : "dir";
  await symlink(physical, alias, linkType);
  const metadata = createTestSessionMetadataService(dir);
  await metadata.initialize();
  const id = "33333333-3333-4333-8333-333333333333";
  const native = row(id, physical);
  const healthy = row("44444444-4444-4444-8444-444444444444", other);
  await projectCatalogIdentities([row(id, alias)], metadata);

  const collection = await seedRetainedCollection(dir, [native, healthy]);
  owned.push(collection);
  const deps = { sessionMetadataService: metadata };
  const result = await readRetainedSessionItems(collection, deps);
  expect(result.sessions).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id, projectId: toUrlProjectId(alias) }),
    ]),
  );
  expect(result.projects).toEqual(
    expect.arrayContaining([{ id: toUrlProjectId(alias), name: "alias" }]),
  );
  const inbox = await retainedSessionQuery(collection, deps).inbox({
    queueIds: [],
    now: Date.parse(native.updatedAt),
  });
  expect(inbox.sessions).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id, projectId: toUrlProjectId(alias) }),
    ]),
  );
  await expect(
    projectCatalogIdentities(
      [{ ...native, nativeStorageScope: "/unrelated-native-store" }],
      metadata,
    ),
  ).resolves.toEqual([]);

  // The binding names this exact transcript, so a link that is retargeted or
  // removed leaves the session where it was saved, with nothing withheld.
  await projectCatalogIdentities([native], metadata);
  await rm(alias);
  await symlink(other, alias, linkType);
  const retargeted = await projectCatalogIdentityResult([native], metadata);
  expect(retargeted.conflicts).toEqual([]);
  expect(retargeted.rows).toEqual([
    expect.objectContaining({
      sessionId: id,
      projectId: toUrlProjectId(alias),
    }),
  ]);
  await rm(alias);
  const unlinked = await readRetainedSessionItems(collection, deps);
  expect(unlinked.sessions.map((session) => session.id).sort()).toEqual(
    [id, healthy.sessionId].sort(),
  );
  expect(unlinked.catalog.complete).toBe(true);
  expect(unlinked.catalog.refreshError).toBeUndefined();
});

it("keeps a bound Antigravity session under its saved project when observed under a link spelling", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "ya-agy-alias-")));
  dirs.push(dir);
  const metadata = createTestSessionMetadataService(dir);
  await metadata.initialize();
  const saved = join(dir, "physical");
  const antigravity = (projectPath: string) =>
    row("55555555-5555-4555-8555-555555555555", projectPath, {
      catalogFamily: "antigravity",
      provider: "antigravity",
    });
  await projectCatalogIdentities([antigravity(saved)], metadata);

  const observed = await projectCatalogIdentityResult(
    [antigravity(join(dir, "alias"))],
    metadata,
  );
  expect(observed.conflicts).toEqual([]);
  expect(observed.rows).toEqual([
    expect.objectContaining({ projectId: toUrlProjectId(saved) }),
  ]);
});

it("moves a discovered Antigravity session saved under a link to the folder, once", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "ya-agy-rehome-")));
  dirs.push(dir);
  const metadata = createTestSessionMetadataService(dir);
  await metadata.initialize();
  const folder = join(dir, "physical");
  const other = join(dir, "other");
  const link = join(dir, "link");
  await Promise.all([folder, other].map((path) => mkdir(path)));
  const linkType = process.platform === "win32" ? "junction" : "dir";
  await symlink(folder, link, linkType);
  const antigravity = (projectPath: string) =>
    row("66666666-6666-4666-8666-666666666666", projectPath, {
      catalogFamily: "antigravity",
      provider: "antigravity",
    });
  // Adopted under the link's spelling, as the catalog once filed it.
  await projectCatalogIdentities([antigravity(link)], metadata);

  const moved = await projectCatalogIdentityResult(
    [antigravity(folder)],
    metadata,
  );
  expect(moved.conflicts).toEqual([]);
  expect(moved.rows).toEqual([
    expect.objectContaining({ projectId: toUrlProjectId(folder) }),
  ]);

  // The saved project is now a folder: a retargeted link moves nothing.
  await rm(link);
  await symlink(other, link, linkType);
  const retargeted = await projectCatalogIdentityResult(
    [antigravity(other)],
    metadata,
  );
  expect(retargeted.rows).toEqual([
    expect.objectContaining({ projectId: toUrlProjectId(folder) }),
  ]);
});

it("withholds an OpenCode row whose bound project link changed and rechecks it", async () => {
  const dir = await realpath(
    await mkdtemp(join(tmpdir(), "ya-opencode-alias-")),
  );
  dirs.push(dir);
  const physical = join(dir, "physical");
  const other = join(dir, "other");
  const alias = join(dir, "alias");
  await Promise.all([physical, other].map((path) => mkdir(path)));
  const linkType = process.platform === "win32" ? "junction" : "dir";
  await symlink(physical, alias, linkType);
  const metadata = createTestSessionMetadataService(dir);
  await metadata.initialize();
  const id = "55555555-5555-4555-8555-555555555555";
  const opencode = { catalogFamily: "opencode", provider: "opencode" } as const;
  // Saved under the link, then listed from another worktree in the folder
  // the link names: the same session only while the link still names it.
  const native = row(id, join(dir, "worktree"), {
    ...opencode,
    nativeDirectoryProjectId: toUrlProjectId(physical),
  });
  const healthy = row("44444444-4444-4444-8444-444444444444", other);
  await projectCatalogIdentities([row(id, alias, opencode)], metadata);

  const collection = await seedRetainedCollection(dir, [native, healthy]);
  owned.push(collection);
  const deps = { sessionMetadataService: metadata };
  expect((await readRetainedSessionItems(collection, deps)).sessions).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id, projectId: toUrlProjectId(alias) }),
    ]),
  );

  // Keep the same published row object: filesystem-dependent projections must
  // not inherit the permanent cache used for a saved project id.
  await projectCatalogIdentities([native], metadata);
  await rm(alias);
  await symlink(other, alias, linkType);
  const conflicted = await projectCatalogIdentityResult([native], metadata);
  expect(conflicted.rows).toEqual([]);
  expect(conflicted.conflicts).toEqual([native]);
  expect(
    (await retainedSessionQuery(collection, deps).recentVisits([])).catalog
      .complete,
  ).toBe(false);
  const partial = await readRetainedSessionItems(collection, deps);
  expect(partial.sessions.map((session) => session.id)).toEqual([
    healthy.sessionId,
  ]);
  expect(partial.catalog).toMatchObject({
    complete: false,
    refreshError: expect.any(String),
  });
  const partialInbox = await retainedSessionQuery(collection, deps).inbox({
    queueIds: [],
    now: Date.parse(native.updatedAt),
  });
  expect(partialInbox.sessions.map((session) => session.id)).toEqual([
    healthy.sessionId,
  ]);
  expect(partialInbox.catalog.complete).toBe(false);
  const reopened = new RetainedSessionCollections({
    dataDir: dir,
    database: openTestDiscoveryDatabase(dir),
    // This reader has no discovery sources. A complete empty scan would
    // erase the fixture rows that both readers share.
    adapters: async () => ({ adapters: [], replaceAll: false }),
  });
  owned.push(reopened);
  const restored = await readRetainedSessionItems(reopened, deps);
  expect(restored.sessions.map((session) => session.id)).toEqual([
    healthy.sessionId,
  ]);
  expect(restored.catalog.complete).toBe(false);
  await reopened.refresh();
  const routeCatalog = issueRouteCatalog(collection, metadata);
  expect(await routeCatalog(id)).toEqual([]);
  const issues = issueCatalogSource(collection, metadata);
  const issueChanges = await issues.changes(undefined, new Set());
  expect(issueChanges.rows.map((row) => row.sessionId)).toEqual([
    healthy.sessionId,
  ]);
  expect(issueChanges.excluded).toEqual([sessionCatalogRowKey(native)]);
  expect(await issues.row(sessionCatalogRowKey(native))).toBeUndefined();
  await rm(alias);
  await expect(projectCatalogIdentities([native], metadata)).resolves.toEqual(
    [],
  );
  await symlink(physical, alias, linkType);
  expect(
    (await retainedSessionQuery(collection, deps).recentVisits([])).catalog
      .complete,
  ).toBe(true);
  const recovered = await readRetainedSessionItems(collection, deps);
  expect(recovered.sessions.map((session) => session.id).sort()).toEqual(
    [id, healthy.sessionId].sort(),
  );
  expect(recovered.catalog.complete).toBe(true);
  expect(recovered.catalog.refreshError).toBeUndefined();
  expect(
    (await readRetainedSessionItems(reopened, deps)).catalog.complete,
  ).toBe(true);
  expect(await routeCatalog(id)).toMatchObject([
    { sessionId: id, projectId: toUrlProjectId(alias) },
  ]);
  const issueRecovery = await issues.changes(
    issueChanges.mark,
    new Set([sessionCatalogRowKey(native)]),
  );
  expect(issueRecovery.rows.map((row) => row.sessionId)).toContain(id);
});

// topics/session-identity.md: Claude renames a session's
// only transcript into a worktree's folder and back, stamping `relocated`.
it("follows Claude's verified worktree moves of a bound transcript and withholds anything else", async () => {
  const dir = await realpath(
    await mkdtemp(join(tmpdir(), "ya-claude-relocation-")),
  );
  dirs.push(dir);
  const projects = join(dir, "projects");
  const repo = join(dir, "repo");
  const worktree = join(repo, ".claude", "worktrees", "wt");
  const elsewhere = join(dir, "elsewhere");
  const folder = (cwd: string) =>
    join(projects, cwd.replace(/[^A-Za-z0-9]/g, "-"));
  await Promise.all(
    [repo, worktree, elsewhere].map((cwd) =>
      mkdir(folder(cwd), { recursive: true }),
    ),
  );
  const metadata = createTestSessionMetadataService(dir);
  await metadata.initialize();
  const id = "66666666-6666-4666-8666-666666666666";
  const file = (cwd: string) => join(folder(cwd), `${id}.jsonl`);
  const worktreeState = {
    originalCwd: repo,
    worktreePath: worktree,
    worktreeName: "wt",
  };
  const records = (cwd: string, extra: object[] = []) =>
    `${[
      { type: "user", sessionId: id, cwd, message: { content: "hi" } },
      ...extra,
    ]
      .map((record) => JSON.stringify(record))
      .join("\n")}\n`;
  let version = 0;
  const observed = (cwd: string) =>
    row(id, cwd, {
      storeKey: projects,
      nativeStorageScope: folder(cwd),
      sourceVersion: `v${++version}`,
      location: { kind: "file", path: file(cwd) },
    });
  const boundScope = () =>
    metadata.identities.lookupViewerNative("claude", id as never)[0]?.native
      ?.storageScope;
  await writeFile(file(repo), records(repo));
  await projectCatalogIdentities([observed(repo)], metadata);
  expect(boundScope()).toBe(folder(repo));
  const ref = (cwd: string) =>
    nativeSessionRef("claude", folder(cwd), parseNativeSessionId(id));
  // A process resumed before the move keeps the session, not the folder.
  const resumed = boundProcessIdentity(
    metadata.identities,
    parseYaSessionId(id),
    ref(repo),
    () => {},
  );

  // Entering the worktree moves the only copy; the session stays published
  // under its saved project and its binding follows the file.
  await rename(file(repo), file(worktree));
  await writeFile(
    file(worktree),
    records(worktree, [
      { type: "relocated", relocatedCwd: worktree, sessionId: id },
      { type: "worktree-state", worktreeSession: worktreeState, sessionId: id },
    ]),
  );
  const entered = await projectCatalogIdentityResult(
    [observed(worktree)],
    metadata,
  );
  expect(entered.conflicts).toEqual([]);
  expect(entered.rows).toEqual([
    expect.objectContaining({ sessionId: id, projectId: toUrlProjectId(repo) }),
  ]);
  expect(boundScope()).toBe(folder(worktree));
  expect(() => resumed.assertInputAdmission()).not.toThrow();
  // A reader that saw the same move later finds it already made.
  expect(
    metadata.identities.relocateNative(
      parseYaSessionId(id),
      ref(repo),
      ref(worktree),
    )?.native?.storageScope,
  ).toBe(folder(worktree));
  const collection = await seedRetainedCollection(dir, [observed(worktree)]);
  owned.push(collection);
  const listed = await readRetainedSessionItems(collection, {
    sessionMetadataService: metadata,
  });
  expect(listed.sessions).toEqual([
    expect.objectContaining({ id, projectId: toUrlProjectId(repo) }),
  ]);
  expect(listed.catalog.refreshError).toBeUndefined();

  // Leaving it moves the file back, and the binding follows again.
  await rename(file(worktree), file(repo));
  await writeFile(
    file(repo),
    records(repo, [
      { type: "worktree-state", worktreeSession: worktreeState, sessionId: id },
      { type: "relocated", relocatedCwd: repo, sessionId: id },
    ]),
  );
  const left = await projectCatalogIdentityResult([observed(repo)], metadata);
  expect(left.rows.map((projected) => projected.sessionId)).toEqual([id]);
  expect(boundScope()).toBe(folder(repo));

  // While the bound file exists a same-id copy is a competing claim, not a
  // move, whatever it records.
  await writeFile(
    file(worktree),
    records(worktree, [
      { type: "relocated", relocatedCwd: worktree, sessionId: id },
      { type: "worktree-state", worktreeSession: worktreeState, sessionId: id },
    ]),
  );
  const stale = await projectCatalogIdentityResult(
    [observed(worktree)],
    metadata,
  );
  expect(stale.rows).toEqual([]);
  expect(stale.conflicts).toHaveLength(1);
  expect(boundScope()).toBe(folder(repo));

  // A sole copy in a folder unrelated to the saved project is not followed.
  await rm(file(repo));
  await rm(file(worktree));
  await writeFile(
    file(elsewhere),
    records(elsewhere, [
      { type: "relocated", relocatedCwd: elsewhere, sessionId: id },
    ]),
  );
  expect(
    (await projectCatalogIdentityResult([observed(elsewhere)], metadata))
      .conflicts,
  ).toHaveLength(1);

  // Records another session wrote prove nothing about this one.
  await rm(file(elsewhere));
  const other = "77777777-7777-4777-8777-777777777777";
  await writeFile(
    file(worktree),
    records(worktree, [
      { type: "relocated", relocatedCwd: worktree, sessionId: other },
      {
        type: "worktree-state",
        worktreeSession: worktreeState,
        sessionId: other,
      },
    ]),
  );
  expect(
    (await projectCatalogIdentityResult([observed(worktree)], metadata))
      .conflicts,
  ).toHaveLength(1);

  // Two copies after the bound file is gone are ambiguous.
  await writeFile(
    file(worktree),
    records(worktree, [
      { type: "relocated", relocatedCwd: worktree, sessionId: id },
      { type: "worktree-state", worktreeSession: worktreeState, sessionId: id },
    ]),
  );
  await writeFile(file(elsewhere), records(elsewhere));
  expect(
    (await projectCatalogIdentityResult([observed(worktree)], metadata))
      .conflicts,
  ).toHaveLength(1);
  expect(boundScope()).toBe(folder(repo));

  // A move into another store is never the same session's process.
  expect(() =>
    boundProcessIdentity(
      metadata.identities,
      parseYaSessionId(id),
      nativeSessionRef(
        "claude",
        join(dir, "other-store", "folder"),
        parseNativeSessionId(id),
      ),
      () => {},
    ).assertInputAdmission(),
  ).toThrow("binding changed");
});

it("follows a moved fork whose public id differs from its native id instead of adopting it anew", async () => {
  const dir = await realpath(
    await mkdtemp(join(tmpdir(), "ya-claude-fork-relocation-")),
  );
  dirs.push(dir);
  const projects = join(dir, "projects");
  const repo = join(dir, "repo");
  const worktree = join(repo, ".claude", "worktrees", "wt");
  const folder = (cwd: string) =>
    join(projects, cwd.replace(/[^A-Za-z0-9]/g, "-"));
  await Promise.all(
    [repo, worktree].map((cwd) => mkdir(folder(cwd), { recursive: true })),
  );
  const database = openTestDiscoveryDatabase(dir);
  const metadata = new SessionMetadataService({ dataDir: dir, database });
  await metadata.initialize();
  const publicId = parseYaSessionId("88888888-8888-4888-8888-888888888888");
  const nativeId = parseNativeSessionId("99999999-9999-4999-8999-999999999999");
  database.transaction(() => {
    metadata.identities.allocateWithinTransaction({
      sessionId: publicId,
      projectId: toUrlProjectId(repo),
      provider: "claude",
      createdAt: "2026-12-03T00:00:00.000Z",
    });
    metadata.identities.bindWithinTransaction(
      publicId,
      nativeSessionRef("claude", folder(repo), nativeId),
    );
  });
  await writeFile(
    join(folder(worktree), `${nativeId}.jsonl`),
    `${[
      { type: "relocated", relocatedCwd: worktree, sessionId: nativeId },
      {
        type: "worktree-state",
        worktreeSession: { originalCwd: repo, worktreePath: worktree },
        sessionId: nativeId,
      },
    ]
      .map((record) => JSON.stringify(record))
      .join("\n")}\n`,
  );
  const moved = await projectCatalogIdentityResult(
    [
      row(nativeId, worktree, {
        storeKey: projects,
        nativeStorageScope: folder(worktree),
        location: {
          kind: "file",
          path: join(folder(worktree), `${nativeId}.jsonl`),
        },
      }),
    ],
    metadata,
  );
  expect(moved.rows.map((projected) => projected.sessionId)).toEqual([
    publicId,
  ]);
  expect(metadata.identities.resolveYa(publicId)?.native?.storageScope).toBe(
    folder(worktree),
  );
  expect(
    metadata.identities.resolveYa(parseYaSessionId(nativeId)),
  ).toBeUndefined();
});

it("adopts neither of two providers' rows for one id in a project and its worktree, read alone", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ya-catalog-projection-"));
  dirs.push(dir);
  const metadata = createTestSessionMetadataService(dir);
  await metadata.initialize();
  const id = "22222222-2222-4222-8222-222222222222";
  const claude = row(id, "/project");
  const codex = row(id, "/project-feature", {
    catalogFamily: "codex",
    storeKey: "/codex",
    nativeStorageScope: "/codex",
    location: { kind: "file", path: `/codex/${id}.jsonl` },
  });
  owned.push(await seedRetainedCollection(dir, [claude, codex]));
  await metadata.worktreeLinks.record(
    "/project-feature",
    "/project",
    () => true,
  );
  for (const alone of [claude, codex, claude])
    expect(await projectCatalogIdentityResult([alone], metadata)).toMatchObject(
      { rows: [], conflicts: [alone] },
    );
  expect(metadata.identities.resolveYa(parseYaSessionId(id))).toBeUndefined();
});

it("orders project options with equal names by id, not by row order", async () => {
  const rows = [
    row("a", "/z/checkout", { nativeStorageScope: undefined }),
    row("b", "/a/checkout", { nativeStorageScope: undefined }),
    row("c", "/m/beta", { nativeStorageScope: undefined }),
  ];
  const read = async (order: SessionCatalogRow[]) => {
    const dir = await mkdtemp(join(tmpdir(), "ya-query-sort-"));
    dirs.push(dir);
    const collection = await seedRetainedCollection(dir, order);
    owned.push(collection);
    return readRetainedSessionItems(collection, {});
  };
  const expected = [
    { id: toUrlProjectId("/m/beta"), name: "beta" },
    { id: toUrlProjectId("/a/checkout"), name: "checkout" },
    { id: toUrlProjectId("/z/checkout"), name: "checkout" },
  ].sort((a, b) =>
    a.name === b.name ? (a.id < b.id ? -1 : 1) : a.name < b.name ? -1 : 1,
  );
  expect((await read(rows)).projects).toEqual(expected);
  expect((await read([...rows].reverse())).projects).toEqual(expected);
});
