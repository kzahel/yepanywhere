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
import { projectCatalogIdentityResult } from "../../src/sessions/catalog-identity.js";
import type { SessionCatalogRow } from "../../src/sessions/catalog-types.js";
import { assertSoleClaudeTranscript } from "../../src/sessions/claude-relocation.js";
import { listSessionListSummariesAcrossProviders } from "../../src/sessions/provider-resolution.js";
import { ClaudeSessionReader } from "../../src/sessions/reader.js";
import type { Project } from "../../src/supervisor/types.js";
import {
  closeTestDiscoveryDatabases,
  openTestDiscoveryDatabase,
} from "../utils/session-metadata-database.js";
import { SessionMetadataService } from "../../src/metadata/SessionMetadataService.js";

let scratch: string;
afterEach(async () => {
  vi.restoreAllMocks();
  closeTestDiscoveryDatabases();
  await rm(scratch, { recursive: true, force: true });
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
  const ref = (dir: string) => nativeSessionRef("claude", dir, nativeId);
  const bind = (dir: string) => {
    db.transaction(() => {
      metadata.identities.allocateWithinTransaction({
        sessionId: publicId,
        projectId,
        createdAt: now,
        provider: "claude-gateway",
      });
      metadata.identities.bindWithinTransaction(publicId, ref(dir));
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
  return {
    alias,
    bind,
    cwd,
    data,
    filename,
    metadata,
    nativeId,
    path,
    projectId,
    projects,
    publicId,
    ref,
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
      const project: Project = {
        id: f.projectId,
        name: "workspace",
        path: f.cwd,
        sessionDir: f.scope,
        provider: "claude",
        sessionCount: 1,
        lastActivity: null,
        activeOwnedCount: 0,
        activeExternalCount: 0,
      };
      const reader = new ClaudeSessionReader({ sessionDir: f.scope });
      expect(
        await listSessionListSummariesAcrossProviders(project, {
          readerFactory: () => reader,
          identities: f.metadata.identities,
        }),
      ).toEqual([expect.objectContaining(expected)]);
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

it.each([
  ["separate copy", "bound-transcript-present"],
  ["linked folder", "bound-transcript-present"],
  ["competing copy beside an alias", "transcript-copies-ambiguous"],
  ["directory in place of the transcript", "transcript-not-a-regular-file"],
  ["mismatched physical filename", undefined],
])("keeps the original binding for a %s", async (scenario, reason) => {
  const f = await setup();
  let bound = f.alias;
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
    case "directory in place of the transcript":
      await mkdir(f.path);
      break;
    case "mismatched physical filename":
      await writeFile(
        join(f.scope, f.filename.toUpperCase().replace(".JSONL", ".jsonl")),
        f.data,
      );
      break;
  }
  f.bind(bound);
  const warn = vi.spyOn(getLogger(), "warn").mockImplementation(() => {});
  const result = await projectCatalogIdentityResult([f.row], f.metadata);
  expect(result.rows).toEqual([]);
  expect(result.conflicts).toEqual([f.row]);
  if (reason)
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ reason }),
      expect.any(String),
    );
  expect(f.metadata.identities.lookupNative(f.ref(bound))?.sessionId).toBe(
    f.publicId,
  );
  expect(f.metadata.identities.lookupNative(f.ref(f.scope))).toBeUndefined();
  if (bound === f.alias)
    await expect(
      assertSoleClaudeTranscript(bound, f.nativeId),
    ).rejects.toThrow();
});
