import { projectDisplayName } from "@yep-anywhere/shared";
import { Link, useParams } from "react-router-dom";
import { MediaGalleryView } from "../components/MediaGalleryView";
import { PageHeader } from "../components/PageHeader";
import { Banner } from "../components/ui/Banner";
import { buttonClassName } from "../components/ui/Button";
import { Spinner } from "../components/ui/Spinner";
import { useCanAdministerHost } from "../hooks/useActingPrincipal";
import { useMediaGalleryAvailability } from "../hooks/useMediaGalleryEnabled";
import { useProject } from "../hooks/useProjects";
import { useRemoteBasePath } from "../hooks/useRemoteBasePath";
import { useI18n } from "../i18n";
import { MainContent, useNavigationLayout } from "../layouts";
import pageStyles from "../layouts/PageLayout.module.css";

export function MediaGalleryPage() {
  const { t } = useI18n();
  const { projectId } = useParams<{ projectId?: string }>();
  const availability = useMediaGalleryAvailability();
  const supported = availability === "enabled" || availability === "disabled";
  const { project } = useProject(supported ? projectId : undefined);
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
        {availability === "enabled" ? (
          <MediaGalleryView
            scope={projectId ? "project" : "server"}
            projectId={projectId}
          />
        ) : availability === "disabled" ? (
          <MediaGalleryDisabledNotice />
        ) : availability === "loading" ? (
          <Spinner label={t("mediaGalleryLoading")} />
        ) : (
          <Banner>{t("mediaGalleryUnavailable")}</Banner>
        )}
      </main>
    </MainContent>
  );
}

/**
 * Only the superuser can change server settings, so only they are pointed at
 * Settings → Storage; a limited user is told the gallery is off.
 */
function MediaGalleryDisabledNotice() {
  const { t } = useI18n();
  const basePath = useRemoteBasePath();
  const canAdminister = useCanAdministerHost();
  return (
    <Banner
      role="note"
      title={t("mediaGalleryDisabledTitle")}
      actions={
        canAdminister ? (
          <Link
            className={buttonClassName({ size: "small" })}
            to={`${basePath}/settings/storage`}
          >
            {t("mediaGalleryOpenStorageSettings")}
          </Link>
        ) : undefined
      }
    >
      {canAdminister
        ? t("mediaGalleryDisabledAdmin")
        : t("mediaGalleryDisabledLimited")}
    </Banner>
  );
}
