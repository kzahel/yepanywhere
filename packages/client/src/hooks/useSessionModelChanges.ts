import type { EffortLevel, ThinkingMode } from "@yep-anywhere/shared";
import { useCallback } from "react";
import { api } from "../api/client";
import { useToastContext } from "../contexts/ToastContext";
import { useI18n } from "../i18n";
import { thinkingOptionFromSelection } from "../lib/liveThinkingConfig";
import type { useLongContextEffortGuard } from "./useLongContextEffortGuard";
import { getShowThinkingSetting } from "./useModelSettings";
import type { useSession } from "./useSession";
import type { SetLiveModelConfigSnapshot } from "./useSessionModelConfig";
import type { useSessionThinkingSelection } from "./useSessionThinkingSelection";

type SessionState = ReturnType<typeof useSession>;
type ThinkingSelection = ReturnType<typeof useSessionThinkingSelection>;

/**
 * Applies a session's model, thinking and effort changes: the model panel's
 * result, and the composer's thinking controls, which go to the live process
 * or wait for a stopped session's next turn.
 */
export function useSessionModelChanges({
  live: { setSessionModel, status, setStatus, reconnectStream },
  currentOwnedProcessId,
  setLiveModelConfigSnapshot,
  guardEffortChange,
  liveThinkingSelection,
  setStoppedSelection,
}: {
  live: Pick<
    SessionState,
    "setSessionModel" | "status" | "setStatus" | "reconnectStream"
  >;
  currentOwnedProcessId: string | undefined;
  setLiveModelConfigSnapshot: SetLiveModelConfigSnapshot;
  guardEffortChange: ReturnType<
    typeof useLongContextEffortGuard
  >["guardEffortChange"];
  liveThinkingSelection: ThinkingSelection["selection"];
  setStoppedSelection: ThinkingSelection["setStoppedSelection"];
}) {
  const { t } = useI18n();
  const { showToast } = useToastContext();

  const handleModelChanged = useCallback(
    (next: {
      processId: string;
      model?: string;
      thinking?: { type: string };
      effort?: string;
    }) => {
      if (next.model) {
        setSessionModel(next.model);
        showToast(t("sessionSwitchedModel", { model: next.model }), "success");
      }
      if (next.thinking !== undefined || next.effort !== undefined) {
        setLiveModelConfigSnapshot((current) => {
          const previous =
            current?.processId === next.processId ? current.config : undefined;
          return {
            processId: next.processId,
            config: {
              model: next.model ?? previous?.model,
              requestedModel: next.model ?? previous?.requestedModel,
              thinking: next.thinking,
              effort: next.effort,
              promptSuggestionMode: previous?.promptSuggestionMode,
            },
          };
        });
      } else if (next.model) {
        setLiveModelConfigSnapshot((current) => ({
          processId: next.processId,
          config: {
            ...(current?.processId === next.processId ? current.config : {}),
            model: next.model,
            requestedModel: next.model,
          },
        }));
      }
      if (status.owner === "self") {
        if (currentOwnedProcessId !== next.processId) {
          setStatus((prev) =>
            prev.owner === "self"
              ? { ...prev, processId: next.processId }
              : { owner: "self", processId: next.processId },
          );
          reconnectStream();
        }
      }
    },
    [
      reconnectStream,
      setSessionModel,
      showToast,
      currentOwnedProcessId,
      status.owner,
      t,
      setStatus,
      setLiveModelConfigSnapshot,
    ],
  );

  const handleLiveThinkingChange = useCallback(
    async (mode: ThinkingMode, effortLevel: EffortLevel) => {
      const nextThinking = thinkingOptionFromSelection(mode, effortLevel);
      const verdict = await guardEffortChange(
        nextThinking,
        liveThinkingSelection
          ? thinkingOptionFromSelection(
              liveThinkingSelection.mode,
              liveThinkingSelection.effortLevel,
            )
          : undefined,
      );
      if (verdict === "skip") return;
      if (status.owner !== "self" || !currentOwnedProcessId) {
        setStoppedSelection({ mode, effortLevel });
        return;
      }
      try {
        const result = await api.setProcessConfig(currentOwnedProcessId, {
          thinking: nextThinking,
          showThinking: getShowThinkingSetting(),
        });
        setLiveModelConfigSnapshot((current) => {
          const previous =
            current?.processId === result.processId
              ? current.config
              : undefined;
          return {
            processId: result.processId,
            config: {
              model: result.model ?? previous?.model,
              requestedModel: result.model ?? previous?.requestedModel,
              thinking: result.thinking,
              effort: result.effort,
              promptSuggestionMode: previous?.promptSuggestionMode,
            },
          };
        });
        if (result.processId !== currentOwnedProcessId) {
          setStatus((prev) =>
            prev.owner === "self"
              ? { ...prev, processId: result.processId }
              : { owner: "self", processId: result.processId },
          );
          reconnectStream();
        }
      } catch (err) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        console.error("Failed to change thinking:", err);
        showToast(
          t("sessionThinkingChangeFailed", { message: errorMsg }),
          "error",
        );
      }
    },
    [
      currentOwnedProcessId,
      guardEffortChange,
      liveThinkingSelection,
      setStoppedSelection,
      reconnectStream,
      showToast,
      status.owner,
      t,
      setStatus,
      setLiveModelConfigSnapshot,
    ],
  );

  const handleSetLiveThinkingMode = useCallback(
    (mode: ThinkingMode) => {
      void handleLiveThinkingChange(
        mode,
        liveThinkingSelection?.effortLevel ?? "high",
      );
    },
    [handleLiveThinkingChange, liveThinkingSelection],
  );

  const handleSetLiveThinkingEffort = useCallback(
    (effortLevel: EffortLevel) => {
      void handleLiveThinkingChange("on", effortLevel);
    },
    [handleLiveThinkingChange],
  );

  return {
    handleModelChanged,
    handleSetLiveThinkingMode,
    handleSetLiveThinkingEffort,
  };
}
