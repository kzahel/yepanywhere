import { SERVER_CAPABILITIES, serverHasCapability } from "@yep-anywhere/shared";
import {
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useState,
} from "react";
import { useNavigate } from "react-router-dom";
import type { useVersion } from "../hooks/useVersion";
import { useI18n } from "../i18n";
import {
  clearSessionViewer,
  restoreSessionViewer,
} from "../lib/sessionViewerController";
import { SessionManagedPanel } from "./SessionManagedViewer";
import { SidebarIcons } from "./SidebarNavItem";
import { IconButton } from "./ui/Button";
import { Spinner } from "./ui/Spinner";

const MediaGalleryView = lazy(() =>
  import("./MediaGalleryView").then(({ MediaGalleryView }) => ({
    default: MediaGalleryView,
  })),
);

export function SessionMediaGalleryAction({
  projectId,
  sessionId,
  version,
}: {
  projectId: string;
  sessionId: string;
  version: ReturnType<typeof useVersion>["version"];
}) {
  if (!serverHasCapability(version, SERVER_CAPABILITIES.mediaGallery))
    return null;
  return (
    <SessionGalleryButton
      key={JSON.stringify([projectId, sessionId])}
      projectId={projectId}
      sessionId={sessionId}
    />
  );
}

const SessionGalleryButton = memo(function SessionGalleryButton({
  projectId,
  sessionId,
}: {
  projectId: string;
  sessionId: string;
}) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const viewerId = useId();
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  const jump = useCallback(
    (href: string) => {
      clearSessionViewer(viewerId);
      setOpen(false);
      navigate(href);
    },
    [navigate, viewerId],
  );
  useEffect(() => () => clearSessionViewer(viewerId), [viewerId]);

  return (
    <>
      <IconButton
        label={t("mediaGalleryTitle")}
        aria-haspopup="dialog"
        onClick={() => (open ? restoreSessionViewer(viewerId) : setOpen(true))}
      >
        {SidebarIcons.media}
      </IconButton>
      {open ? (
        <SessionManagedPanel
          viewerId={viewerId}
          sessionId={sessionId}
          label={t("mediaGalleryTitle")}
          title={t("mediaGalleryTitle")}
          onClose={close}
        >
          <Suspense fallback={<Spinner label={t("mediaGalleryLoading")} />}>
            <MediaGalleryView
              scope="session"
              projectId={projectId}
              sessionId={sessionId}
              compact
              onNavigateToSession={jump}
            />
          </Suspense>
        </SessionManagedPanel>
      ) : null}
    </>
  );
});
