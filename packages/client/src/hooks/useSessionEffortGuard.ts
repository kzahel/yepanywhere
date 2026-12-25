import type {
  ProviderInfo,
  ProviderName,
  ThinkingOption,
} from "@yep-anywhere/shared";
import { useCallback } from "react";
import type { NavigateFunction } from "react-router-dom";
import { useToastContext } from "../contexts/ToastContext";
import { useI18n } from "../i18n";
import { getUiCreationProvenance } from "../lib/sessionCreationProvenance";
import type { SessionModelConfig } from "../lib/sessionModelConfig";
import {
  forkSessionAtEffort,
  useLongContextEffortGuard,
} from "./useLongContextEffortGuard";
import type { useServerSettings } from "./useServerSettings";
import type { useSession } from "./useSession";
import type { useVersion } from "./useVersion";

/**
 * The long-context effort warning for one session page, which offers to fork
 * at the chosen effort and opens that fork.
 */
export function useSessionEffortGuard({
  projectId,
  live: { actualSessionId, session },
  basePath,
  navigate,
  versionInfo,
  serverSettings,
  effectiveProvider,
  effectiveModelConfig,
  currentProviderInfo,
  supportsForkFromTurn,
  forkAfterDisabled,
}: {
  projectId: string;
  live: Pick<ReturnType<typeof useSession>, "actualSessionId" | "session">;
  basePath: string;
  navigate: NavigateFunction;
  versionInfo: ReturnType<typeof useVersion>["version"];
  serverSettings: ReturnType<typeof useServerSettings>["settings"];
  effectiveProvider: ProviderName | undefined;
  effectiveModelConfig: SessionModelConfig | null;
  currentProviderInfo: ProviderInfo | null;
  supportsForkFromTurn: boolean;
  forkAfterDisabled: boolean;
}) {
  const { t } = useI18n();
  const { showToast } = useToastContext();
  const forkAtEffort = useCallback(
    async (thinking: ThinkingOption) => {
      try {
        const result = await forkSessionAtEffort(
          projectId,
          actualSessionId,
          thinking,
          getUiCreationProvenance(versionInfo),
        );
        showToast(t("forkFromTurnStarted"), "success");
        void navigate(
          `${basePath}/projects/${projectId}/sessions/${result.sessionId}`,
        );
      } catch (error) {
        showToast(
          t("longContextEffortWarningForkFailed", {
            message: error instanceof Error ? error.message : String(error),
          }),
          "error",
        );
      }
    },
    [actualSessionId, basePath, navigate, projectId, showToast, t, versionInfo],
  );
  const {
    guardEffortChange,
    warning: longContextEffortWarning,
    choose: chooseLongContextEffortWarning,
  } = useLongContextEffortGuard({
    provider: effectiveProvider,
    providerInfo: currentProviderInfo,
    // The resolved id, not a selection alias, decides the cache-safe exemption.
    model: effectiveModelConfig?.model ?? effectiveModelConfig?.requestedModel,
    contextTokens: session?.contextUsage?.inputTokens,
    settings: serverSettings?.longContextEffortWarning,
    canFork: supportsForkFromTurn && !forkAfterDisabled,
    forkWithThinking: forkAtEffort,
    translateEffort: t,
    noEffortLabel: t("longContextEffortWarningNoEffort"),
  });
  return {
    guardEffortChange,
    longContextEffortWarning,
    chooseLongContextEffortWarning,
  };
}
