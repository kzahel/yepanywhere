import { useCallback, useEffect, useRef, useState } from "react";
import {
  type FileOwnerProject,
  type FileOwnerResponse,
  SERVER_CAPABILITIES,
  serverHasCapability,
} from "@yep-anywhere/shared";
import type {
  ProjectAppInfo,
  ProjectFileLinks,
} from "@yep-anywhere/shared/project-service";
import { useCurrentSourceRuntime } from "../contexts/SourceRuntimeContext";
import { usePublicShareContext } from "../contexts/PublicShareContext";
import { useOptionalToastContext } from "../contexts/ToastContext";
import { useRetainedVersionInfo } from "./useVersion";
import { useI18n } from "../i18n";
import { writeClipboardText } from "../lib/clipboard";
import {
  preparePublicMarkdownCopy,
  renderPublicMarkdownCopy,
  type PublicMarkdownCopy,
} from "../lib/publicMarkdownCopy";
import { PublicMarkdownShareDialog } from "../components/PublicMarkdownShareDialog";
import type { SelectionActionSnapshot } from "./useSelectionActionCapture";

/** Owner lookups one selection may start, like the app metadata bound. */
const MAX_OWNER_LOOKUPS = 32;
const NO_OWNERS: ReadonlyMap<string, FileOwnerProject | null> = new Map();

/** Load link metadata at selection time; copying never awaits a service request. */
export function usePublicMarkdownCopy(
  snapshot: SelectionActionSnapshot | null,
) {
  const runtime = useCurrentSourceRuntime();
  const version = useRetainedVersionInfo(runtime.sourceKey);
  const publicShare = usePublicShareContext();
  const toast = useOptionalToastContext();
  const { t } = useI18n();
  const [share, setShare] = useState<{
    copy: PublicMarkdownCopy;
    apps: Map<string, ProjectFileLinks>;
    sourceKey: string;
  } | null>(null);
  const metadata = useRef<{
    runtime: typeof runtime;
    info: Map<string, ProjectAppInfo | null>;
    pending: Map<string, Promise<ProjectAppInfo | null>>;
  }>({ runtime, info: new Map(), pending: new Map() });
  const mounted = useRef(true);
  const starts = useRef(new Set<string>());
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const supported =
    publicShare === null &&
    serverHasCapability(version, SERVER_CAPABILITIES.projectService.name);
  const canResolveOwner =
    supported &&
    serverHasCapability(version, SERVER_CAPABILITIES.fileOwnerProject.name);
  const [ownership, setOwnership] = useState({ runtime, owners: NO_OWNERS });
  const owners = ownership.runtime === runtime ? ownership.owners : NO_OWNERS;
  const asked = useRef(new Set<string>());
  const prepare = useCallback(
    (selected: SelectionActionSnapshot) =>
      preparePublicMarkdownCopy(
        selected.snippets,
        [...runtime.summary.getSnapshot().projects.entities.values()],
        window.location.href,
        owners,
      ),
    [runtime, owners],
  );
  // Ask the server for paths no project spells. An answer that finds a project
  // re-prepares the selection, which then loads that project's app below.
  useEffect(() => {
    if (!snapshot || !canResolveOwner) {
      asked.current.clear();
      setOwnership((current) =>
        current.owners === NO_OWNERS ? current : { runtime, owners: NO_OWNERS },
      );
      return;
    }
    const viewing =
      snapshot.snippets.find((snippet) => snippet.sourceLocation?.projectId)
        ?.sourceLocation?.projectId ??
      runtime.summary.getSnapshot().projects.entities.keys().next().value;
    if (!viewing) return;
    for (const path of prepare(snapshot).unowned) {
      if (asked.current.size >= MAX_OWNER_LOOKUPS) break;
      if (asked.current.has(path)) continue;
      asked.current.add(path);
      void runtime.transport
        .fetch<FileOwnerResponse>(
          `/projects/${encodeURIComponent(viewing)}/file-owner?${new URLSearchParams({ path })}`,
          { signal: AbortSignal.timeout(5000) },
        )
        .then(
          ({ owner }) => {
            if (!mounted.current || !asked.current.has(path)) return;
            setOwnership((current) => ({
              runtime,
              owners: new Map(
                current.runtime === runtime ? current.owners : NO_OWNERS,
              ).set(path, owner),
            }));
          },
          // Without an answer the path stays as it was written.
          () => undefined,
        );
    }
  }, [canResolveOwner, prepare, runtime, snapshot]);
  useEffect(() => {
    if (!snapshot || !supported) {
      metadata.current = { runtime, info: new Map(), pending: new Map() };
      return;
    }
    if (metadata.current.runtime !== runtime)
      metadata.current = { runtime, info: new Map(), pending: new Map() };
    const cache = metadata.current;
    const copy = prepare(snapshot);
    for (const { file } of copy.references) {
      if (cache.info.has(file.projectId) || cache.info.size >= 32) continue;
      cache.info.set(file.projectId, null);
      const pending = runtime.transport
        .fetch<ProjectAppInfo>(
          `/projects/${encodeURIComponent(file.projectId)}/app`,
          { signal: AbortSignal.timeout(5000) },
        )
        .then(
          (info) => {
            cache.info.set(file.projectId, info);
            return info;
          },
          () => {
            cache.info.set(file.projectId, null);
            return null;
          },
        );
      cache.pending.set(file.projectId, pending);
    }
  }, [prepare, runtime, snapshot, supported]);

  const copyPublic = useCallback(
    (selected: SelectionActionSnapshot) => {
      const copy = prepare(selected);
      const apps = new Map<string, ProjectFileLinks>();
      const infos =
        metadata.current.runtime === runtime
          ? metadata.current.info
          : new Map<string, ProjectAppInfo | null>();
      if (supported)
        for (const [id, info] of infos)
          if (info?.fileLinks) apps.set(id, info.fileLinks);
      const result = renderPublicMarkdownCopy(copy, apps);
      const copied = writeClipboardText(result.markdown);
      void copied.then((ok) => {
        if (!mounted.current || metadata.current.runtime !== runtime) return;
        const mayCreate = publicShare === null;
        toast?.showToast(
          t(ok ? "publicMarkdownCopied" : "publicMarkdownCopyFailed", {
            count: result.unresolved.length,
          }),
          ok ? "info" : "error",
          ok && result.unresolved.length && mayCreate
            ? {
                label: t("publicMarkdownCreateLinks"),
                onClick: () =>
                  setShare({ copy, apps, sourceKey: runtime.sourceKey }),
              }
            : undefined,
        );
      });
      // Metadata and listener checks may finish after copying, never rewriting it.
      const cache = metadata.current;
      for (const projectId of new Set(
        copy.references.map(({ file }) => file.projectId),
      )) {
        const startKey = `${runtime.sourceKey}:${projectId}`;
        if (
          !supported ||
          cache.runtime !== runtime ||
          starts.current.has(startKey)
        )
          continue;
        starts.current.add(startKey);
        void (async () => {
          const info =
            infos.get(projectId) ?? (await cache.pending.get(projectId));
          if (
            !mounted.current ||
            metadata.current.runtime !== runtime ||
            !info?.fileLinks ||
            info.declaration?.where.kind !== "process" ||
            !(info.canStart ?? info.canExecute) ||
            info.mode === "live-preview"
          )
            return;
          await runtime.transport.fetch(
            `/projects/${encodeURIComponent(projectId)}/app/start`,
            {
              method: "POST",
              body: JSON.stringify({ mode: "app" }),
              signal: AbortSignal.timeout(125_000),
            },
          );
        })()
          .catch(() => {
            if (mounted.current && metadata.current.runtime === runtime)
              toast?.showToast(t("publicMarkdownStartFailed"), "error");
          })
          .finally(() => starts.current.delete(startKey));
      }
    },
    [prepare, publicShare, runtime, supported, t, toast],
  );
  const available = useCallback(
    (selected: SelectionActionSnapshot) =>
      publicShare === null && prepare(selected).references.length > 0,
    [prepare, publicShare],
  );
  return {
    available,
    copyPublic,
    shareDialog:
      share?.sourceKey === runtime.sourceKey ? (
        <PublicMarkdownShareDialog
          copy={share.copy}
          apps={share.apps}
          onClose={() => setShare(null)}
        />
      ) : null,
  };
}
