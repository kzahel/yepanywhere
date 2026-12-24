import { SERVER_CAPABILITIES, serverHasCapability } from "@yep-anywhere/shared";
import { useRef, useState } from "react";
import { usePublicShareContext } from "../contexts/PublicShareContext";
import { useCurrentSourceRuntime } from "../contexts/SourceRuntimeContext";
import { useCanUseBearerGrants } from "../hooks/useActingPrincipal";
import { useRetainedVersionInfo } from "../hooks/useVersion";
import { useI18n } from "../i18n";
import { ArtifactFilesPopover } from "./ArtifactFilesPopover";
import { IconButton } from "./ui/Button";

/**
 * The artifact viewer's Files control: the page on screen and the sources it
 * was built from, each as a file viewer link with a public link to copy. The
 * lookup waits for the first open, so showing an artifact costs nothing more.
 */
export function ArtifactFilesAction({
  artifactUrl,
  opensInNewTab,
}: {
  artifactUrl: string;
  /** File links open a new tab rather than the session's viewer. */
  opensInNewTab: boolean;
}) {
  const { t } = useI18n();
  const share = usePublicShareContext();
  const version = useRetainedVersionInfo(useCurrentSourceRuntime().sourceKey);
  const permitted = useCanUseBearerGrants();
  const anchorRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  if (
    share !== null ||
    !permitted ||
    !serverHasCapability(version, SERVER_CAPABILITIES.artifactFiles)
  )
    return null;
  return (
    <>
      <IconButton
        ref={anchorRef}
        label={t("artifactFiles")}
        aria-haspopup="dialog"
        aria-expanded={open}
        data-selected={open}
        onClick={() => setOpen((value) => !value)}
        onContextMenu={(event) => {
          event.preventDefault();
          setOpen(true);
        }}
      >
        <ShareIcon />
      </IconButton>
      {open && (
        <ArtifactFilesPopover
          anchorRef={anchorRef}
          artifactUrl={artifactUrl}
          opensInNewTab={opensInNewTab}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

function ShareIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="4" cy="8" r="1.75" />
      <circle cx="12" cy="3.5" r="1.75" />
      <circle cx="12" cy="12.5" r="1.75" />
      <path d="M5.5 7.1l5-2.75M5.5 8.9l5 2.75" />
    </svg>
  );
}
