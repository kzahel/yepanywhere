import {
  SERVER_CAPABILITIES,
  projectDisplayName,
  serverHasCapability,
} from "@yep-anywhere/shared";
import { useParams } from "react-router-dom";
import { MediaGalleryView } from "../components/MediaGalleryView";
import { PageHeader } from "../components/PageHeader";
import { Banner } from "../components/ui/Banner";
import { Spinner } from "../components/ui/Spinner";
import { useProject } from "../hooks/useProjects";
import { useVersion } from "../hooks/useVersion";
import { useI18n } from "../i18n";
import { MainContent, useNavigationLayout } from "../layouts";
import pageStyles from "../layouts/PageLayout.module.css";

export function MediaGalleryPage() {
  const { t } = useI18n();
  const { projectId } = useParams<{ projectId?: string }>();
  const { version, loading } = useVersion();
  const supportsMediaGallery = serverHasCapability(
    version,
    SERVER_CAPABILITIES.mediaGallery,
  );
  const { project } = useProject(supportsMediaGallery ? projectId : undefined);
  const { isWideScreen } = useNavigationLayout();

  return (
    <MainContent isWideScreen={isWideScreen}>
      <PageHeader
        title={
          project
            ? t("mediaGalleryProjectTitle", {
                project: projectDisplayName(project),
              })
            : t("mediaGalleryTitle")
        }
      />
      <main
        className={pageStyles.pageScrollContainer}
        data-page-scroll-container
      >
        {supportsMediaGallery ? (
          <MediaGalleryView
            scope={projectId ? "project" : "server"}
            projectId={projectId}
          />
        ) : loading ? (
          <Spinner label={t("mediaGalleryLoading")} />
        ) : (
          <Banner>{t("mediaGalleryUnavailable")}</Banner>
        )}
      </main>
    </MainContent>
  );
}
