import type { FileContentResponse } from "@yep-anywhere/shared";
import { useCallback, useState } from "react";
import type { useI18n } from "../i18n";
import type { FileViewerSource } from "../lib/fileViewerTypes";

/** A file viewer's reload button and the disk check behind its tooltip. */
export function useFileViewerReload({
  source,
  projectId,
  filePath,
  fileData,
  t,
}: {
  source: FileViewerSource;
  projectId: string;
  filePath: string;
  fileData: FileContentResponse | null;
  t: ReturnType<typeof useI18n>["t"];
}) {
  // The viewer deliberately does not watch the file; reloading is a reader's
  // explicit act. A running interactive frame remounts on the same grant so
  // its document is fetched again from disk.
  const [frameReloadKey, setFrameReloadKey] = useState(0);
  // Reload runs through the load effect, so a response for a file the viewer
  // has since left is cancelled like any other superseded load.
  const [reloadRequest, setReloadRequest] = useState(0);
  // Hovering the reload button probes the file's metadata and says whether
  // the loaded copy is behind the disk; absent times (older servers) say
  // nothing rather than guessing.
  const [freshness, setFreshness] = useState<
    { loadedAt: number; state: "fresh" } | { state: "stale"; at: number } | null
  >(null);
  // The reload button's tooltip reports freshness; its name stays the action.
  const reloadTooltip =
    freshness?.state === "stale"
      ? t("fileViewerReloadStale" as never, {
          time: new Date(freshness.at).toLocaleTimeString(),
        })
      : freshness?.state === "fresh"
        ? t("fileViewerReloadFresh" as never)
        : t("fileViewerReload" as never);
  const checkFreshness = useCallback(() => {
    const loaded = fileData?.metadata.modifiedAt;
    if (!source.statFile || loaded === undefined) return;
    void source
      .statFile(projectId, filePath)
      .then((current) => {
        const at = current.metadata.modifiedAt;
        if (at === undefined) return;
        setFreshness(
          at !== loaded || current.metadata.size !== fileData?.metadata.size
            ? { state: "stale", at }
            : { state: "fresh", loadedAt: loaded },
        );
      })
      .catch(() => setFreshness(null));
  }, [source, projectId, filePath, fileData]);
  const reloadFromDisk = useCallback(() => {
    setFreshness(null);
    setFrameReloadKey((value) => value + 1);
    setReloadRequest((value) => value + 1);
  }, []);

  return {
    frameReloadKey,
    reloadRequest,
    freshness,
    reloadTooltip,
    checkFreshness,
    reloadFromDisk,
  };
}
