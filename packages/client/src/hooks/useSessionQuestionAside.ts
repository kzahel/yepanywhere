import { useMemo } from "react";
import type { NavigateFunction } from "react-router-dom";
import { createSessionApi } from "../api/sessionClient";
import { useToastContext } from "../contexts/ToastContext";
import type { SessionModelConfig } from "../lib/sessionModelConfig";
import type { YaSourceRuntime } from "../lib/sourceRuntimeTypes";
import { useQuestionAside } from "./useQuestionAside";
import { useQuestionAsideSetting } from "./useQuestionAsideSetting";
import type { useSession } from "./useSession";

type QuestionAsideOptions = Parameters<typeof useQuestionAside>[0];

/** One session page's question aside, asked with the session's own model. */
export function useSessionQuestionAside({
  projectId,
  live: { session, actualSessionId, fetchNewMessages },
  sourceRuntime,
  effectiveProvider,
  effectiveModelConfig,
  locationSearch,
  navigate,
  sendToMain,
}: {
  projectId: string;
  live: Pick<
    ReturnType<typeof useSession>,
    "session" | "actualSessionId" | "fetchNewMessages"
  >;
  sourceRuntime: YaSourceRuntime;
  effectiveProvider: QuestionAsideOptions["provider"];
  effectiveModelConfig: SessionModelConfig | null;
  locationSearch: string;
  navigate: NavigateFunction;
  sendToMain: QuestionAsideOptions["sendToMain"];
}): {
  questionAside: ReturnType<typeof useQuestionAside>;
  questionAsidesEnabled: boolean;
} {
  const { showToast } = useToastContext();
  const { questionAsidesEnabled } = useQuestionAsideSetting();
  const questionSourceApi = useMemo(
    () =>
      createSessionApi((path, options) =>
        sourceRuntime.transport.fetch(path, options),
      ),
    [sourceRuntime],
  );
  const questionAside = useQuestionAside({
    projectId,
    sessionId: actualSessionId,
    sourceKey: sourceRuntime.sourceKey,
    sourceApi: questionSourceApi,
    provider: effectiveProvider,
    model: effectiveModelConfig?.model ?? session?.model,
    executor: session?.executor,
    showToast,
    onSaved: () => {
      void fetchNewMessages();
    },
    sendToMain,
    onContinueAsBtw: (childId) => {
      const params = new URLSearchParams(locationSearch);
      params.set("btw", childId);
      void navigate({ search: params.toString() });
    },
  });
  return { questionAside, questionAsidesEnabled };
}
