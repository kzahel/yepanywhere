import { readdir, realpath } from "node:fs/promises";
import { mapConcurrent } from "../../lib/mapConcurrent.js";
import { COPILOT_SESSIONS_DIR } from "../../projects/paths.js";
import type {
  NativeSessionCatalogAdapter,
  SessionCatalogAdapterScan,
  SessionCatalogRow,
  SessionCatalogRowKey,
  SessionCatalogScanContext,
} from "../catalog-types.js";
import {
  COPILOT_SESSION_DIRECTORY,
  locateCopilotTranscript,
  readCopilotTranscriptHead,
} from "../copilot-transcript.js";
import {
  CATALOG_READ_CONCURRENCY,
  NativeStorePaths,
} from "./native-store-paths.js";
import {
  buildCatalogRow,
  catalogFileVersion,
  isWithinScanMode,
} from "./row.js";

export class CopilotSessionCatalogAdapter
  implements NativeSessionCatalogAdapter
{
  readonly catalogFamily = "copilot" as const;
  private readonly paths: NativeStorePaths;

  constructor(
    readonly storeKey = COPILOT_SESSIONS_DIR,
    /** Set for a scan of only what these paths changed. */
    private readonly changedPaths?: ReadonlySet<string>,
  ) {
    this.paths = new NativeStorePaths(storeKey);
  }

  forChangedPaths(paths: ReadonlySet<string>): CopilotSessionCatalogAdapter {
    return new CopilotSessionCatalogAdapter(this.storeKey, paths);
  }

  async ownsPath(path: string): Promise<boolean> {
    return (await this.paths.locate(path)) !== undefined;
  }

  /** The sessions the paths belong to; none when the store itself changed. */
  private async changedIds(
    paths: ReadonlySet<string>,
  ): Promise<string[] | undefined> {
    const ids = new Set<string>();
    for (const path of paths) {
      const parts = await this.paths.locate(path);
      if (!parts) continue;
      const [id, file, extra] = parts;
      if (id === undefined) return undefined;
      if (
        COPILOT_SESSION_DIRECTORY.test(id) &&
        (file === undefined || (file === "events.jsonl" && !extra))
      )
        ids.add(id);
    }
    return [...ids];
  }

  async scan(
    context: SessionCatalogScanContext,
  ): Promise<SessionCatalogAdapterScan> {
    const scope = await realpath(this.storeKey).catch(() => undefined);
    if (!scope) return { sourceVersion: "absent", rows: [], metrics: {} };
    const changedIds =
      this.changedPaths && (await this.changedIds(this.changedPaths));
    const ids =
      changedIds ??
      (await readdir(scope, { withFileTypes: true }))
        .filter((dir) => dir.isDirectory())
        .map((dir) => dir.name);
    const read = await mapConcurrent(
      ids,
      CATALOG_READ_CONCURRENCY,
      (id) => this.readRow(context, scope, id),
      context.signal,
    );
    const rows: SessionCatalogRow[] = [];
    const removed: SessionCatalogRowKey[] = [];
    for (const [index, row] of read.entries()) {
      if (row === "outside-mode") continue;
      if (row) rows.push(row);
      else
        removed.push({
          catalogFamily: this.catalogFamily,
          storeKey: this.storeKey,
          sessionId: ids[index]!,
        });
    }
    return {
      sourceVersion: String(context.targetGeneration),
      rows,
      metrics: { rows: rows.length },
      ...(changedIds ? { partial: true, removed } : {}),
    };
  }

  private async readRow(
    context: SessionCatalogScanContext,
    scope: string,
    id: string,
  ): Promise<SessionCatalogRow | "outside-mode" | undefined> {
    const transcript = await locateCopilotTranscript(scope, id);
    if (!transcript) return undefined;
    if (!isWithinScanMode(context.mode, transcript.stats.mtimeMs))
      return "outside-mode";
    const head = await readCopilotTranscriptHead(transcript.path, id);
    if (!head) return undefined;
    return {
      ...buildCatalogRow({
        catalogFamily: this.catalogFamily,
        storeKey: this.storeKey,
        sessionId: id,
        projectPath: head.cwd,
        createdAtMs: head.createdAtMs,
        updatedAtMs: transcript.stats.mtimeMs,
        title: head.title,
        fidelity: "head",
        sourceVersion: catalogFileVersion(transcript.stats),
        location: { kind: "file", path: transcript.path },
      }),
      nativeStorageScope: scope,
    };
  }
}
