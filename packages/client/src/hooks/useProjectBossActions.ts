import { PROJECT_BOSS_COMMAND, type UrlProjectId } from "@yep-anywhere/shared";
import { useNavigate } from "react-router-dom";
import { api } from "../api/client";
import { useToastContext } from "../contexts/ToastContext";
import { useI18n } from "../i18n";
import { useClientSummarySourceKey } from "../lib/clientSummarySourceKey";
import { setNewSessionPrefill } from "../lib/newSessionPrefill";
import {
  projectBossFormSearch,
  projectBossLaunchOptions,
} from "../lib/projectBossLaunch";
import {
  addToProjectBoss,
  endProjectBossPart,
  makeProjectBoss,
} from "../lib/projectBossQuery";
import { getServerClockTimestamp } from "../lib/serverClock";
import {
  acceptSessionCreation,
  forgetSessionCreation,
} from "../lib/sessionCreation";
import { createSessionNavigationState } from "../lib/sessionNavigationState";
import { getSourceRuntimeRegistry } from "../lib/sourceRuntime";
import { useProjectName } from "./useProjectName";
import { primeProviderCache } from "./useProviders";
import { useRemoteBasePath } from "./useRemoteBasePath";
import { useServerSettings } from "./useServerSettings";
import { useVersion } from "./useVersion";

/** What the user can do about bosses; every failure is reported in a toast. */
export function useProjectBossActions() {
  const { t } = useI18n();
  const { showToast } = useToastContext();
  const navigate = useNavigate();
  const basePath = useRemoteBasePath();
  const sourceKey = useClientSummarySourceKey();
  const { settings } = useServerSettings();
  const { version } = useVersion();
  const projectName = useProjectName();
  const launch = settings?.projectBoss?.launch;

  const attempt = async (action: () => Promise<void>): Promise<void> => {
    try {
      await action();
    } catch (error) {
      showToast(
        error instanceof Error ? error.message : String(error),
        "error",
      );
    }
  };

  const openForm = (projectId: string) => {
    setNewSessionPrefill(sourceKey, `/${PROJECT_BOSS_COMMAND} `);
    void navigate(
      `${basePath}/new-session?${projectBossFormSearch(projectId, launch)}`,
    );
  };

  /** Starts the boss at once with the saved choices. */
  const start = async (projectId: string) => {
    const options = projectBossLaunchOptions({
      launch,
      defaults: settings?.newSessionDefaults,
      providers: await primeProviderCache(sourceKey),
      version,
    });
    if (!options) {
      showToast(t("projectBossLaunchUnavailable"), "info");
      openForm(projectId);
      return;
    }
    const key = `ya-boss-creation:${sourceKey}:${projectId}`;
    const title = t("projectBossSessionTitle", {
      project: projectName(projectId as UrlProjectId),
    });
    try {
      const receipt = await acceptSessionCreation(
        getSourceRuntimeRegistry().getOrCreateSourceRuntime(sourceKey)
          .transport,
        key,
        projectId,
        `/${PROJECT_BOSS_COMMAND}`,
        options,
        getServerClockTimestamp(),
      );
      void api
        .updateSessionMetadata(receipt.sessionId, { title })
        .catch(() => {});
      void navigate(
        `${basePath}/projects/${encodeURIComponent(receipt.projectId)}/sessions/${encodeURIComponent(receipt.sessionId)}`,
        {
          state: createSessionNavigationState({
            initialTitle: title,
            initialProvider: options.provider,
          }),
        },
      );
    } finally {
      // Nothing here to recover: a boss that did start is in the roster, and
      // the server gives a project only one.
      forgetSessionCreation(key);
    }
  };

  return {
    canStartAtOnce: launch?.provider !== undefined,
    makeBoss: (sessionId: string) =>
      attempt(() => makeProjectBoss(sourceKey, sessionId)),
    add: (sessionId: string, projectId: string) =>
      attempt(() => addToProjectBoss(sourceKey, sessionId, projectId)),
    end: (sessionId: string) =>
      attempt(() => endProjectBossPart(sourceKey, sessionId)),
    /** Starts a boss for the project with this session already under it. */
    startOver: (sessionId: string, projectId: string, withOptions: boolean) =>
      attempt(async () => {
        await addToProjectBoss(sourceKey, sessionId, projectId);
        if (withOptions) openForm(projectId);
        else await start(projectId);
      }),
  };
}
