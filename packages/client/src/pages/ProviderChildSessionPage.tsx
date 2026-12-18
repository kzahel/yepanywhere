import headerStyles from "../components/SessionHeader.module.css";
import launcherStyles from "../components/SidebarLauncher.module.css";
import pageStyles from "../layouts/PageLayout.module.css";
import sessionStyles from "./SessionPage.module.css";
import styles from "./ProviderChildSessionPage.module.css";
import { Link, useParams } from "react-router-dom";
import { MessageList } from "../components/MessageList";
import { ProviderBadge } from "../components/ProviderBadge";
import { SidebarToggleIcon } from "../components/SidebarLauncher";
import { ThinkingIndicator } from "../components/ThinkingIndicator";
import { Badge } from "../components/ui/Badge";
import { Banner } from "../components/ui/Banner";
import { IconButton } from "../components/ui/Button";
import { Spinner } from "../components/ui/Spinner";
import { SessionMetadataProvider } from "../contexts/SessionMetadataContext";
import { useDocumentTitle } from "../hooks/useDocumentTitle";
import { useProjectCodeNamePreferences } from "../hooks/useProjectCodeNamePreferences";
import { useProject } from "../hooks/useProjects";
import { useProviderChildSessionContent } from "../hooks/useProviderChildSessionContent";
import { useRemoteBasePath } from "../hooks/useRemoteBasePath";
import { useI18n } from "../i18n";
import { MainContent, useNavigationLayout } from "../layouts";
import { useSessionCollectionRecord } from "../lib/clientSummaryStore";

function joinClasses(...values: Array<string | false | undefined>): string {
  return values.filter(Boolean).join(" ");
}

/**
 * Read-only page for a provider-launched child (Claude Task, Codex, Grok or
 * OpenCode subagent) in the regular session shell: session header, parent
 * return bar, shared transcript renderer and a read-only footer in place of
 * the composer. Provider children have no YA input channel.
 */
export function ProviderChildSessionPage() {
  const { projectId, sessionId, agentId } = useParams<{
    projectId: string;
    sessionId: string;
    agentId: string;
  }>();

  if (!projectId || !sessionId || !agentId) {
    return <InvalidProviderChildUrl />;
  }

  return (
    <ProviderChildSessionView
      key={`${projectId}\u0000${sessionId}\u0000${agentId}`}
      projectId={projectId}
      sessionId={sessionId}
      agentId={agentId}
    />
  );
}

function InvalidProviderChildUrl() {
  const { t } = useI18n();
  return (
    <div className={pageStyles.error}>{t("providerChildPageInvalidUrl")}</div>
  );
}

function ProviderChildSessionView({
  projectId,
  sessionId,
  agentId,
}: {
  projectId: string;
  sessionId: string;
  agentId: string;
}) {
  const { t } = useI18n();
  const basePath = useRemoteBasePath();
  const { openSidebar, isWideScreen } = useNavigationLayout();
  const { project } = useProject(projectId);
  const { projectCodeNamesEnabled } = useProjectCodeNamePreferences();
  const parent = useSessionCollectionRecord(sessionId);
  const childSummary = parent?.providerChildren?.find(
    (child) => child.id === agentId,
  );
  const { content, error, loading } = useProviderChildSessionContent({
    projectId,
    sessionId,
    agentId,
    childUpdatedAt: childSummary?.updatedAt,
    notFoundMessage: t("providerChildPageNotFound"),
  });

  const title =
    content?.description ||
    content?.agentType ||
    childSummary?.title ||
    childSummary?.agentType ||
    t("providerChildFallback");
  const agentType = content?.agentType ?? childSummary?.agentType;
  const parentTitle =
    parent?.customTitle || parent?.title || t("providerChildParentFallback");
  const parentHref = `${basePath}/projects/${projectId}/sessions/${sessionId}`;
  const projectName =
    projectCodeNamesEnabled && project?.codeName
      ? project.codeName
      : project?.name;
  const running = content?.status === "running";

  useDocumentTitle(project?.name, project?.codeName, title);

  return (
    <MainContent
      isWideScreen={isWideScreen}
      innerClassName={sessionStyles.workspace}
    >
      <div className={sessionStyles.sessionColumn}>
        <header
          className={joinClasses(
            headerStyles["session-header"],
            headerStyles.header,
          )}
        >
          <div
            className={joinClasses(
              headerStyles["session-header-inner"],
              headerStyles.row,
              isWideScreen && headerStyles.noLeadingControl,
            )}
          >
            <div
              className={joinClasses(
                headerStyles["session-header-left"],
                headerStyles.left,
              )}
            >
              {!isWideScreen && (
                <IconButton
                  className={launcherStyles.sidebarToggle}
                  data-sidebar-toggle
                  size="large"
                  onClick={openSidebar}
                  label={t("sessionOpenSidebar")}
                >
                  <SidebarToggleIcon />
                </IconButton>
              )}
              {projectName && (
                <div
                  className={joinClasses(
                    headerStyles["project-breadcrumb-wrapper"],
                    headerStyles.project,
                  )}
                >
                  <Link
                    to={`${basePath}/sessions?project=${projectId}`}
                    className={headerStyles["project-breadcrumb"]}
                    title={project?.name}
                  >
                    {projectName}
                  </Link>
                </div>
              )}
              <div
                className={joinClasses(
                  headerStyles["session-title-row"],
                  headerStyles.titleRow,
                  styles.titleRow,
                )}
              >
                <h1
                  className={joinClasses(
                    headerStyles["session-title"],
                    styles.title,
                  )}
                  title={title}
                >
                  {title}
                </h1>
                {agentType && agentType !== title && (
                  <Badge size="small" className={styles.typeBadge}>
                    {agentType}
                  </Badge>
                )}
              </div>
            </div>
            {parent?.provider && (
              <div
                className={joinClasses(
                  headerStyles["session-header-right"],
                  headerStyles.actions,
                )}
              >
                <ProviderBadge provider={parent.provider} condensed />
              </div>
            )}
          </div>
        </header>

        <div className={styles.parentBar}>
          <Link to={parentHref} className={styles.parentLink}>
            <span aria-hidden="true">←</span>
            <span className={styles.parentLabel}>
              {t("providerChildSubagentOf")}
            </span>
            <span className={styles.parentTitle}>{parentTitle}</span>
          </Link>
          <div className={styles.parentBarStatus}>
            {running && (
              <ThinkingIndicator
                variant="pill"
                label={t("providerChildRunning")}
              />
            )}
            <Badge size="small">{t("providerChildReadOnly")}</Badge>
          </div>
        </div>

        <div className={styles.body}>
          <main
            className={joinClasses(
              sessionStyles.messages,
              sessionStyles["session-messages"],
            )}
            data-session-messages
            tabIndex={-1}
          >
            {loading ? (
              <div className={pageStyles.loading} data-loading>
                <Spinner size="small" />
                {t("providerChildPageLoading")}
              </div>
            ) : error || !content ? (
              <Banner tone="error" className={styles.state}>
                {error ?? t("providerChildPageNotFound")}
              </Banner>
            ) : content.messages.length === 0 ? (
              <p className={styles.empty}>{t("providerChildPageEmpty")}</p>
            ) : (
              <SessionMetadataProvider
                projectId={projectId}
                projectPath={project?.path ?? null}
                sessionId={sessionId}
                provider={parent?.provider}
              >
                <MessageList
                  messages={content.messages}
                  provider={parent?.provider}
                  isStreaming={running}
                  isProcessing={running}
                  conversationViewStateKey={`provider-child:${projectId}:${sessionId}:${agentId}`}
                />
              </SessionMetadataProvider>
            )}
          </main>
          <footer className={styles.footer}>
            <div className={styles.connectionBar} aria-hidden="true" />
            <div className={styles.readOnlyNotice}>
              <p className={styles.readOnlyText}>
                <span className={styles.readOnlyTitle}>
                  {t("providerChildReadOnlyTitle")}
                </span>
                {" · "}
                {t("providerChildReadOnlyHint")}
              </p>
              <Link to={parentHref} className={styles.openParent}>
                {t("providerChildOpenParent")}
              </Link>
            </div>
          </footer>
        </div>
      </div>
    </MainContent>
  );
}
