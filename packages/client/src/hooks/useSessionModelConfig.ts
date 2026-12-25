import type {
  EffectiveSessionLaunchSettings,
  ProviderName,
} from "@yep-anywhere/shared";
import {
  type Dispatch,
  type SetStateAction,
  useEffect,
  useMemo,
  useState,
} from "react";
import { api } from "../api/client";
import { parseCodexConfigAck } from "../lib/sessionCodexConfigAck";
import {
  liveModelConfigForProcess,
  type LiveSessionModelConfigSnapshot,
  resolveSessionModelConfig,
} from "../lib/sessionModelConfig";
import type { useSession } from "./useSession";

type SessionState = ReturnType<typeof useSession>;

export type SetLiveModelConfigSnapshot = Dispatch<
  SetStateAction<LiveSessionModelConfigSnapshot | null>
>;

/**
 * The model and thinking settings one session runs with: the live process's
 * reported settings first, then the saved launch settings, then the first
 * settings Codex acknowledged in the transcript.
 */
export function useSessionModelConfig({
  effectiveProvider,
  messages,
  session,
  savedLaunchSettings,
  currentOwnedProcessId,
}: {
  effectiveProvider: ProviderName | undefined;
  messages: SessionState["messages"];
  session: SessionState["session"];
  savedLaunchSettings: EffectiveSessionLaunchSettings | undefined;
  currentOwnedProcessId: string | undefined;
}) {
  const [liveModelConfigSnapshot, setLiveModelConfigSnapshot] =
    useState<LiveSessionModelConfigSnapshot | null>(null);
  const liveModelConfig = liveModelConfigForProcess(
    liveModelConfigSnapshot,
    currentOwnedProcessId,
  );
  const latestCodexConfigAck = useMemo(() => {
    if (effectiveProvider !== "codex" && effectiveProvider !== "codex-oss") {
      return null;
    }

    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const acknowledged = parseCodexConfigAck(
        messages[index] as { [key: string]: unknown } | undefined,
      );
      if (acknowledged) {
        return acknowledged;
      }
    }

    return null;
  }, [effectiveProvider, messages]);
  const effectiveModelConfig = useMemo(
    () =>
      resolveSessionModelConfig(
        liveModelConfig,
        savedLaunchSettings ?? session?.effectiveModelSettings,
        latestCodexConfigAck,
      ),
    [
      latestCodexConfigAck,
      liveModelConfig,
      savedLaunchSettings,
      session?.effectiveModelSettings,
    ],
  );
  return { liveModelConfig, setLiveModelConfigSnapshot, effectiveModelConfig };
}

/** Reads the owned process's settings whenever the session or process changes. */
export function useLiveModelConfigRefresh({
  actualSessionId,
  currentOwnedProcessId,
  setLiveModelConfigSnapshot,
  setStatus,
}: {
  actualSessionId: string;
  currentOwnedProcessId: string | undefined;
  setLiveModelConfigSnapshot: SetLiveModelConfigSnapshot;
  setStatus: SessionState["setStatus"];
}): void {
  useEffect(() => {
    let cancelled = false;

    if (!currentOwnedProcessId) {
      setLiveModelConfigSnapshot(null);
      return;
    }

    api
      .getProcessInfo(actualSessionId)
      .then((res) => {
        if (cancelled) return;
        const process = res.process;
        if (process?.id === currentOwnedProcessId) {
          setLiveModelConfigSnapshot({
            processId: currentOwnedProcessId,
            config: {
              model: process.model,
              requestedModel: process.requestedModel,
              thinking: process.thinking,
              effort: process.effort,
              promptSuggestionMode: process.promptSuggestionMode,
            },
          });
        } else {
          setLiveModelConfigSnapshot((current) =>
            current?.processId === currentOwnedProcessId ? null : current,
          );
        }
        if (process?.recapAfterSeconds !== undefined) {
          setStatus((prev) =>
            prev.owner === "self" && prev.processId === process.id
              ? { ...prev, recapAfterSeconds: process.recapAfterSeconds }
              : prev,
          );
        }
      })
      .catch(() => {
        if (cancelled) return;
        setLiveModelConfigSnapshot((current) =>
          current?.processId === currentOwnedProcessId ? null : current,
        );
      });

    return () => {
      cancelled = true;
    };
  }, [
    actualSessionId,
    currentOwnedProcessId,
    setStatus,
    setLiveModelConfigSnapshot,
  ]);

  useEffect(() => {
    if (!actualSessionId) return;
    setLiveModelConfigSnapshot(null);
  }, [actualSessionId, setLiveModelConfigSnapshot]);
}
