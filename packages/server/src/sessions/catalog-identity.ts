import { realpath } from "node:fs/promises";
import {
  isYaSessionId,
  nativeSessionFamily,
  nativeSessionRef,
  parseNativeSessionId,
  fromUrlProjectId,
  type NativeSessionRef,
} from "@yep-anywhere/shared";
import { encodeProjectId, getProjectIdentityKey } from "../projects/paths.js";
import { worktreeIdentityKey } from "../projects/project-worktree-links.js";
import type { SessionMetadataService } from "../metadata/SessionMetadataService.js";
import type {
  CataloguedTranscript,
  DiscoveredSessionIdentity,
  SessionIdentity,
  SessionIdentityStore,
} from "./SessionIdentityStore.js";
import { SessionIdentityConflict } from "./SessionIdentityStore.js";
import {
  claudeBindingLeft,
  followClaudeRelocation,
  reportWithheldObservation,
} from "./claude-relocation.js";
import type { SessionCatalogRow } from "./catalog-types.js";

/** Compact native rows name their actual store; absent scope is not ambient. */
export function nativeCatalogSessionRef(row: Readonly<SessionCatalogRow>) {
  return row.nativeStorageScope
    ? nativeSessionRef(
        row.catalogFamily,
        row.nativeStorageScope,
        parseNativeSessionId(row.sessionId),
      )
    : undefined;
}

/**
 * The public id each published row object is bound to, per identity store.
 * A binding's public id never changes (a followed Claude move changes only
 * its folder), so a bound row needs no second lookup.
 */
const boundSessionIds = new WeakMap<
  object,
  WeakMap<Readonly<SessionCatalogRow>, string>
>();

/** Metadata belongs to the public resource, never an unrelated native spelling. */
export function metadataForNativeCatalogRow(
  row: Readonly<SessionCatalogRow>,
  metadata?: SessionMetadataService,
) {
  if (!metadata) return undefined;
  let known = boundSessionIds.get(metadata.identities);
  if (!known) {
    known = new WeakMap();
    boundSessionIds.set(metadata.identities, known);
  }
  const boundId = known.get(row);
  if (boundId !== undefined) return metadata.getMetadata(boundId);
  const native = nativeCatalogSessionRef(row);
  const bound = native && metadata.identities.lookupNative(native);
  if (bound) known.set(row, bound.sessionId);
  if (
    !bound &&
    (native
      ? !metadata.identities.canDiscoverNative(native)
      : metadata.identities.hasPendingNativeFamily(row.catalogFamily))
  )
    return undefined;
  if (bound) return metadata.getMetadata(bound.sessionId);
  // A public claim without this native binding is a different resource (or
  // an unbound one). Do not import its archive/provider facts into this row.
  if (
    isYaSessionId(row.sessionId) &&
    metadata.identities.resolveYa(row.sessionId)
  )
    return undefined;
  return metadata.getMetadata(row.sessionId);
}

export type ProjectedCatalogRow = Readonly<
  SessionCatalogRow & {
    nativeSessionId: string;
    /** The session's own folder, when `projectId` is the project owning it. */
    worktreePath?: string;
  }
>;

/**
 * Rows already bound to a consistent identity, per identity store and per
 * published row object. A binding's public id, launch variant and saved
 * project never change and it is never removed, and the catalog reuses a
 * row's object while the row is unchanged, so such a row projects the same
 * way for as long as its object lives. Rows without a
 * native scope, unbound rows (adopted ones are kept from their next read),
 * rows whose binding conflicts and rows reconciled through filesystem paths
 * are projected on every read.
 */
const boundProjections = new WeakMap<
  object,
  WeakMap<Readonly<SessionCatalogRow>, ProjectedCatalogRow>
>();

/** Physical catalogue facts remain native; every public consumer projects here. */
export async function projectCatalogIdentities(
  nativeRows: readonly Readonly<SessionCatalogRow>[],
  metadata?: SessionMetadataService,
  signal?: AbortSignal,
): Promise<ProjectedCatalogRow[]> {
  return (await projectCatalogIdentityResult(nativeRows, metadata, signal))
    .rows;
}

export interface CatalogIdentityProjection {
  rows: ProjectedCatalogRow[];
  /** Request-owned native evidence, never exposed as public session metadata. */
  conflicts: Readonly<SessionCatalogRow>[];
}

const CATALOG_IDENTITY_CONFLICT_MESSAGE =
  "Some sessions could not be matched to their saved project folders. Other sessions are still available.";

/** Existing catalogue uncertainty/error fields also describe withheld rows. */
export function catalogWithIdentityConflicts<T extends { complete: boolean }>(
  catalog: T,
  hasConflicts: boolean,
): T & { refreshError?: string } {
  return hasConflicts
    ? {
        ...catalog,
        complete: false,
        refreshError: CATALOG_IDENTITY_CONFLICT_MESSAGE,
      }
    : catalog;
}

/** One catalog read's working state; every step below edits it in place. */
interface ProjectionRun {
  nativeRows: readonly Readonly<SessionCatalogRow>[];
  /** Public rows, by native position. */
  rows: ProjectedCatalogRow[];
  /** Positions withheld from the result. */
  excluded: Set<number>;
  conflicts: Readonly<SessionCatalogRow>[];
  identities: SessionIdentityStore;
  cached: WeakMap<Readonly<SessionCatalogRow>, ProjectedCatalogRow>;
  signal?: AbortSignal;
}

interface ScopedPosition {
  position: number;
  native: NativeSessionRef;
}

interface AdoptionCandidate extends ScopedPosition {
  discovered: DiscoveredSessionIdentity;
}

function projectionCache(identities: SessionIdentityStore) {
  let cached = boundProjections.get(identities);
  if (!cached) {
    cached = new WeakMap();
    boundProjections.set(identities, cached);
  }
  return cached;
}

/** Whether a followed Claude move left this row's folder behind. */
function rowLeftBehind(
  identities: SessionIdentityStore,
  row: Readonly<SessionCatalogRow>,
): boolean {
  return (
    row.catalogFamily === "claude" &&
    !!row.nativeStorageScope &&
    claudeBindingLeft(identities, row.nativeStorageScope, row.sessionId)
  );
}

function projectRow(
  { rows }: ProjectionRun,
  position: number,
  identity: SessionIdentity,
): ProjectedCatalogRow {
  const projectPath = fromUrlProjectId(identity.projectId);
  const projected = {
    ...rows[position]!,
    sessionId: identity.sessionId,
    provider: identity.provider,
    projectId: identity.projectId,
    projectPath,
    projectIdentityKey: getProjectIdentityKey(projectPath),
  };
  rows[position] = projected;
  return projected;
}

/**
 * The rows whose store is named and which no kept projection answers. A row
 * without a store is withheld while its family has launches still to bind.
 */
function unprojectedScopedRows({
  nativeRows,
  excluded,
  identities,
  cached,
}: ProjectionRun): ScopedPosition[] {
  const pendingFamilies = new Map<string, boolean>();
  const scoped: ScopedPosition[] = [];
  for (const [position, row] of nativeRows.entries()) {
    if (cached.has(row)) continue;
    const native = nativeCatalogSessionRef(row);
    if (native) {
      scoped.push({ position, native });
      continue;
    }
    let pending = pendingFamilies.get(row.catalogFamily);
    if (pending === undefined) {
      pending = identities.hasPendingNativeFamily(row.catalogFamily);
      pendingFamilies.set(row.catalogFamily, pending);
    }
    if (pending) excluded.add(position);
  }
  return scoped;
}

/** Resolves each folder at most once per catalog read. */
function physicalProjectReader() {
  const physicalProjects = new Map<string, Promise<string | undefined>>();
  return (path: string) => {
    let physical = physicalProjects.get(path);
    if (!physical) {
      physical = realpath(path).catch(() => undefined);
      physicalProjects.set(path, physical);
    }
    return physical;
  };
}

/**
 * A session `agy` ran from its own terminal UI in a linked directory
 * was once adopted under the link's spelling. Nobody chose that
 * project, and the catalog now files the row under the folder, so the
 * identity follows once: afterwards its project is a folder, which
 * names nothing else, and a later retarget of the link moves nothing.
 */
function adoptedUnderAnotherSpelling(
  row: Readonly<SessionCatalogRow>,
  native: NativeSessionRef,
  saved: SessionIdentity | undefined,
): saved is SessionIdentity {
  return (
    row.catalogFamily === "antigravity" &&
    saved !== undefined &&
    saved.projectId !== row.projectId &&
    saved.sessionId === String(native.id)
  );
}

/** Whether `link` resolves to the folder the row is filed under. */
function linkNamesRowProject(
  link: string,
  names: string | undefined,
  row: Readonly<SessionCatalogRow>,
): boolean {
  return (
    names !== undefined &&
    getProjectIdentityKey(names) !== getProjectIdentityKey(link) &&
    getProjectIdentityKey(names) === row.projectIdentityKey
  );
}

/**
 * Claude records the folder its process ran in, which is not the saved
 * project when that was selected through a link (or /tmp on macOS).
 * The binding names this exact transcript directory and id, so the row
 * is the saved session whatever the link names today: a retargeted or
 * missing link is not a second claim on it. The observed folder never
 * re-homes the session (the discovered Antigravity case above aside);
 * only the saved project is published.
 * Antigravity likewise records the spelling its process was given, so
 * a session saved under the resolved folder is observed under the link.
 */
function publishesSavedProject(
  row: Readonly<SessionCatalogRow>,
  bound: SessionIdentity | undefined,
): bound is SessionIdentity {
  return (
    (row.catalogFamily === "claude" || row.catalogFamily === "antigravity") &&
    bound !== undefined &&
    bound.projectId !== row.projectId
  );
}

/**
 * The OpenCode directory a differently filed binding must match before its
 * saved project is published, or undefined when there is nothing to compare.
 */
function openCodeDirectoryKey(
  row: Readonly<SessionCatalogRow>,
  bound: SessionIdentity,
): string | undefined {
  return row.catalogFamily === "opencode" &&
    bound.projectId !== row.projectId &&
    row.nativeDirectoryProjectId
    ? getProjectIdentityKey(fromUrlProjectId(row.nativeDirectoryProjectId))
    : undefined;
}

/**
 * Project every scoped row its binding answers for and return the rest for
 * adoption, or undefined when the read was aborted. Only a row that needs a
 * folder resolved awaits, so an ordinary catalog is settled in one turn.
 */
async function projectBoundRows(
  projection: ProjectionRun,
  scoped: readonly ScopedPosition[],
): Promise<AdoptionCandidate[] | undefined> {
  const { nativeRows, identities, cached, signal } = projection;
  const boundIdentities = identities.lookupNativeBatch(
    scoped.map(({ native }) => native),
  );
  const physicalProject = physicalProjectReader();
  const candidates: AdoptionCandidate[] = [];
  // After an await, a binding may have landed since the batch read; later
  // rows read their own, as each row did before batching.
  let yielded = false;
  for (const [index, { position, native }] of scoped.entries()) {
    if (signal?.aborted) return undefined;
    const row = nativeRows[position]!;
    let bound = yielded
      ? identities.lookupNative(native)
      : boundIdentities[index];
    if (adoptedUnderAnotherSpelling(row, native, bound)) {
      const link = fromUrlProjectId(bound.projectId);
      yielded = true;
      const names = await physicalProject(link);
      if (signal?.aborted) return undefined;
      if (linkNamesRowProject(link, names, row))
        bound =
          identities.rehomeDiscovered(bound, row.projectId) ??
          identities.lookupNative(native);
    }
    const savedBoundProject = publishesSavedProject(row, bound);
    let projectId = savedBoundProject ? bound!.projectId : row.projectId;
    const directoryKey = bound && openCodeDirectoryKey(row, bound);
    if (bound && directoryKey !== undefined) {
      const original = fromUrlProjectId(bound.projectId);
      let matches = getProjectIdentityKey(original) === directoryKey;
      if (!matches) {
        yielded = true;
        matches =
          getProjectIdentityKey(
            (await physicalProject(original)) ?? original,
          ) === directoryKey;
        if (signal?.aborted) return undefined;
      }
      if (matches) projectId = bound.projectId;
    }
    const provider = row.provider ?? row.catalogFamily;
    // Bindings are permanent, so a consistent one needs no adoption. A
    // conflicting one still goes through adoption, which rejects it.
    if (
      bound &&
      bound.projectId === projectId &&
      nativeSessionFamily(provider) === native.family
    ) {
      const projected = projectRow(projection, position, bound);
      // OpenCode overrides depend on the filesystem; they are not kept.
      if (projectId === row.projectId || savedBoundProject)
        cached.set(row, Object.freeze(projected));
      continue;
    }
    candidates.push({
      position,
      native,
      discovered: {
        native,
        provider,
        projectId,
        createdAt: row.createdAt ?? row.updatedAt,
      },
    });
  }
  return candidates;
}

/**
 * Only adoption candidates need legacy metadata. Bound identities never
 * acquire cold metadata merely to repeat their existing projection.
 */
async function attachLegacyProviders(
  candidates: readonly AdoptionCandidate[],
  metadata: SessionMetadataService,
  signal: AbortSignal | undefined,
): Promise<void> {
  for (let offset = 0; offset < candidates.length; offset += 256) {
    if (signal?.aborted) return;
    const chunk = candidates.slice(offset, offset + 256);
    const batch = metadata.getMetadataBatch?.(
      chunk.map(({ native }) => String(native.id)),
    );
    for (const { native, discovered } of chunk) {
      const id = String(native.id);
      discovered.legacyProvider = batch?.has(id)
        ? batch.get(id)?.provider
        : metadata.getMetadata(id)?.provider;
    }
    if (offset + 256 < candidates.length)
      await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

/**
 * Withhold candidates whose id also names a catalogued transcript in a folder
 * listed with theirs, by any provider. A read may cover only one of the two,
 * and binding that one would settle which is meant by the order of reads.
 */
function withoutNamesakesBeside(
  { nativeRows, excluded, conflicts, identities }: ProjectionRun,
  candidates: readonly AdoptionCandidate[],
  links: SessionMetadataService["worktreeLinks"] | undefined,
): readonly AdoptionCandidate[] {
  if (!links || links.list().length === 0) return candidates;
  const beside = new Map<string, ReadonlySet<string>>();
  const foldersBeside = ({ projectId }: DiscoveredSessionIdentity) => {
    let folders = beside.get(projectId);
    if (!folders) {
      folders = new Set(
        links.foldersBeside(projectId).map((path) => worktreeIdentityKey(path)),
      );
      beside.set(projectId, folders);
    }
    return folders;
  };
  const folded = candidates.filter(
    ({ discovered }) => foldersBeside(discovered).size > 0,
  );
  const namesakes = new Map<string, CataloguedTranscript[]>();
  for (const found of identities.cataloguedTranscripts(
    folded.map(({ native }) => native.id),
  )) {
    const others = namesakes.get(found.id);
    if (others) others.push(found);
    else namesakes.set(found.id, [found]);
  }
  const shared = new Set(
    folded.filter(
      ({ native, discovered }) =>
        // A bound Claude session's transcript may just have been moved.
        identities.lookupViewerNative(native.family, native.id).length === 0 &&
        namesakes
          .get(native.id)
          ?.some(
            ({ family, storageScope, projectPath }) =>
              (family !== native.family ||
                storageScope !== native.storageScope) &&
              foldersBeside(discovered).has(worktreeIdentityKey(projectPath)),
          ),
    ),
  );
  for (const { position, native } of shared) {
    conflicts.push(nativeRows[position]!);
    excluded.add(position);
    reportWithheldObservation(
      identities,
      native,
      "transcript-copies-ambiguous",
      [],
    );
  }
  return candidates.filter((candidate) => !shared.has(candidate));
}

/**
 * Bind the candidates in one transaction and return the conflicting ones,
 * which need filesystem proof before a Claude rebind.
 */
function adoptCandidates(
  projection: ProjectionRun,
  candidates: readonly AdoptionCandidate[],
): ScopedPosition[] {
  const relocations: ScopedPosition[] = [];
  const observed = projection.identities.observeDiscoveredBatch(
    candidates.map(({ discovered }) => discovered),
  );
  for (const [index, identity] of observed.entries()) {
    const candidate = candidates[index]!;
    if (identity instanceof SessionIdentityConflict)
      relocations.push(candidate);
    else if (identity) projectRow(projection, candidate.position, identity);
    else projection.excluded.add(candidate.position);
  }
  return relocations;
}

/**
 * Follow proven Claude moves; withhold the rest as conflicts. False when the
 * read was aborted on the way.
 */
async function followRelocations(
  projection: ProjectionRun,
  relocations: readonly ScopedPosition[],
): Promise<boolean> {
  const { nativeRows, excluded, conflicts, identities, cached, signal } =
    projection;
  for (const { position, native } of relocations) {
    const row = nativeRows[position]!;
    const moved = await followClaudeRelocation(
      native,
      identities,
      signal,
      row.provider ?? row.catalogFamily,
    );
    if (signal?.aborted) return false;
    if (moved) projectRow(projection, position, moved);
    else {
      conflicts.push(row);
      excluded.add(position);
    }
  }
  if (relocations.length === 0) return true;
  // A row of the folder a move just left, projected earlier in this read.
  for (const [position, row] of nativeRows.entries())
    if (rowLeftBehind(identities, row)) {
      cached.delete(row);
      excluded.add(position);
    }
  return true;
}

/**
 * Files rows of a worktree under the project it belongs to. Applied after
 * identities are settled, and never cached with them: a binding is permanent
 * and names the folder a transcript is read from, while a link can change.
 */
function fileWorktreeRows(
  rows: ProjectedCatalogRow[],
  links: SessionMetadataService["worktreeLinks"] | undefined,
): ProjectedCatalogRow[] {
  if (!links || links.list().length === 0) return rows;
  const folders = new Map<string, ReturnType<typeof links.linkOf>>();
  return rows.map((row) => {
    const folder = row.projectPath;
    if (!folders.has(folder)) folders.set(folder, links.linkOf(folder));
    const link = folders.get(folder);
    return link
      ? {
          ...row,
          projectId: link.ownerProjectId,
          projectPath: link.ownerPath,
          projectIdentityKey: getProjectIdentityKey(link.ownerPath),
          worktreePath: folder,
        }
      : row;
  });
}

/**
 * A projected row naming the folder its transcript is filed in, for readers
 * that open the transcript rather than list the session.
 */
export function inOwnFolder(row: ProjectedCatalogRow): ProjectedCatalogRow {
  const { worktreePath, ...native } = row;
  return worktreePath
    ? {
        ...native,
        projectId: encodeProjectId(worktreePath),
        projectPath: worktreePath,
        projectIdentityKey: getProjectIdentityKey(worktreePath),
      }
    : row;
}

export async function projectCatalogIdentityResult(
  nativeRows: readonly Readonly<SessionCatalogRow>[],
  metadata?: SessionMetadataService,
  signal?: AbortSignal,
): Promise<CatalogIdentityProjection> {
  const conflicts: Readonly<SessionCatalogRow>[] = [];
  if (signal?.aborted) return { rows: [], conflicts };
  const identities = metadata?.identities;
  if (!identities)
    return {
      rows: nativeRows.map((row) => ({
        ...row,
        nativeSessionId: row.sessionId,
      })),
      conflicts,
    };
  const cached = projectionCache(identities);
  // A followed Claude move leaves earlier projections of the old folder.
  for (const row of nativeRows)
    if (rowLeftBehind(identities, row)) cached.delete(row);
  // Retained catalogue rows and physical locations stay native. This is the
  // public projection boundary: one indexed read per provider store finds
  // existing bindings, and only rows without one enter the publication's
  // single adoption transaction.
  const projection: ProjectionRun = {
    nativeRows,
    rows: nativeRows.map(
      (row): ProjectedCatalogRow =>
        cached.get(row) ?? { ...row, nativeSessionId: row.sessionId },
    ),
    excluded: new Set(),
    conflicts,
    identities,
    cached,
    signal,
  };
  const candidates = await projectBoundRows(
    projection,
    unprojectedScopedRows(projection),
  );
  if (!candidates) return { rows: [], conflicts };
  await attachLegacyProviders(candidates, metadata, signal);
  if (signal?.aborted) return { rows: [], conflicts };
  const relocations = adoptCandidates(
    projection,
    withoutNamesakesBeside(projection, candidates, metadata.worktreeLinks),
  );
  if (!(await followRelocations(projection, relocations)))
    return { rows: [], conflicts };
  return {
    rows: fileWorktreeRows(
      projection.rows.filter((_, index) => !projection.excluded.has(index)),
      metadata.worktreeLinks,
    ),
    conflicts,
  };
}
