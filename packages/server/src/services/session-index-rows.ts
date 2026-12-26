import { truncateSessionTitle } from "@yep-anywhere/shared";
import type { SessionMetadata } from "../metadata/SessionMetadataService.js";
import { folderProjectId } from "../metadata/session-working-project.js";
import { isDetachedProjectPath } from "../projects/paths.js";
import type { ProjectedCatalogRow } from "../sessions/catalog-identity.js";
import type { SessionCatalogRow } from "../sessions/catalog-types.js";
import {
  apiTimestamp,
  type SessionApiIndexRow,
} from "./session-api-collection.js";
import type {
  CollectionSource,
  SessionCollectionSql,
} from "./session-collection-sql.js";

/** The sources of one public session, as the index stores them. */
export type IndexedSources = ReturnType<SessionCollectionSql["sourcesFor"]>;

/**
 * 2 is a withheld identity conflict; 1 is ordinary revalidation. A Claude or
 * OpenCode row filed under a saved folder other than its own is checked again
 * because the folder that justifies it can be moved without a catalog change.
 */
function sourceInstability(
  row: Readonly<SessionCatalogRow>,
  publicRow: ProjectedCatalogRow | undefined,
  conflict: boolean,
  hasMetadata: boolean,
): number {
  if (conflict) return 2;
  if (!hasMetadata) return 0;
  return Number(
    !row.nativeStorageScope ||
      !publicRow ||
      ((row.catalogFamily === "claude" || row.catalogFamily === "opencode") &&
        folderProjectId(publicRow) !== row.projectId),
  );
}

/** The index source for a native row and the public row it projects to. */
export function collectionSource(
  key: string,
  ordinal: number,
  row: Readonly<SessionCatalogRow>,
  publicRow: ProjectedCatalogRow | undefined,
  identity: { conflict: boolean; hasMetadata: boolean },
): CollectionSource {
  const unstable = sourceInstability(
    row,
    publicRow,
    identity.conflict,
    identity.hasMetadata,
  );
  if (!publicRow)
    return {
      key,
      public_id: null,
      recent_title_json: null,
      card_provider: null,
      project_id: null,
      project_path: null,
      ordinal,
      unstable,
      folder_project_id: null,
    };
  const { title } = publicRow;
  return {
    key,
    public_id: publicRow.sessionId,
    recent_title_json:
      title === undefined
        ? null
        : JSON.stringify(title === null ? null : truncateSessionTitle(title)),
    card_provider: publicRow.provider ?? publicRow.catalogFamily,
    project_id: publicRow.projectId ?? null,
    project_path: publicRow.projectPath ?? null,
    ordinal,
    unstable,
    folder_project_id: folderProjectId(publicRow),
  };
}

/**
 * Whether one public id names transcripts of more than one folder. No
 * collection shows such a session, because no request could open the one meant.
 */
export function spansProjects(sources: IndexedSources): boolean {
  return sources.some(
    (other) => other.folder_project_id !== sources[0]?.folder_project_id,
  );
}

/**
 * V0 omits detached rows and chooses the last same-project source in catalog
 * order. The browser projection chooses the first.
 */
export function selectApiSource(
  sources: IndexedSources,
): IndexedSources[number] | undefined {
  return sources
    .filter(
      (candidate) =>
        candidate.project_path !== null &&
        !isDetachedProjectPath(JSON.parse(candidate.project_path)),
    )
    .at(-1);
}

/** The v0 row of a public session; undefined when v0 does not list it. */
export function sessionApiIndexRow(
  id: string,
  sources: IndexedSources,
  projectedByKey: ReadonlyMap<string, ProjectedCatalogRow>,
  stored: SessionMetadata | undefined,
  workingProjectId = stored?.workingProjectId,
): SessionApiIndexRow | undefined {
  if (spansProjects(sources))
    return {
      id,
      project_id: null,
      native_key: null,
      creator: null,
      updated_ms: 0,
      labels_json: null,
    };
  const selected = selectApiSource(sources);
  const row = selected && projectedByKey.get(selected.key);
  if (row?.sessionId !== id) return undefined;
  return {
    id,
    project_id: workingProjectId ?? row.projectId,
    native_key: selected!.key,
    creator: stored?.createdByUser ?? null,
    updated_ms: apiTimestamp(row.updatedAt),
    labels_json: stored?.labels?.length ? JSON.stringify(stored.labels) : null,
  };
}
