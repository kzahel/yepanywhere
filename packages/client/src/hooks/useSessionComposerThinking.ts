import type {
  EffectiveSessionLaunchSettings,
  PermissionMode,
  ProviderInfo,
  ThinkingOption,
} from "@yep-anywhere/shared";
import { useCallback } from "react";
import { thinkingOptionFromProcess } from "../lib/liveThinkingConfig";
import type { SessionModelConfig } from "../lib/sessionModelConfig";
import { sessionResumeOverrides } from "../lib/sessionResumeSettings";
import { getModelSetting, getThinkingSetting } from "./useModelSettings";
import type { useSession } from "./useSession";
import { useSessionThinkingSelection } from "./useSessionThinkingSelection";

/**
 * The thinking a session's next turn uses: the composer's selection, the
 * option a send carries when none is chosen, and the settings a stopped
 * session resumes with.
 */
export function useSessionComposerThinking({
  sessionKey,
  live: { status, session, permissionModeOverride },
  permissionMode,
  savedLaunchSettings,
  liveModelConfig,
  effectiveModelConfig,
  currentProviderInfo,
}: {
  sessionKey: string;
  live: Pick<
    ReturnType<typeof useSession>,
    "status" | "session" | "permissionModeOverride"
  >;
  permissionMode: PermissionMode;
  savedLaunchSettings: EffectiveSessionLaunchSettings | undefined;
  liveModelConfig: SessionModelConfig | null;
  effectiveModelConfig: SessionModelConfig | null;
  currentProviderInfo: ProviderInfo | null;
}) {
  const {
    selection: liveThinkingSelection,
    thinkingOverride,
    setStoppedSelection,
  } = useSessionThinkingSelection(
    sessionKey,
    status.owner === "self",
    status.owner === "self" ||
      savedLaunchSettings ||
      session?.effectiveModelSettings
      ? effectiveModelConfig
      : null,
    currentProviderInfo,
  );
  const getImplicitComposerThinking = useCallback(() => {
    if (thinkingOverride !== undefined) return thinkingOverride;
    const hasRetainedSessionModelConfig =
      status.owner === "self" ||
      liveModelConfig !== null ||
      savedLaunchSettings !== undefined ||
      session?.effectiveModelSettings !== undefined;
    if (hasRetainedSessionModelConfig) {
      if (!effectiveModelConfig) {
        return undefined;
      }
      return thinkingOptionFromProcess(
        effectiveModelConfig.thinking,
        effectiveModelConfig.effort,
        currentProviderInfo,
      );
    }
    return getThinkingSetting();
  }, [
    currentProviderInfo,
    effectiveModelConfig,
    liveModelConfig,
    savedLaunchSettings,
    session?.effectiveModelSettings,
    status.owner,
    thinkingOverride,
  ]);
  const getResumeSettings = useCallback(
    (
      explicitThinking?: ThinkingOption,
    ): ReturnType<typeof sessionResumeOverrides> =>
      sessionResumeOverrides(
        savedLaunchSettings !== undefined,
        {
          mode: permissionMode,
          model: session?.model ?? getModelSetting(),
          thinking: getImplicitComposerThinking(),
        },
        {
          mode: permissionModeOverride,
          thinking: explicitThinking ?? thinkingOverride,
        },
      ),
    [
      savedLaunchSettings,
      permissionMode,
      session?.model,
      getImplicitComposerThinking,
      permissionModeOverride,
      thinkingOverride,
    ],
  );
  return {
    liveThinkingSelection,
    setStoppedSelection,
    getImplicitComposerThinking,
    getResumeSettings,
  };
}
