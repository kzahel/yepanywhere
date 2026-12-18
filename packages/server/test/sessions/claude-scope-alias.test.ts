import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import {
  nativeSessionRef,
  parseNativeSessionId,
  parseYaSessionId,
  toUrlProjectId,
} from "@yep-anywhere/shared";
import { afterEach, expect, it, vi } from "vitest";
import { getLogger } from "../../src/logging/logger.js";
import { claudeCwdProjectDirectory } from "../../src/projects/claude-project-directory.js";
import { projectCatalogIdentityResult } from "../../src/sessions/catalog-identity.js";
import type { SessionCatalogRow } from "../../src/sessions/catalog-types.js";
import {
  assertSoleClaudeTranscript,
  followClaudeRelocation,
} from "../../src/sessions/claude-relocation.js";
import { SessionIdentityConflict } from "../../src/sessions/SessionIdentityStore.js";
import { listSessionsAcrossProviders } from "../../src/sessions/provider-resolution.js";
import { ClaudeSessionReader } from "../../src/sessions/reader.js";
import type { Project } from "../../src/supervisor/types.js";
import {
  closeTestDiscoveryDatabases,
  openTestDiscoveryDatabase,
} from "../utils/session-metadata-database.js";
import { SessionMetadataService } from "../../src/metadata/SessionMetadataService.js";

let scratch: string | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  closeTestDiscoveryDatabases();
  if (scratch) await rm(scratch, { recursive: true, force: true });
  scratch = undefined;
});

async function setup() {
  scratch = await mkdtemp(join(tmpdir(), "ya-claude-scope-"));
  const root = await realpath(scratch);
  const projects = join(root, "projects");
  const scope = join(projects, "Project");
  const cwd = join(root, "workspace");
  await mkdir(scope, { recursive: true });
  await mkdir(cwd);
  const caseVariant = join(projects, "project");
  // Exercise NTFS and case-insensitive APFS directly, or a portable spelling
  // variant of the same directory on a case-sensitive filesystem.
  const alias =
    (await realpath(caseVariant).catch(() => undefined)) === scope
      ? caseVariant
      : scope + sep;
  const nativeId = parseNativeSessionId("abcdef01-1111-4111-8111-111111111111");
  const publicId = parseYaSessionId("claude-saved-public-id");
  const projectId = toUrlProjectId(cwd);
  const now = "2026-12-18T00:00:00.000Z";
  const filename = `${nativeId}.jsonl`;
  const path = join(scope, filename);
  const data =
    JSON.stringify({
      type: "user",
      uuid: "11111111-1111-4111-8111-111111111111",
      sessionId: nativeId,
      cwd,
      timestamp: now,
      message: { role: "user", content: "First message in the saved session" },
    }) + "\n";
  const db = openTestDiscoveryDatabase(root);
  const metadata = new SessionMetadataService({ dataDir: root, database: db });
  await metadata.initialize();
  const ref = (dir: string, id = nativeId) =>
    nativeSessionRef("claude", dir, id);
  const bind = (
    dir: string,
    savedProjectId = projectId,
    id = nativeId,
    sessionId = publicId,
  ) => {
    db.transaction(() => {
      metadata.identities.allocateWithinTransaction({
        sessionId,
        projectId: savedProjectId,
        createdAt: now,
        provider: "claude-gateway",
      });
      metadata.identities.bindWithinTransaction(sessionId, ref(dir, id));
    });
  };
  const row: SessionCatalogRow = {
    catalogFamily: "claude",
    storeKey: projects,
    nativeStorageScope: scope,
    sessionId: nativeId,
    projectId,
    projectPath: cwd,
    projectIdentityKey: cwd,
    updatedAt: now,
    title: "Saved Claude session",
    fidelity: "head",
    sourceVersion: "v1",
    location: { kind: "file", path },
  };
  const list = (projectPath = cwd) => {
    const project: Project = {
      id: toUrlProjectId(projectPath),
      name: "workspace",
      path: projectPath,
      sessionDir: scope,
      provider: "claude",
      sessionCount: 1,
      lastActivity: null,
      activeOwnedCount: 0,
      activeExternalCount: 0,
    };
    const reader = new ClaudeSessionReader({ sessionDir: scope });
    const emptyDir = join(root, "empty");
    const emptyReader = new ClaudeSessionReader({ sessionDir: emptyDir });
    return listSessionsAcrossProviders(project, {
      readerFactory: (source) =>
        source.provider === "claude" ? reader : emptyReader,
      grokSessionsDir: emptyDir,
      piSessionsDir: emptyDir,
      identities: metadata.identities,
    });
  };
  return {
    alias,
    bind,
    cwd,
    data,
    filename,
    list,
    metadata,
    nativeId,
    path,
    projectId,
    projects,
    publicId,
    ref,
    root,
    row,
    scope,
  };
}

it.each(["catalog", "non-retained list"])(
  "repairs a scope alias on the first %s read",
  async (entry) => {
    const f = await setup();
    f.bind(f.alias);
    await writeFile(f.path, f.data);
    await expect(
      assertSoleClaudeTranscript(f.alias, f.nativeId),
    ).resolves.toBeUndefined();
    const log = vi.spyOn(getLogger(), "info").mockImplementation(() => {});
    const expected = {
      id: f.publicId,
      projectId: f.projectId,
      provider: "claude-gateway",
    };
    if (entry === "catalog") {
      const result = await projectCatalogIdentityResult([f.row], f.metadata);
      expect(result.conflicts).toEqual([]);
      expect(result.rows).toEqual([
        expect.objectContaining({
          sessionId: expected.id,
          projectId: expected.projectId,
          provider: expected.provider,
        }),
      ]);
    } else {
      expect(await f.list()).toEqual([expect.objectContaining(expected)]);
    }
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "claude_transcript_scope_canonicalized",
        fromScope: f.alias,
        toScope: f.scope,
      }),
      expect.any(String),
    );
    expect(f.metadata.identities.lookupNative(f.ref(f.alias))).toBeUndefined();
    expect(f.metadata.identities.lookupNative(f.ref(f.scope))?.sessionId).toBe(
      f.publicId,
    );
    expect(
      f.metadata.identities.resolveYa(parseYaSessionId(f.nativeId)),
    ).toBeUndefined();
  },
);

it.each(["already bound", "repaired"])(
  "lists a Claude session from the same Windows project with different spelling (%s)",
  async (binding) => {
    const f = await setup();
    const discovered = "C:\\Users\\Test\\Documents\\Workspace";
    const saved = toUrlProjectId("C:/Users/Test/documents/workspace");
    f.bind(binding === "repaired" ? f.alias : f.scope, saved);
    await writeFile(f.path, f.data);
    expect(toUrlProjectId(discovered)).not.toBe(saved);
    expect(await f.list(discovered)).toEqual([
      expect.objectContaining({ id: f.publicId, projectId: saved }),
    ]);
  },
);

it("withholds another project's session and a duplicate while listing healthy rows", async () => {
  const f = await setup();
  const discovered = "C:\\Users\\Test\\Documents\\Worktree";
  const savedProject = toUrlProjectId("C:/Users/Test/Documents/Main");
  const duplicateId = parseNativeSessionId(
    "abcdef02-1111-4111-8111-111111111111",
  );
  const healthyId = parseNativeSessionId(
    "abcdef03-1111-4111-8111-111111111111",
  );
  const competingScope = join(f.projects, "Competing");
  await mkdir(competingScope);
  f.bind(f.alias, savedProject);
  f.bind(
    competingScope,
    toUrlProjectId(discovered),
    duplicateId,
    parseYaSessionId("duplicate-public"),
  );
  await Promise.all([
    writeFile(f.path, f.data),
    writeFile(
      join(f.scope, `${duplicateId}.jsonl`),
      f.data.replace(f.nativeId, duplicateId),
    ),
    writeFile(
      join(competingScope, `${duplicateId}.jsonl`),
      f.data.replace(f.nativeId, duplicateId),
    ),
    writeFile(
      join(f.scope, `${healthyId}.jsonl`),
      f.data.replace(f.nativeId, healthyId),
    ),
  ]);
  const warn = vi.spyOn(getLogger(), "warn").mockImplementation(() => {});
  expect(await f.list(discovered)).toEqual([
    expect.objectContaining({
      id: healthyId,
      projectId: toUrlProjectId(discovered),
    }),
  ]);
  expect(f.metadata.identities.lookupNative(f.ref(f.scope))?.projectId).toBe(
    savedProject,
  );
  expect(await f.list(discovered)).toEqual([
    expect.objectContaining({ id: healthyId }),
  ]);
  expect(warn).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      nativeSessionId: duplicateId,
      reason: "bound-transcript-present",
    }),
    expect.any(String),
  );
});

it("accepts a rebind completed between another reader's discovery and relocation check", async () => {
  const f = await setup();
  f.bind(f.alias);
  await writeFile(f.path, f.data);
  const store = f.metadata.identities;
  const native = f.ref(f.scope);
  const input = {
    native,
    projectId: f.projectId,
    provider: "claude" as const,
    createdAt: f.row.updatedAt,
  };
  expect(store.observeDiscoveredBatch([input])[0]).toBeInstanceOf(
    SessionIdentityConflict,
  );
  expect(store.observeDiscoveredBatch([input])[0]).toBeInstanceOf(
    SessionIdentityConflict,
  );
  const warn = vi.spyOn(getLogger(), "warn").mockImplementation(() => {});
  const first = await followClaudeRelocation(native, store);
  expect(first?.sessionId).toBe(f.publicId);
  await expect(followClaudeRelocation(native, store)).resolves.toEqual(first);
  expect(warn).not.toHaveBeenCalled();
});

it("checks the live directory after a stale observation in the same store", async () => {
  const f = await setup();
  f.bind(f.scope);
  const worktree = join(f.cwd, "worktree");
  const scope = join(f.projects, claudeCwdProjectDirectory(worktree));
  await mkdir(scope);
  const records = [
    { type: "relocated", sessionId: f.nativeId, relocatedCwd: worktree },
    {
      type: "worktree-state",
      sessionId: f.nativeId,
      worktreeSession: { originalCwd: f.cwd, worktreePath: worktree },
    },
  ];
  await writeFile(
    join(scope, f.filename),
    f.data + records.map((record) => JSON.stringify(record)).join("\n") + "\n",
  );
  const store = f.metadata.identities;
  vi.spyOn(getLogger(), "warn").mockImplementation(() => {});
  await expect(
    followClaudeRelocation(f.ref(join(f.projects, "Stale")), store),
  ).resolves.toBeUndefined();
  await expect(
    followClaudeRelocation(f.ref(scope), store),
  ).resolves.toMatchObject({ sessionId: f.publicId });
});

it("deduplicates withheld reports within each identity store and clears them after repair", async () => {
  const f = await setup();
  f.bind(f.alias);
  await writeFile(f.path, f.data);
  const conflicting = f.ref(join(f.projects, "Conflicting"));
  const metadata = new SessionMetadataService({
    dataDir: f.root,
    database: openTestDiscoveryDatabase(f.root),
  });
  await metadata.initialize();
  const warn = vi.spyOn(getLogger(), "warn").mockImplementation(() => {});
  for (const store of [f.metadata.identities, metadata.identities]) {
    await expect(
      followClaudeRelocation(conflicting, store),
    ).resolves.toBeUndefined();
    await expect(
      followClaudeRelocation(conflicting, store),
    ).resolves.toBeUndefined();
  }
  expect(warn).toHaveBeenCalledTimes(2);
  const store = f.metadata.identities;
  await expect(
    followClaudeRelocation(f.ref(f.scope), store),
  ).resolves.toMatchObject({ sessionId: f.publicId });
  // The earlier folder can conflict again after the session returns there.
  expect(
    store.relocateNative(f.publicId, f.ref(f.scope), f.ref(f.alias)),
  ).toBeDefined();
  await expect(
    followClaudeRelocation(conflicting, store),
  ).resolves.toBeUndefined();
  expect(warn).toHaveBeenCalledTimes(3);
});

it.for([
  ["separate copy", "bound-transcript-present"],
  ["linked folder", "bound-transcript-present"],
  ["competing copy beside an alias", "transcript-copies-ambiguous"],
  ["competing linked folder beside an alias", "transcript-copies-ambiguous"],
  ["directory in place of the transcript", "transcript-not-a-regular-file"],
  ["linked transcript", "transcript-not-a-regular-file"],
  ["mismatched physical filename", "transcript-filename-mismatch"],
] as const)(
  "keeps the original binding for a %s",
  async ([scenario, reason], context) => {
    const f = await setup();
    let bound = f.alias;
    let expectedReason = reason;
    switch (scenario) {
      case "separate copy":
        bound = join(f.projects, "Other");
        await mkdir(bound);
        await writeFile(join(bound, f.filename), f.data);
        await writeFile(f.path, f.data);
        break;
      case "linked folder":
        bound = join(f.projects, "Link");
        await symlink(
          f.scope,
          bound,
          process.platform === "win32" ? "junction" : "dir",
        );
        await writeFile(f.path, f.data);
        break;
      case "competing copy beside an alias": {
        const other = join(f.projects, "Other");
        await mkdir(other);
        await writeFile(join(other, f.filename), f.data);
        await writeFile(f.path, f.data);
        break;
      }
      case "competing linked folder beside an alias":
        await symlink(
          f.scope,
          join(f.projects, "Link"),
          process.platform === "win32" ? "junction" : "dir",
        );
        await writeFile(f.path, f.data);
        break;
      case "directory in place of the transcript":
        await mkdir(f.path);
        break;
      case "linked transcript": {
        const source = join(f.root, "target.jsonl");
        await writeFile(source, f.data);
        try {
          await symlink(source, f.path, "file");
        } catch (error) {
          if (
            ["EPERM", "EACCES", "ENOTSUP", "ENOSYS"].includes(
              (error as NodeJS.ErrnoException).code ?? "",
            )
          ) {
            context.skip("File symlinks are unavailable");
            return;
          }
          throw error;
        }
        break;
      }
      case "mismatched physical filename":
        await writeFile(
          join(f.scope, `${f.nativeId.toUpperCase()}.jsonl`),
          f.data,
        );
        if (!(await realpath(f.path).catch(() => undefined)))
          expectedReason = "transcript-copies-ambiguous";
        break;
    }
    f.bind(bound);
    const warn = vi.spyOn(getLogger(), "warn").mockImplementation(() => {});
    const result = await projectCatalogIdentityResult([f.row], f.metadata);
    expect(result.rows).toEqual([]);
    expect(result.conflicts).toEqual([f.row]);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ reason: expectedReason }),
      expect.any(String),
    );
    expect(f.metadata.identities.lookupNative(f.ref(bound))?.sessionId).toBe(
      f.publicId,
    );
    expect(f.metadata.identities.lookupNative(f.ref(f.scope))).toBeUndefined();
    await expect(
      assertSoleClaudeTranscript(bound, f.nativeId),
    ).rejects.toThrow();
  },
);
