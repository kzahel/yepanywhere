import type { ArtifactFile } from "@yep-anywhere/shared";
import { type RefObject, useEffect, useRef, useState } from "react";
import { fetchArtifactFiles } from "../api/artifactFiles";
import { usePublicFileSharesCreatable } from "../hooks/usePublicFileSharesCreatable";
import { useI18n } from "../i18n";
import { writeClipboardTextLater } from "../lib/clipboard";
import { reuseOrCreatePublicFileShareUrl } from "../lib/publicFileShareLink";
import { getPathBasename } from "../lib/text";
import styles from "./ArtifactFilesPopover.module.css";
import { FilePathLink } from "./FilePathLink";
import { Badge } from "./ui/Badge";
import { Button } from "./ui/Button";
import { Field, TextInput } from "./ui/Field";
import { Popover } from "./ui/Popover";

/** An artifact's page and sources, each a file viewer link to share or open. */
export function ArtifactFilesPopover({
  anchorRef,
  artifactUrl,
  opensInNewTab,
  onClose,
}: {
  anchorRef: RefObject<HTMLButtonElement | null>;
  artifactUrl: string;
  opensInNewTab: boolean;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const shareable = usePublicFileSharesCreatable();
  const surfaceRef = useRef<HTMLDivElement>(null);
  const [files, setFiles] = useState<ArtifactFile[] | "failed" | null>(null);
  useEffect(() => {
    let current = true;
    fetchArtifactFiles(artifactUrl).then(
      (response) => current && setFiles(response.files),
      () => current && setFiles("failed"),
    );
    return () => {
      current = false;
    };
  }, [artifactUrl]);
  useEffect(() => surfaceRef.current?.focus({ preventScroll: true }), []);
  // A press inside the artifact's frame never reaches this document; the
  // window losing focus to it is the only sign.
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    const onBlur = () => {
      if (document.activeElement instanceof HTMLIFrameElement)
        onCloseRef.current();
    };
    window.addEventListener("blur", onBlur);
    return () => window.removeEventListener("blur", onBlur);
  }, []);
  return (
    <Popover
      open
      ref={surfaceRef}
      role="dialog"
      tabIndex={-1}
      surface="card"
      placement="bottom-end"
      anchorRef={anchorRef}
      className={styles.popover}
      aria-label={t("artifactFiles")}
      onClose={onClose}
    >
      {files === null ? (
        <p className={styles.note} role="status">
          {t("artifactFilesLoading")}
        </p>
      ) : files === "failed" ? (
        <p className={styles.note} role="alert">
          {t("artifactFilesFailed")}
        </p>
      ) : (
        <>
          <ul className={styles.rows}>
            {files.map((file) => (
              <ArtifactFileRow
                key={file.path}
                file={file}
                shareable={shareable}
                opensInNewTab={opensInNewTab}
              />
            ))}
          </ul>
          {files.length === 1 && (
            <p className={styles.note}>{t("artifactFilesNoSource")}</p>
          )}
          {shareable && files.some((file) => file.owner) && (
            <p className={styles.note}>{t("artifactFilesPublicNote")}</p>
          )}
        </>
      )}
    </Popover>
  );
}

type CopyState =
  | { state: "idle" | "working" | "copied" }
  | { state: "manual"; url: string }
  | { state: "failed"; message: string };

function ArtifactFileRow({
  file: { owner, path, role },
  shareable,
  opensInNewTab,
}: {
  file: ArtifactFile;
  shareable: boolean;
  opensInNewTab: boolean;
}) {
  const { t } = useI18n();
  const [copy, setCopy] = useState<CopyState>({ state: "idle" });
  // The page is on screen running, so its public link opens it running too.
  const form = role === "page" ? "play" : "view";
  const copyPublicLink = async () => {
    if (!owner) return;
    setCopy({ state: "working" });
    const link = reuseOrCreatePublicFileShareUrl(
      owner.projectId,
      owner.relativePath,
      form,
    );
    const copied = writeClipboardTextLater(link);
    try {
      const url = await link;
      setCopy((await copied) ? { state: "copied" } : { state: "manual", url });
    } catch (error) {
      setCopy({
        state: "failed",
        message:
          error instanceof Error
            ? error.message
            : t("publicFileShareCreateFailed"),
      });
    }
  };
  return (
    <li className={styles.row}>
      <div className={styles.file}>
        <span className={styles.name}>
          {owner ? (
            <FilePathLink
              projectId={owner.projectId}
              filePath={owner.relativePath}
              publicLinkForm={form}
              opensInNewTab={opensInNewTab}
              showCopyButton={false}
              showVersionControlLinks={false}
            />
          ) : (
            getPathBasename(path)
          )}
          <Badge size="small">
            {t(role === "page" ? "artifactFilesPage" : "artifactFilesSource")}
          </Badge>
        </span>
        <span className={styles.path}>{owner?.relativePath ?? path}</span>
      </div>
      {owner && shareable && (
        <Button
          size="small"
          busy={copy.state === "working"}
          onClick={() => void copyPublicLink()}
        >
          {t(
            copy.state === "copied"
              ? "fileViewerCopied"
              : "artifactFilesCopyPublicLink",
          )}
        </Button>
      )}
      {!owner && (
        <p className={styles.note}>{t("artifactFilesOutsideProject")}</p>
      )}
      {copy.state === "manual" && (
        <Field className={styles.detail} label={t("publicFileShareManualCopy")}>
          <TextInput
            mono
            readOnly
            value={copy.url}
            onFocus={(event) => event.currentTarget.select()}
          />
        </Field>
      )}
      {copy.state === "failed" && (
        <p className={styles.note} role="alert">
          {copy.message}
        </p>
      )}
    </li>
  );
}
