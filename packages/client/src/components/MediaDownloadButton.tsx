import { useCurrentSourceRuntime } from "../contexts/SourceRuntimeContext";
import { useLocalFileScope } from "../hooks/useLocalFileScope";
import { useI18n } from "../i18n";
import type { LocalMediaSource } from "../lib/localMediaSource";
import { mediaDownload } from "../lib/mediaDownload";
import { useSaveResourceDownload } from "./FileResourceActions";
import { DownloadIcon } from "./FileViewerActions";
import { IconButton } from "./ui/Button";

/** Saves the video or audio a media viewer is playing. */
export function MediaDownloadButton({
  path,
  mediaSource,
}: {
  path: string;
  mediaSource: LocalMediaSource | undefined;
}) {
  const { t } = useI18n();
  const { transport } = useCurrentSourceRuntime();
  const fileScope = useLocalFileScope();
  const save = useSaveResourceDownload();
  return (
    <IconButton
      onClick={() =>
        save(mediaDownload(path, mediaSource, transport, fileScope))
      }
      label={t("fileViewerDownload")}
    >
      <DownloadIcon />
    </IconButton>
  );
}
